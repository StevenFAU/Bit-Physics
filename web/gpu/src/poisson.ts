// Shared 3D pressure solver for Wave Tank and Plume: matrix-free unsmoothed-aggregation
// algebraic multigrid as a preconditioner for conjugate gradients (UAAMG-PCG), after
// Sun et al., "Leapfrog Flow Maps", SIGGRAPH 2025, section 5. Spike report:
// docs/planning/rebuild-v2/poisson-solver-spike.md. f64 reference:
// packages/poisson-uaamg (same algorithm, same canonical problems).
//
// The caller owns the inputs, on a grid of nx × ny × nz cells (index i + nx (j + ny k)):
//   types   u32 per cell: 0 air (Dirichlet p = 0), 1 fluid, 2 solid (Neumann);
//   wx/wy/wz f32 per cell: the weight of the face to the +x / +y / +z neighbour — an open
//           fraction for cut solids, and frac / theta on a fluid–air face for a ghost-fluid
//           free surface; faces that touch a solid or the boundary are ignored;
//   rhs     f32 per cell: the right-hand side on fluid cells (e.g. −div u*).
// `encodeBuild` turns them into the operator hierarchy (on the GPU: one assemble pass, then
// a Galerkin coarsen + fixup per level — cheap enough to run every step for a liquid whose
// mask moves). `encodeSolve` runs a fixed number of PCG iterations with no readback: alpha,
// beta and the residual mean live in a storage buffer between dispatches. The solution is
// `x` (0 on air and solid cells). `history` holds, per iteration, the recursive ||r||², r·z,
// the true ||b − Ax||² (trace mode only) and alpha — read it after the fact for a Prove card.
//
// Pure Neumann problems (a closed box of smoke) are singular: set `recenter` so the
// residual's mean is removed every iteration. Baseline WebGPU only (no optional features).

import levelSrc from "./wgsl/poisson-level.wgsl?raw";
import smoothSrc from "./wgsl/poisson-smooth.wgsl?raw";
import cgSrc from "./wgsl/poisson-cg.wgsl?raw";

export const CELL_AIR = 0;
export const CELL_FLUID = 1;
export const CELL_SOLID = 2;

export type Dims = readonly [number, number, number];

/** Fine to coarse: halve (rounding up) while the coarser level's smallest dimension stays ≥ minCoarse. */
export function poissonLevels(dims: Dims, minCoarse = 8): Dims[] {
  const out: Dims[] = [dims];
  for (;;) {
    const p = out[out.length - 1]!;
    const c: Dims = [Math.ceil(p[0] / 2), Math.ceil(p[1] / 2), Math.ceil(p[2] / 2)];
    if (Math.min(...c) < minCoarse || (c[0] === p[0] && c[1] === p[1] && c[2] === p[2])) break;
    out.push(c);
  }
  return out;
}

/** Half-sweep colours of the coarsest level: 2n − 1 alternating, red first and last (a palindrome). */
export function coarseSchedule(sweeps: number): number[] {
  const n = Math.max(1, Math.floor(sweeps));
  return Array.from({ length: 2 * n - 1 }, (_, s) => s % 2);
}

const FULL_WG: Dims = [32, 4, 2];
const SMOOTH_WG: Dims = [16, 4, 4];

export function fullGrid(d: Dims): Dims {
  return [Math.ceil(d[0] / FULL_WG[0]), Math.ceil(d[1] / FULL_WG[1]), Math.ceil(d[2] / FULL_WG[2])];
}

export function smoothGrid(d: Dims): Dims {
  return [Math.ceil(Math.ceil(d[0] / 2) / SMOOTH_WG[0]), Math.ceil(d[1] / SMOOTH_WG[1]), Math.ceil(d[2] / SMOOTH_WG[2])];
}

/** Dispatches per V-cycle, per PCG iteration and for a solve of `iters` iterations. */
export function poissonDispatchCounts(levels: number, coarseSweeps: number, iters: number, recenter = false, trace = false, fusedCoarse = false, fusedDown = false) {
  const vcycle = (fusedDown ? 3 : 5) * (levels - 1) + (fusedCoarse ? 1 : coarseSchedule(coarseSweeps).length);
  const perIteration = vcycle + 7 + (recenter ? 1 : 0) + (trace ? 2 : 0);
  const init = vcycle + 5 + (recenter ? 1 : 0);
  return { build: 1 + 2 * (levels - 1) + 2, vcycle, perIteration, solve: init + iters * perIteration };
}

export interface PoissonInputs {
  types: GPUBuffer;
  wx: GPUBuffer;
  wy: GPUBuffer;
  wz: GPUBuffer;
  rhs: GPUBuffer;
}

export interface PoissonOptions {
  dims: Dims;
  /** Smallest dimension of the coarsest level (Sun et al.: 8). */
  minCoarse?: number;
  /** Red-black sweeps on the coarsest level (Sun et al.: 10). */
  coarseSweeps?: number;
  /**
   * Run the coarsest level's 2n − 1 half-sweeps in one single-workgroup dispatch (same
   * arithmetic per cell) instead of 2n − 1 dispatches. Measured slower on an RX 6800 XT
   * (one workgroup is latency-bound): default false.
   */
  fusedCoarse?: boolean;
  /**
   * Pre-smooth + residual + restriction in one tiled dispatch per level (`down_tiled`, a halo
   * tile in workgroup memory) instead of three. Measured slower on an RX 6800 XT: default false.
   */
  fusedDown?: boolean;
  /** Pure Neumann: remove the residual's mean over active cells every iteration. */
  recenter?: boolean;
  /** History slots (iterations + 1). */
  historyCapacity?: number;
  /** Solution buffer to write (f32 per cell); allocated when omitted. */
  solution?: GPUBuffer;
  label?: string;
}

interface Level {
  dims: Dims;
  d: GPUBuffer;
  ax: GPUBuffer;
  ay: GPUBuffer;
  az: GPUBuffer;
  /** Solution / right-hand side of the level's V-cycle problem (level 0: CG's z and r). */
  x: GPUBuffer;
  b: GPUBuffer;
}

type Bind = { pipe: GPUComputePipeline; group: GPUBindGroup; grid: Dims };

const ZERO_INIT = 1;
const PROLONG = 2;
const SELF_ZERO = 4;
const STORAGE = (): number => GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;

export class PoissonSolver {
  readonly dims: Dims;
  readonly levelDims: Dims[];
  readonly coarseSweeps: number;
  readonly recenter: boolean;
  readonly fusedCoarse: boolean;
  readonly fusedDown: boolean;
  readonly historyCapacity: number;
  readonly cells: number;
  readonly x: GPUBuffer;
  readonly r: GPUBuffer;
  readonly z: GPUBuffer;
  readonly history: GPUBuffer;
  /** The fine operator's diagonal: > 0 exactly on the cells that are degrees of freedom. */
  readonly diag: GPUBuffer;
  /** rz, alpha, beta, mean, nact, k, rr, pad, then stats (||b − Ax||², ||b||², nact, 0). */
  readonly scalars: GPUBuffer;
  /** Dispatches recorded by the last encode call. */
  lastDispatches = 0;

  private readonly owned: GPUBuffer[] = [];
  private readonly levels: Level[] = [];
  private readonly build: Bind[] = [];
  private readonly vdown: { pre: Bind[]; restrict: Bind; fused: Bind }[] = [];
  private readonly vup: Bind[][] = [];
  private readonly vcoarse: Bind[] = [];
  private readonly cg: Record<string, Bind> = {};
  private readonly jacobiBinds: Bind[] = [];
  private readonly sorBinds = new Map<number, Bind[]>();
  private readonly smoothPipe: GPUComputePipeline;
  private readonly jacobiPipe: GPUComputePipeline;
  private readonly makeLv: (dims: Dims, colour: number, flags: number, coarse: Dims | null, omega: number) => GPUBuffer;

  constructor(device: GPUDevice, o: PoissonOptions, inputs: PoissonInputs) {
    this.dims = o.dims;
    this.levelDims = poissonLevels(o.dims, o.minCoarse ?? 8);
    this.coarseSweeps = o.coarseSweeps ?? 10;
    this.recenter = o.recenter ?? false;
    this.fusedCoarse = o.fusedCoarse ?? false;
    this.fusedDown = o.fusedDown ?? false;
    this.historyCapacity = o.historyCapacity ?? 65;
    const label = o.label ?? "poisson";
    const [nx, ny, nz] = o.dims;
    this.cells = nx * ny * nz;
    const buf = (n: number, name: string, bytes = 4): GPUBuffer => {
      const b = device.createBuffer({ size: Math.max(16, n * bytes), usage: STORAGE(), label: `${label}-${name}` });
      this.owned.push(b);
      return b;
    };
    this.x = o.solution ?? buf(this.cells, "x");
    this.r = buf(this.cells, "r");
    this.z = buf(this.cells, "z");
    const p = buf(this.cells, "p");
    const q = buf(this.cells, "q");
    const grid0 = fullGrid(o.dims);
    const npart = grid0[0] * grid0[1] * grid0[2];
    const part = buf(npart, "partials", 16);
    this.scalars = buf(16, "scalars");
    this.history = buf(this.historyCapacity, "history", 16);
    const dummy = buf(4, "dummy");

    this.levelDims.forEach((dims, l) => {
      const n = dims[0] * dims[1] * dims[2];
      this.levels.push({
        dims,
        d: buf(n, `L${l}-diag`),
        ax: buf(n, `L${l}-ax`),
        ay: buf(n, `L${l}-ay`),
        az: buf(n, `L${l}-az`),
        x: l === 0 ? this.z : buf(n, `L${l}-x`),
        b: l === 0 ? this.r : buf(n, `L${l}-b`),
      });
    });

    this.diag = this.levels[0]!.d;
    const mod = (code: string, name: string): GPUShaderModule => device.createShaderModule({ code, label: `${label}-${name}` });
    const levelMod = mod(levelSrc, "level");
    const smoothMod = mod(smoothSrc, "smooth");
    const cgMod = mod(cgSrc, "cg");
    const pipe = (module: GPUShaderModule, entryPoint: string): GPUComputePipeline =>
      device.createComputePipeline({ label: `${label}-${entryPoint}`, layout: "auto", compute: { module, entryPoint } });
    const uni = (data: ArrayBuffer, name: string): GPUBuffer => {
      const u = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: `${label}-${name}` });
      device.queue.writeBuffer(u, 0, data);
      this.owned.push(u);
      return u;
    };
    this.makeLv = (dims, colour, flags, coarse, omega) => {
      const a = new ArrayBuffer(32);
      new Uint32Array(a, 0, 7).set([dims[0], dims[1], dims[2], colour, flags, coarse?.[0] ?? 1, coarse?.[1] ?? 1]);
      new Float32Array(a, 28, 1)[0] = omega;
      return uni(a, `lv-${dims.join("x")}-${colour}-${flags}`);
    };
    const group = (pl: GPUComputePipeline, entries: Record<number, GPUBuffer>): GPUBindGroup =>
      device.createBindGroup({
        layout: pl.getBindGroupLayout(0),
        entries: Object.entries(entries).map(([k, b]) => ({ binding: Number(k), resource: { buffer: b } })),
      });
    const bind = (pl: GPUComputePipeline, entries: Record<number, GPUBuffer>, grid: Dims): Bind => ({ pipe: pl, group: group(pl, entries), grid });

    // ---- build ----
    const assemble = pipe(levelMod, "assemble");
    const coarsen = pipe(levelMod, "coarsen");
    const fixup = pipe(levelMod, "fixup");
    const L0 = this.levels[0]!;
    this.build.push(
      bind(assemble, { 0: this.makeLv(o.dims, 0, 0, null, 1), 1: inputs.types, 2: inputs.wx, 3: inputs.wy, 4: inputs.wz, 5: L0.d, 6: L0.ax, 7: L0.ay, 8: L0.az }, grid0),
    );
    for (let l = 1; l < this.levels.length; l += 1) {
      const f = this.levels[l - 1]!;
      const c = this.levels[l]!;
      this.build.push(
        bind(coarsen, { 0: this.makeLv(f.dims, 0, 0, c.dims, 1), 9: f.d, 10: f.ax, 11: f.ay, 12: f.az, 5: c.d, 6: c.ax, 7: c.ay, 8: c.az }, fullGrid(c.dims)),
        bind(fixup, { 0: this.makeLv(c.dims, 0, 0, null, 1), 9: c.d, 6: c.ax, 7: c.ay, 8: c.az }, fullGrid(c.dims)),
      );
    }

    // ---- V-cycle ----
    this.smoothPipe = pipe(smoothMod, "rb_half");
    this.jacobiPipe = pipe(smoothMod, "jacobi");
    const restrict = pipe(smoothMod, "residual_restrict");
    const downFused = pipe(smoothMod, "down_tiled");
    const sm = (lv: Level, colour: number, flags: number, xc: GPUBuffer, coarse: Dims | null, omega = 1): Bind =>
      bind(this.smoothPipe, { 0: this.makeLv(lv.dims, colour, flags, coarse, omega), 1: lv.d, 2: lv.ax, 3: lv.ay, 4: lv.az, 5: lv.x, 6: lv.b, 7: xc }, smoothGrid(lv.dims));
    const last = this.levels.length - 1;
    for (let l = 0; l < last; l += 1) {
      const lv = this.levels[l]!;
      const c = this.levels[l + 1]!;
      this.vdown.push({
        pre: [sm(lv, 0, ZERO_INIT, dummy, null), sm(lv, 1, 0, dummy, null)],
        restrict: bind(restrict, { 0: this.makeLv(lv.dims, 0, 0, c.dims, 1), 1: lv.d, 2: lv.ax, 3: lv.ay, 4: lv.az, 5: lv.x, 6: lv.b, 8: c.b }, fullGrid(c.dims)),
        fused: bind(
          downFused,
          { 0: this.makeLv(lv.dims, 0, 0, c.dims, 1), 1: lv.d, 2: lv.ax, 3: lv.ay, 4: lv.az, 5: lv.x, 6: lv.b, 8: c.b },
          [Math.ceil(c.dims[0] / 4), Math.ceil(c.dims[1] / 4), Math.ceil(c.dims[2] / 4)],
        ),
      });
      this.vup.push([sm(lv, 1, PROLONG, c.x, c.dims), sm(lv, 0, 0, dummy, null)]);
    }
    const lc = this.levels[last]!;
    const cR0 = sm(lc, 0, ZERO_INIT, dummy, null);
    const cB = sm(lc, 1, 0, dummy, null);
    const cR = sm(lc, 0, 0, dummy, null);
    if (this.fusedCoarse) {
      const cs = pipe(smoothMod, "coarse_solve");
      const steps = coarseSchedule(this.coarseSweeps).length;
      this.vcoarse.push(bind(cs, { 0: this.makeLv(lc.dims, steps, 0, null, 1), 1: lc.d, 2: lc.ax, 3: lc.ay, 4: lc.az, 5: lc.x, 6: lc.b, 7: dummy }, [1, 1, 1]));
    } else {
      coarseSchedule(this.coarseSweeps).forEach((colour, s) => this.vcoarse.push(s === 0 ? cR0 : colour === 1 ? cB : cR));
    }

    // ---- CG ----
    const cgu = new ArrayBuffer(32);
    new Uint32Array(cgu).set([nx, ny, nz, npart, this.recenter ? 1 : 0, this.historyCapacity, 0, 0]);
    const U = uni(cgu, "cg");
    const A = { 1: L0.d, 2: L0.ax, 3: L0.ay, 4: L0.az };
    const one: Dims = [1, 1, 1];
    const cgBind = (entry: string, entries: Record<number, GPUBuffer>, grid: Dims = grid0): void => {
      this.cg[entry] = bind(pipe(cgMod, entry), { 0: U, ...entries }, grid);
    };
    cgBind("cg_init", { ...A, 5: this.x, 6: this.r, 10: inputs.rhs, 11: part });
    const cold = new Uint32Array(cgu.slice(0));
    cold[4] = (this.recenter ? 1 : 0) | 2;
    this.cg.cg_init_cold = bind(this.cg.cg_init!.pipe, { 0: uni(cold.buffer, "cg-cold"), ...A, 5: this.x, 6: this.r, 10: inputs.rhs, 11: part }, grid0);
    cgBind("count_active", { 1: L0.d, 11: part });
    cgBind("matvec", { ...A, 8: p, 9: q, 11: part });
    cgBind("update_xr", { 1: L0.d, 5: this.x, 6: this.r, 8: p, 9: q, 11: part, 12: this.scalars });
    cgBind("recenter", { 1: L0.d, 6: this.r, 12: this.scalars });
    cgBind("dot_rz", { 6: this.r, 14: this.z, 11: part });
    cgBind("update_p", { 8: p, 14: this.z, 12: this.scalars });
    cgBind("true_residual", { ...A, 5: this.x, 10: inputs.rhs, 11: part });
    for (const red of ["reduce_init", "reduce_alpha", "reduce_rr", "reduce_true", "reduce_rz0", "reduce_beta"]) {
      cgBind(red, { 11: part, 12: this.scalars, 13: this.history }, one);
    }
    cgBind("reduce_stats", { 11: part, 12: this.scalars }, one);
    cgBind("reduce_nact", { 11: part, 12: this.scalars }, one);

    // ---- baselines on the fine operator: Jacobi ping-pongs x <-> z, SOR runs in place on x ----
    const fineX: Level = { ...L0, x: this.x, b: inputs.rhs };
    const jac = (flags: number, out: GPUBuffer, xin: GPUBuffer, omega: number): Bind =>
      bind(this.jacobiPipe, { 0: this.makeLv(o.dims, 0, flags, null, omega), 1: L0.d, 2: L0.ax, 3: L0.ay, 4: L0.az, 5: out, 6: inputs.rhs, 9: xin }, grid0);
    // [zero-start into x, zero-start into z, z <- x, x <- z]: start where an n-sweep run ends in x
    this.jacobiBinds.push(jac(ZERO_INIT, this.x, this.z, 1), jac(ZERO_INIT, this.z, this.x, 1), jac(0, this.z, this.x, 1), jac(0, this.x, this.z, 1));
    this.sorFactory = (omega: number): Bind[] => [
      sm(fineX, 0, ZERO_INIT, dummy, null, omega),
      sm(fineX, 1, SELF_ZERO, dummy, null, omega),
      sm(fineX, 0, 0, dummy, null, omega),
      sm(fineX, 1, 0, dummy, null, omega),
    ];
  }

  private readonly sorFactory: (omega: number) => Bind[];

  private run(pass: GPUComputePassEncoder, b: Bind): void {
    pass.setPipeline(b.pipe);
    pass.setBindGroup(0, b.group);
    pass.dispatchWorkgroups(b.grid[0], b.grid[1], b.grid[2]);
    this.lastDispatches += 1;
  }

  /** Operator hierarchy from the inputs (run whenever types or weights change). */
  encodeBuild(pass: GPUComputePassEncoder): void {
    this.lastDispatches = 0;
    for (const b of this.build) this.run(pass, b);
    this.run(pass, this.cg.count_active!);
    this.run(pass, this.cg.reduce_nact!);
  }

  /** z = M r: one V-cycle on the CG residual (exposed for timing). */
  encodeVcycle(pass: GPUComputePassEncoder): void {
    for (const d of this.vdown) {
      if (this.fusedDown) {
        this.run(pass, d.fused);
        continue;
      }
      this.run(pass, d.pre[0]!);
      this.run(pass, d.pre[1]!);
      this.run(pass, d.restrict);
    }
    for (const b of this.vcoarse) this.run(pass, b);
    for (let l = this.vup.length - 1; l >= 0; l -= 1) {
      this.run(pass, this.vup[l]![0]!);
      this.run(pass, this.vup[l]![1]!);
    }
  }

  /**
   * `iterations` PCG iterations into `x`. Starts from x = 0 unless `warmStart` (x then holds
   * the previous solution, e.g. last step's pressure). Run `encodeBuild` first, and again
   * whenever the inputs' types or weights change. `trace` also records the true
   * residual every iteration (two more dispatches each; for measurement, not shipping).
   */
  encodeSolve(pass: GPUComputePassEncoder, iterations: number, opts: { warmStart?: boolean; trace?: boolean } = {}): void {
    this.lastDispatches = 0;
    const c = this.cg;
    this.run(pass, opts.warmStart ? c.cg_init! : c.cg_init_cold!);
    this.run(pass, c.reduce_init!);
    if (this.recenter) this.run(pass, c.recenter!);
    this.encodeVcycle(pass);
    this.run(pass, c.dot_rz!);
    this.run(pass, c.reduce_rz0!);
    this.run(pass, c.update_p!);
    for (let k = 0; k < iterations; k += 1) {
      this.run(pass, c.matvec!);
      this.run(pass, c.reduce_alpha!);
      this.run(pass, c.update_xr!);
      this.run(pass, c.reduce_rr!);
      if (this.recenter) this.run(pass, c.recenter!);
      if (opts.trace) {
        this.run(pass, c.true_residual!);
        this.run(pass, c.reduce_true!);
      }
      this.encodeVcycle(pass);
      this.run(pass, c.dot_rz!);
      this.run(pass, c.reduce_beta!);
      this.run(pass, c.update_p!);
    }
  }

  /** q = A p with its dot product (one PCG mat-vec; exposed for timing). */
  encodeMatvec(pass: GPUComputePassEncoder): void {
    this.run(pass, this.cg.matvec!);
  }

  /** scalars.stats = (||b − A x||², ||b||², nact): recentered when `recenter`. */
  encodeResidual(pass: GPUComputePassEncoder): void {
    this.run(pass, this.cg.true_residual!);
    this.run(pass, this.cg.reduce_stats!);
  }

  /** Baseline: `sweeps` Jacobi iterations from x = 0, ending in x (z is the ping-pong buffer). */
  encodeJacobi(pass: GPUComputePassEncoder, sweeps: number): void {
    this.lastDispatches = 0;
    let inX = sweeps % 2 === 1;
    this.run(pass, inX ? this.jacobiBinds[0]! : this.jacobiBinds[1]!);
    for (let s = 1; s < sweeps; s += 1) {
      this.run(pass, inX ? this.jacobiBinds[2]! : this.jacobiBinds[3]!);
      inX = !inX;
    }
  }

  /** Baseline: `sweeps` red-black Gauss–Seidel (omega 1) or SOR sweeps from x = 0, in place on x. */
  encodeRbgs(pass: GPUComputePassEncoder, sweeps: number, omega = 1): void {
    this.lastDispatches = 0;
    let b = this.sorBinds.get(omega);
    if (!b) {
      b = this.sorFactory(omega);
      this.sorBinds.set(omega, b);
    }
    for (let s = 0; s < sweeps; s += 1) {
      this.run(pass, s === 0 ? b[0]! : b[2]!);
      this.run(pass, s === 0 ? b[1]! : b[3]!);
    }
  }

  destroy(): void {
    for (const b of this.owned) b.destroy();
  }
}
