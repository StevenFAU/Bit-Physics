// Wave Tank — the live water (09-pic-flip.md, "The model"). The shipped APIC
// kernels (packages/pic-flip/src/picflip_core.wgsl, the same module v1 and the
// gate run) on a flume-sized grid, in the shipped pass order
// (src/solver.ts encodeStep):
//   P2G → grid decode + gravity → labels → solid restore → rhs (backward div +
//   drift) → PRESSURE → forward-gradient update → solid restore → divergence
//   probe → air extrapolation → G2P → CFL substeps → advect → push-apart →
//   per-particle aux.
// Two things differ from v1's live path, both outside the kernels:
//   * PRESSURE is the shared UAAMG-PCG solver (@bp/gpu PoissonSolver, spike:
//     docs/planning/rebuild-v2/poisson-solver-spike.md) with a fixed iteration
//     count, the hierarchy rebuilt every step from the shipped labels (the
//     same 0 air / 1 fluid / 2 solid codes) and unit face weights, and b =
//     −dx² rhs (bridge.wgsl). Its solution buffer IS the shipped pressure
//     buffer pr_in, so grad_update and paux_pass read it unchanged. The
//     shipped RBGS + SOR (ω 1.9, 40 sweeps, warm) stays selectable as the
//     comparison (`solver = "sor"`).
//   * push-apart's cell lists come from @bp/gpu CountingSort instead of the
//     shipped two-level Blelloch scan, whose capacity is 512 × 512 = 262,144
//     cells (64³) — the flume's T3 grid has 786,432. The shipped pp_hist,
//     cell_sort (per-cell ascending id: deterministic order), pp_jacobi and
//     pp_apply run on CountingSort's cellStart / order unchanged.
// Every pass of a step goes into one compute pass per phase (dispatches in a
// pass are ordered); the gate path keeps v1's one-pass-per-dispatch encoding.

import { CountingSort, PoissonSolver } from "@bp/gpu";
import coreWgsl from "../../../../src/picflip_core.wgsl?raw";
import { FP_SCALE } from "../../solver.js";
import type { Mode } from "../../solver.js";
import bridgeWgsl from "./bridge.wgsl?raw";

export type Dims = readonly [number, number, number];
export type PressureKind = "uaamg" | "sor";

export interface TankParams {
  dims: Dims;
  nWall: number;
  dx: number;
  dt: number;
  rho: number;
  gravity: [number, number, number];
  mode: Mode;
  nExtrap: number;
  cfl: number;
  driftOn: boolean;
  driftK: number;
  pushOn: boolean;
  pushIters: number;
  pushRadiusFactor: number;
  flipRatio: number;
  vmax: number;
}

/** The shipped live solver's settings (v1 liveConfig): RBGS + SOR, warm-started. */
export const SHIPPED_SOR = { omega: 1.9, sweeps: 40 };

const U_SIZE = 160;
const MODE_CODE: Record<Mode, number> = { pic: 0, flip: 1, apic: 2 };

// Per-entry storage bindings: src/solver.ts BINDINGS for the entries the live
// step uses (layout "auto" prunes what an entry does not reference).
const BINDINGS: Record<string, number[]> = {
  clear_grid: [4, 5, 15],
  p2g: [1, 2, 3, 4, 5, 20],
  grid_update: [4, 6, 7],
  labels_pass: [5, 8, 9],
  measure_rho_rest: [6, 8, 15],
  bc_restore: [6, 8, 9],
  compute_rhs: [6, 8, 12],
  rbgs_red: [8, 10, 12],
  rbgs_black: [8, 10, 12],
  grad_update: [6, 8, 10],
  div_measure: [6, 8, 15],
  extrap_init: [6, 8, 13],
  extrap_layer: [6, 8, 13, 14],
  g2p: [1, 2, 3, 6, 7, 15, 23],
  compute_nsub: [15],
  advect: [1, 6, 7, 26],
  paux_pass: [1, 6, 8, 10, 23],
  pp_clear: [5],
  pp_hist: [1, 5, 20],
  cell_sort: [15, 17, 19],
  pp_jacobi: [1, 17, 19, 22],
  pp_apply: [1, 22],
};
const PARTICLE_ENTRY = /^(p2g|g2p|advect|paux_pass|pp_hist|cell_sort|pp_jacobi|pp_apply)$/;

/** The shipped uniform, packed as src/solver.ts configure() packs it. */
export function packParams(p: TankParams, n: number, rhoRest: number): Float32Array {
  const [nx, ny, nz] = p.dims;
  const f = new Float32Array(U_SIZE / 4);
  const u = new Uint32Array(f.buffer);
  f.set([p.gravity[0], p.gravity[1], p.gravity[2], 0], 0);
  f.set([0, 0, 0, 0], 4); // no obstacle (M1: the paddle)
  f.set([0, 0, 0, 0], 8);
  u[12] = nx;
  u[13] = ny;
  u[14] = nz;
  u[15] = nx * ny * nz;
  u[16] = n;
  u[17] = p.nWall;
  u[18] = MODE_CODE[p.mode];
  u[19] = p.driftOn ? 1 : 0;
  f[20] = p.dx;
  f[21] = 1 / p.dx;
  f[22] = p.dt;
  f[23] = p.rho;
  f[24] = FP_SCALE;
  f[25] = 1 / FP_SCALE;
  f[26] = p.cfl;
  f[27] = p.driftK;
  f[28] = p.flipRatio;
  f[29] = p.pushRadiusFactor * p.dx;
  f[30] = SHIPPED_SOR.omega;
  f[31] = rhoRest;
  f[32] = p.nWall * p.dx;
  f[33] = (nx - 1 - p.nWall) * p.dx;
  f[34] = (ny - 1 - p.nWall) * p.dx;
  f[35] = (nz - 1 - p.nWall) * p.dx;
  f[36] = p.vmax;
  return f;
}

export interface TankKernels {
  pipes: Map<string, GPUComputePipeline>;
  bridge: GPUComputePipeline;
}

/** Compile the shipped module's live entries and the bridge (once per page). */
export async function compileTankKernels(device: GPUDevice): Promise<TankKernels> {
  const module = device.createShaderModule({ code: coreWgsl, label: "picflip-core-live" });
  const pipes = new Map<string, GPUComputePipeline>();
  const bridgeModule = device.createShaderModule({ code: bridgeWgsl, label: "picflip-bridge" });
  const [bridge] = await Promise.all([
    device.createComputePipelineAsync({ label: "scale_rhs", layout: "auto", compute: { module: bridgeModule, entryPoint: "scale_rhs" } }),
    ...Object.keys(BINDINGS).map(async (entry) => {
      pipes.set(entry, await device.createComputePipelineAsync({ label: entry, layout: "auto", compute: { module, entryPoint: entry } }));
    }),
  ]);
  return { pipes, bridge: bridge as GPUComputePipeline };
}

export interface PressureSample {
  /** Relative residual ‖b − Ax‖₂ / ‖b‖₂ and max |b − Ax| / max |b| (f64, from the f32 solution). */
  rel: number;
  relMax: number;
  /** The shipped divergence probe after the projection: max |div u| over fluid nodes, 1/s. */
  maxDiv: number;
}

export interface PressureMeasurement {
  step: number;
  time: number;
  fluidCells: number;
  airFaces: number;
  bNorm: number;
  /** max |div u| over fluid nodes before the projection, 1/s (from the right-hand side, drift off). */
  maxDivBefore: number;
  cold: Record<number, PressureSample>;
  warm: Record<number, PressureSample>;
  sorWarm: PressureSample;
  sorCold: PressureSample;
}

const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;

export class Tank {
  readonly dims: Dims;
  readonly cells: number;
  readonly maxN: number;
  readonly buf: Record<string, GPUBuffer>;
  readonly poisson: PoissonSolver;
  readonly sort: CountingSort;
  params: TankParams;
  n = 0;
  steps = 0;
  rhoRest = 0;
  /** Pressure solver of the live step; "sor" is v1's shipped live solver (comparison). */
  solver: PressureKind = "uaamg";
  /** UAAMG-PCG iterations per step (spike: 12 for Wave Tank; the app sets it per tier). */
  iterations = 12;
  /** Start each solve from the previous step's pressure. */
  warmStart = true;

  private readonly uniform: GPUBuffer;
  private readonly bridgeUniform: GPUBuffer;
  private readonly groups = new Map<string, GPUBindGroup>();
  private readonly extrapBA: GPUBindGroup;
  private readonly bridgeGroup: GPUBindGroup;
  private readonly prev: GPUBuffer;
  private haveSolution = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly k: TankKernels,
    params: TankParams,
    maxN: number,
  ) {
    this.params = params;
    this.dims = params.dims;
    const G = params.dims[0] * params.dims[1] * params.dims[2];
    this.cells = G;
    this.maxN = maxN;
    const mk = (size: number, label: string): GPUBuffer => device.createBuffer({ size: Math.max(16, size), usage: STORAGE, label: `tank-${label}` });
    this.uniform = device.createBuffer({ size: U_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: "tank-params" });
    this.buf = {
      pos: mk(maxN * 16, "pos"),
      vel: mk(maxN * 16, "vel"),
      cmat: mk(maxN * 48, "cmat"),
      gatom: mk(G * 16, "gatom"),
      count: mk(G * 4, "count"),
      gridVel: mk(G * 16, "grid-vel"),
      gridVelOld: mk(G * 16, "grid-vel-old"),
      labels: mk(G * 4, "labels"),
      solidVel: mk(G * 16, "solid-vel"),
      prA: mk(G * 4, "pressure"),
      rhs: mk(G * 4, "rhs"),
      b: mk(G * 4, "poisson-b"),
      ones: mk(G * 4, "face-weights"),
      knownA: mk(G * 4, "known-a"),
      knownB: mk(G * 4, "known-b"),
      reduce: mk(64, "reduce"),
      cellOf: mk(maxN * 4, "cell-of"),
      disp: mk(maxN * 16, "disp"),
      paux: mk(maxN * 16, "paux"),
    };
    this.prev = mk(G * 4, "pressure-prev");
    device.queue.writeBuffer(this.buf.ones!, 0, new Float32Array(G).fill(1));
    this.sort = new CountingSort(device, { maxItems: maxN, keyCount: G, label: "tank-cells" });
    this.poisson = new PoissonSolver(
      device,
      { dims: params.dims, solution: this.buf.prA, historyCapacity: 64, label: "tank-pressure" },
      { types: this.buf.labels!, wx: this.buf.ones!, wy: this.buf.ones!, wz: this.buf.ones!, rhs: this.buf.b! },
    );

    const slot: Record<number, GPUBuffer> = {
      1: this.buf.pos!,
      2: this.buf.vel!,
      3: this.buf.cmat!,
      4: this.buf.gatom!,
      5: this.buf.count!,
      6: this.buf.gridVel!,
      7: this.buf.gridVelOld!,
      8: this.buf.labels!,
      9: this.buf.solidVel!,
      10: this.buf.prA!,
      12: this.buf.rhs!,
      13: this.buf.knownA!,
      14: this.buf.knownB!,
      15: this.buf.reduce!,
      17: this.sort.cellStart,
      19: this.sort.order,
      20: this.buf.cellOf!,
      22: this.buf.disp!,
      23: this.buf.paux!,
      26: this.buf.reduce!,
    };
    const bind = (entry: string, over: Record<number, GPUBuffer> = {}): GPUBindGroup => {
      const pipe = k.pipes.get(entry)!;
      const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: this.uniform } }];
      for (const b of BINDINGS[entry]!) entries.push({ binding: b, resource: { buffer: over[b] ?? slot[b]! } });
      return device.createBindGroup({ label: `tank-${entry}`, layout: pipe.getBindGroupLayout(0), entries });
    };
    for (const entry of Object.keys(BINDINGS)) this.groups.set(entry, bind(entry));
    this.extrapBA = bind("extrap_layer", { 13: this.buf.knownB!, 14: this.buf.knownA! });
    this.bridgeUniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: "tank-bridge" });
    this.bridgeGroup = device.createBindGroup({
      label: "tank-bridge",
      layout: k.bridge.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.bridgeUniform } },
        { binding: 1, resource: { buffer: this.buf.rhs! } },
        { binding: 2, resource: { buffer: this.buf.b! } },
      ],
    });
    this.configure();
  }

  get time(): number {
    return this.steps * this.params.dt;
  }

  /** Write the uniform (after any change to params, n or rhoRest). */
  configure(): void {
    this.device.queue.writeBuffer(this.uniform, 0, packParams(this.params, this.n, this.rhoRest));
    const sb = new ArrayBuffer(16);
    new Uint32Array(sb)[0] = this.cells;
    new Float32Array(sb)[1] = -this.params.dx * this.params.dx;
    this.device.queue.writeBuffer(this.bridgeUniform, 0, sb);
  }

  private run(pass: GPUComputePassEncoder, entry: string, threads: number, group?: GPUBindGroup): void {
    const wg = entry === "compute_nsub" ? 1 : PARTICLE_ENTRY.test(entry) ? 64 : 256;
    pass.setPipeline(this.k.pipes.get(entry)!);
    pass.setBindGroup(0, group ?? this.groups.get(entry)!);
    pass.dispatchWorkgroups(Math.max(1, Math.ceil(threads / wg)));
  }

  /** P2G through the shipped right-hand side, then b for the shared solver. */
  private encodeToRhs(pass: GPUComputePassEncoder): void {
    const G = this.cells;
    this.run(pass, "clear_grid", G);
    this.run(pass, "p2g", this.n);
    this.run(pass, "grid_update", G);
    this.run(pass, "labels_pass", G);
    this.run(pass, "bc_restore", G);
    this.run(pass, "compute_rhs", G);
    pass.setPipeline(this.k.bridge);
    pass.setBindGroup(0, this.bridgeGroup);
    pass.dispatchWorkgroups(Math.ceil(G / 256));
  }

  /** `count` steps into `enc`; profiler passes are named solver-<phase>-<step>. */
  encodeSteps(enc: GPUCommandEncoder, count: number, ts?: (name: string) => GPUComputePassTimestampWrites | undefined): void {
    if (this.n === 0) return;
    const G = this.cells;
    const N = this.n;
    const p = this.params;
    for (let s = 0; s < count; s += 1) {
      const tag = count > 1 ? `-${s}` : "";
      const a = enc.beginComputePass({ label: "tank-p2g", timestampWrites: ts?.(`solver-p2g${tag}`) });
      this.encodeToRhs(a);
      a.end();

      const sor = this.solver === "sor";
      const cold = sor ? !this.warmStart : !(this.warmStart && this.haveSolution);
      if (sor && cold) enc.clearBuffer(this.buf.prA!);
      const b = enc.beginComputePass({ label: "tank-pressure", timestampWrites: ts?.(`solver-pressure${tag}`) });
      if (sor) {
        for (let it = 0; it < SHIPPED_SOR.sweeps; it += 1) {
          this.run(b, "rbgs_red", G);
          this.run(b, "rbgs_black", G);
        }
      } else {
        this.poisson.encodeBuild(b);
        this.poisson.encodeSolve(b, this.iterations, { warmStart: !cold });
      }
      this.run(b, "grad_update", G);
      b.end();
      this.haveSolution = true;

      const c = enc.beginComputePass({ label: "tank-g2p", timestampWrites: ts?.(`solver-g2p${tag}`) });
      this.run(c, "bc_restore", G);
      this.run(c, "div_measure", G);
      this.run(c, "extrap_init", G);
      for (let l = 0; l < p.nExtrap; l += 1) this.run(c, "extrap_layer", G, l % 2 === 0 ? undefined : this.extrapBA);
      this.run(c, "g2p", N);
      this.run(c, "compute_nsub", 1);
      this.run(c, "advect", N);
      c.end();

      const d = enc.beginComputePass({ label: "tank-push", timestampWrites: ts?.(`solver-push${tag}`) });
      if (p.pushOn) {
        for (let it = 0; it < p.pushIters; it += 1) {
          this.run(d, "pp_clear", G);
          this.run(d, "pp_hist", N);
          this.sort.encode(d, this.buf.cellOf!);
          this.run(d, "cell_sort", G);
          this.run(d, "pp_jacobi", N);
          this.run(d, "pp_apply", N);
        }
      }
      this.run(d, "paux_pass", N);
      d.end();
      this.steps += 1;
    }
  }

  /** Replace the particles (xyz triples, at rest) and measure the frame-0 rest density. */
  async load(positions: Float32Array, n: number): Promise<void> {
    if (n > this.maxN) throw new Error(`Tank: ${n} particles > capacity ${this.maxN}`);
    const p4 = new Float32Array(n * 4);
    for (let i = 0; i < n; i += 1) {
      p4[4 * i] = positions[3 * i]!;
      p4[4 * i + 1] = positions[3 * i + 1]!;
      p4[4 * i + 2] = positions[3 * i + 2]!;
    }
    const q = this.device.queue;
    q.writeBuffer(this.buf.pos!, 0, p4);
    q.writeBuffer(this.buf.vel!, 0, new Float32Array(n * 4));
    q.writeBuffer(this.buf.cmat!, 0, new Float32Array(n * 12));
    q.writeBuffer(this.buf.paux!, 0, new Float32Array(n * 4));
    this.n = n;
    this.steps = 0;
    this.haveSolution = false;
    this.sort.setCount(n);
    // frame-0 rest density (regularizer #2 threshold): measured, then pinned (v1)
    this.rhoRest = 0;
    this.configure();
    const enc = this.device.createCommandEncoder({ label: "tank-rho-rest" });
    enc.clearBuffer(this.buf.reduce!);
    enc.clearBuffer(this.buf.prA!);
    const pass = enc.beginComputePass();
    const G = this.cells;
    this.run(pass, "clear_grid", G);
    this.run(pass, "p2g", n);
    this.run(pass, "grid_update", G);
    this.run(pass, "labels_pass", G);
    this.run(pass, "measure_rho_rest", G);
    pass.end();
    q.submit([enc.finish()]);
    const r = await this.readReduce();
    this.rhoRest = r.rhoRest;
    this.configure();
  }

  async read(src: GPUBuffer, bytes: number): Promise<ArrayBuffer> {
    const size = (bytes + 3) & ~3;
    const staging = this.device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ, label: "tank-read" });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(src, 0, staging, 0, size);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = staging.getMappedRange().slice(0);
    staging.unmap();
    staging.destroy();
    return out;
  }

  /** The shipped reduce slots: max speed, CFL substeps, rest density, sort saturation, max post-projection |div u|. */
  async readReduce(): Promise<{ maxSpeed: number; nSub: number; rhoRest: number; sortSaturated: boolean; maxDiv: number }> {
    const r = new Uint32Array(await this.read(this.buf.reduce!, 32));
    const f = new Float32Array(r.buffer);
    return { maxSpeed: f[0]!, nSub: r[1]!, rhoRest: f[2]!, sortSaturated: r[3] !== 0, maxDiv: f[4]! };
  }

  /** Positions and velocities, vec4 per particle. */
  async readParticles(): Promise<{ pos: Float32Array; vel: Float32Array }> {
    const [p, v] = await Promise.all([this.read(this.buf.pos!, this.n * 16), this.read(this.buf.vel!, this.n * 16)]);
    return { pos: new Float32Array(p), vel: new Float32Array(v) };
  }

  /**
   * The pressure solve on the running liquid, measured without advancing it:
   * this step's system (the current particles' P2G, labels and right-hand
   * side) solved from zero and from the previous step's pressure for each K,
   * plus v1's shipped RBGS + SOR (40 sweeps, warm and cold). Each variant
   * re-runs P2G (fixed-point: bit-identical each time), solves, applies the
   * shipped gradient update and reads the shipped divergence probe; the
   * residual is computed in f64 on the CPU from the f32 solution. The
   * previous pressure is restored afterwards, and the next step rebuilds the
   * grid from the particles, so the live run continues as if nothing happened.
   */
  async measurePressure(ks: number[]): Promise<PressureMeasurement> {
    const d = this.device;
    const G = this.cells;
    let enc = d.createCommandEncoder({ label: "tank-measure-build" });
    enc.copyBufferToBuffer(this.buf.prA!, 0, this.prev, 0, G * 4);
    let pass = enc.beginComputePass();
    this.encodeToRhs(pass);
    pass.end();
    d.queue.submit([enc.finish()]);
    const [labels, b] = await Promise.all([this.read(this.buf.labels!, G * 4).then((x) => new Uint32Array(x)), this.read(this.buf.b!, G * 4).then((x) => new Float32Array(x))]);
    const [nx, ny, nz] = this.dims;
    const p = this.params;
    let bb = 0;
    let bmax = 0;
    let fluid = 0;
    let airFaces = 0;
    const nbs = [-1, 1, -nx, nx, -nx * ny, nx * ny];
    for (let c = 0; c < G; c += 1) {
      if (labels[c] !== 1) continue;
      fluid += 1;
      bb += b[c]! * b[c]!;
      bmax = Math.max(bmax, Math.abs(b[c]!));
      for (const o of nbs) if (labels[c + o] === 0) airFaces += 1;
    }
    // b = −dx² ((ρ/Δt) div u − drift); with the drift term this is an upper-bound proxy
    const maxDivBefore = bmax / (p.dx * p.dx) / (p.rho / p.dt);
    const residual = (x: Float32Array, maxDiv: number): PressureSample => {
      let rr = 0;
      let rmax = 0;
      for (let k = 1; k < nz - 1; k += 1) {
        for (let j = 1; j < ny - 1; j += 1) {
          for (let i = 1; i < nx - 1; i += 1) {
            const c = i + nx * (j + ny * k);
            if (labels[c] !== 1) continue;
            let diag = 0;
            let off = 0;
            for (const o of nbs) {
              const l = labels[c + o];
              if (l === 2) continue;
              diag += 1;
              if (l === 1) off += x[c + o]!;
            }
            const r = b[c]! - (diag * x[c]! - off);
            rr += r * r;
            rmax = Math.max(rmax, Math.abs(r));
          }
        }
      }
      return { rel: Math.sqrt(rr / Math.max(bb, 1e-300)), relMax: rmax / Math.max(bmax, 1e-300), maxDiv };
    };
    const solveAndRead = async (encode: (p: GPUComputePassEncoder) => void, warm: boolean): Promise<PressureSample> => {
      enc = d.createCommandEncoder({ label: "tank-measure-solve" });
      if (warm) enc.copyBufferToBuffer(this.prev, 0, this.buf.prA!, 0, G * 4);
      else enc.clearBuffer(this.buf.prA!);
      pass = enc.beginComputePass();
      this.encodeToRhs(pass);
      encode(pass);
      this.run(pass, "grad_update", G);
      this.run(pass, "bc_restore", G);
      this.run(pass, "div_measure", G);
      pass.end();
      d.queue.submit([enc.finish()]);
      const [x, r] = await Promise.all([this.read(this.buf.prA!, G * 4), this.readReduce()]);
      return residual(new Float32Array(x), r.maxDiv);
    };
    const cold: Record<number, PressureSample> = {};
    const warm: Record<number, PressureSample> = {};
    for (const K of ks) {
      cold[K] = await solveAndRead((q) => {
        this.poisson.encodeBuild(q);
        this.poisson.encodeSolve(q, K);
      }, false);
      warm[K] = await solveAndRead((q) => {
        this.poisson.encodeBuild(q);
        this.poisson.encodeSolve(q, K, { warmStart: true });
      }, true);
    }
    const sor = (q: GPUComputePassEncoder): void => {
      for (let it = 0; it < SHIPPED_SOR.sweeps; it += 1) {
        this.run(q, "rbgs_red", G);
        this.run(q, "rbgs_black", G);
      }
    };
    const sorWarm = await solveAndRead(sor, true);
    const sorCold = await solveAndRead(sor, false);
    enc = d.createCommandEncoder({ label: "tank-measure-restore" });
    enc.copyBufferToBuffer(this.prev, 0, this.buf.prA!, 0, G * 4);
    pass = enc.beginComputePass();
    this.encodeToRhs(pass);
    pass.end();
    d.queue.submit([enc.finish()]);
    await d.queue.onSubmittedWorkDone();
    return { step: this.steps, time: this.time, fluidCells: fluid, airFaces, bNorm: Math.sqrt(bb), maxDivBefore, cold, warm, sorWarm, sorCold };
  }

  destroy(): void {
    for (const b of Object.values(this.buf)) b.destroy();
    this.prev.destroy();
    this.poisson.destroy();
    this.sort.destroy();
  }
}
