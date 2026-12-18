// Poisson solver spike benchmark (docs/planning/rebuild-v2/poisson-solver-spike.md).
// Not a sim page: run.mjs drives it in headless Chromium and collects the JSON.
//
// window.__poisson.info()            adapter, features, limits
// window.__poisson.run(name, cfg)    one canonical problem: f32 convergence trace, solutions
//                                    at fixed iteration counts (kept for readX), divergence
//                                    after projection, GPU timings, baselines at equal time
// window.__poisson.readX(key, i, n)  base64 of a kept float32 array, n bytes from byte i

import { PoissonSolver, poissonDispatchCounts } from "../../gpu/src/poisson.js";
import { makeProblem, type PoissonProblem } from "../../gpu/src/poisson-problems.js";
import divSrc from "./div.wgsl?raw";

interface RunConfig {
  /** iterations of the f32 trace (true residual every iteration) */
  traceIters: number;
  /** solutions kept for comparison against the f64 reference */
  keep: number[];
  /** fixed iteration counts to time */
  timeIters: number[];
  reps: number;
  /** skip the accuracy part (timing-only runs) */
  timingOnly?: boolean;
  /** shipped / fixed baselines: Jacobi and SOR sweep counts to report */
  jacobiSweeps: number[];
  sorSweeps: number[];
  /** shipped live Wave Tank SOR factor (pic-flip: 1.9) */
  sorOmega: number;
  fusedDown?: boolean;
  /** skip the Jacobi / SOR baselines (software-rasteriser floor runs) */
  noBaselines?: boolean;
  fusedCoarse?: boolean;
}

const kept = new Map<string, Float32Array>();
let device: GPUDevice;
let timestamps = false;
const errors: string[] = [];

async function init() {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("no adapter");
  timestamps = adapter.features.has("timestamp-query");
  // baseline device: default limits, only timestamp-query (timing, never needed by the solver)
  device = await adapter.requestDevice({ requiredFeatures: timestamps ? ["timestamp-query"] : [] });
  device.addEventListener("uncapturederror", (e) => errors.push(String((e as GPUUncapturedErrorEvent).error.message)));
  const info = adapter.info;
  return {
    ua: navigator.userAgent,
    adapter: { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description },
    timestamps,
    limits: { maxStorageBuffersPerShaderStage: device.limits.maxStorageBuffersPerShaderStage, maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize, maxBufferSize: device.limits.maxBufferSize },
  };
}

const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;

function upload(a: Float32Array | Uint32Array, label: string): GPUBuffer {
  const b = device.createBuffer({ size: Math.max(16, a.byteLength), usage: STORAGE, label });
  device.queue.writeBuffer(b, 0, a.buffer, a.byteOffset, a.byteLength);
  return b;
}

async function read(buf: GPUBuffer, bytes: number): Promise<ArrayBuffer> {
  const s = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const e = device.createCommandEncoder();
  e.copyBufferToBuffer(buf, 0, s, 0, bytes);
  device.queue.submit([e.finish()]);
  await s.mapAsync(GPUMapMode.READ);
  const out = s.getMappedRange().slice(0);
  s.unmap();
  s.destroy();
  return out;
}

/**
 * GPU time of each pass, ms: `encode(pass, rep)` per rep, each rep its own timestamped pass
 * and its own submit (no single long submit: a multi-second submit trips the GPU watchdog at
 * 256^3). The same work runs untimed for >= 60 ms first, the last batch back to back with
 * the timed reps, so the GPU has left its idle clocks (an RX 6800 XT idles at ~500 MHz
 * between light submits).
 */
async function timePasses(reps: number, encode: (pass: GPUComputePassEncoder, rep: number) => void): Promise<{ gpu: number[]; wallPerRep: number }> {
  const qs = timestamps ? device.createQuerySet({ type: "timestamp", count: reps * 2 }) : null;
  const res = qs ? device.createBuffer({ size: reps * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;
  const submitAll = (timed: boolean) => {
    for (let r = 0; r < reps; r += 1) {
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass(timed && qs ? { timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 2 * r, endOfPassWriteIndex: 2 * r + 1 } } : {});
      encode(pass, r);
      pass.end();
      if (timed && qs && res && r === reps - 1) enc.resolveQuerySet(qs, 0, reps * 2, res, 0);
      device.queue.submit([enc.finish()]);
    }
  };
  // warm-up: keep the queue busy for >= 60 ms of the same work before the timed reps
  const w0 = performance.now();
  while (performance.now() - w0 < 60) {
    submitAll(false);
    await device.queue.onSubmittedWorkDone();
  }
  submitAll(false);
  const t0 = performance.now();
  submitAll(true);
  await device.queue.onSubmittedWorkDone();
  // the timed reps queued behind the warm-up ones: wall covers both
  const wall = (performance.now() - t0) / reps;
  let gpu: number[] = [];
  if (qs && res) {
    const t = new BigUint64Array(await read(res, reps * 16));
    gpu = Array.from({ length: reps }, (_, r) => Number(t[2 * r + 1]! - t[2 * r]!) / 1e6);
    qs.destroy();
    res.destroy();
  }
  return { gpu, wallPerRep: wall };
}

const median = (a: number[]): number => {
  if (a.length === 0) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)]!;
};
const summary = (t: { gpu: number[]; wallPerRep: number }) => ({
  gpuMedianMs: median(t.gpu),
  gpuMinMs: t.gpu.length ? Math.min(...t.gpu) : NaN,
  gpuMaxMs: t.gpu.length ? Math.max(...t.gpu) : NaN,
  wallPerRepMs: t.wallPerRep,
});

/** One single-solve frame as a sim would submit it: wall clock submit -> done, ms (median). */
async function wallFrames(reps: number, encode: (enc: GPUCommandEncoder) => void): Promise<number> {
  const w: number[] = [];
  for (let r = 0; r < reps + 2; r += 1) {
    const enc = device.createCommandEncoder();
    encode(enc);
    await device.queue.onSubmittedWorkDone();
    const t0 = performance.now();
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    if (r >= 2) w.push(performance.now() - t0);
  }
  return median(w);
}

class Divergence {
  private readonly fp: GPUBuffer[];
  readonly div: GPUBuffer;
  private readonly binds: { pipe: GPUComputePipeline; group: GPUBindGroup }[] = [];
  private readonly grid: [number, number, number];
  constructor(p: PoissonProblem, f: GPUBuffer[], w: GPUBuffer[], x: GPUBuffer, diag: GPUBuffer) {
    const n = p.b.length;
    this.fp = [0, 1, 2].map((a) => device.createBuffer({ size: n * 4, usage: STORAGE, label: `fp${a}` }));
    this.div = device.createBuffer({ size: n * 4, usage: STORAGE, label: "div" });
    const mod = device.createShaderModule({ code: divSrc });
    const proj = device.createComputePipeline({ layout: "auto", compute: { module: mod, entryPoint: "project" } });
    const dv = device.createComputePipeline({ layout: "auto", compute: { module: mod, entryPoint: "divergence" } });
    const uni = (axis: number) => {
      const u = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(u, 0, new Uint32Array([...p.dims, axis]));
      return u;
    };
    const ent = (m: Record<number, GPUBuffer>) => Object.entries(m).map(([k, b]) => ({ binding: Number(k), resource: { buffer: b } }));
    for (let a = 0; a < 3; a += 1) {
      this.binds.push({ pipe: proj, group: device.createBindGroup({ layout: proj.getBindGroupLayout(0), entries: ent({ 0: uni(a), 1: f[a]!, 2: w[a]!, 3: x, 4: this.fp[a]! }) }) });
    }
    this.binds.push({ pipe: dv, group: device.createBindGroup({ layout: dv.getBindGroupLayout(0), entries: ent({ 0: uni(0), 5: this.fp[0]!, 6: this.fp[1]!, 7: this.fp[2]!, 8: diag, 9: this.div }) }) });
    this.grid = [Math.ceil(p.dims[0] / 32), Math.ceil(p.dims[1] / 4), Math.ceil(p.dims[2] / 2)];
  }
  encode(pass: GPUComputePassEncoder) {
    for (const b of this.binds) {
      pass.setPipeline(b.pipe);
      pass.setBindGroup(0, b.group);
      pass.dispatchWorkgroups(...this.grid);
    }
  }
  destroy() {
    for (const b of this.fp) b.destroy();
    this.div.destroy();
  }
}

async function run(name: string, cfg: RunConfig) {
  errors.length = 0;
  const t0 = performance.now();
  const P = makeProblem(name);
  const genMs = performance.now() - t0;
  const n = P.b.length;
  const bufs = {
    types: upload(P.types, "types"),
    wx: upload(P.wx, "wx"), wy: upload(P.wy, "wy"), wz: upload(P.wz, "wz"),
    rhs: upload(P.b, "rhs"),
  };
  const F = [upload(P.fx, "fx"), upload(P.fy, "fy"), upload(P.fz, "fz")];
  const solver = new PoissonSolver(device, {
    dims: P.dims, recenter: P.recenter, historyCapacity: Math.max(cfg.traceIters, 64) + 1,
    fusedDown: cfg.fusedDown ?? false, fusedCoarse: cfg.fusedCoarse ?? false,
  }, bufs);
  const div = new Divergence(P, F, [bufs.wx, bufs.wy, bufs.wz], solver.x, solver.diag);
  const levels = solver.levelDims.length;
  const out: Record<string, unknown> = {
    case: name, dims: P.dims, cells: n, recenter: P.recenter, levels: solver.levelDims, genMs,
    variant: { fusedDown: solver.fusedDown, fusedCoarse: solver.fusedCoarse },
    dispatches: { ...poissonDispatchCounts(levels, solver.coarseSweeps, 0, P.recenter, false, solver.fusedCoarse, solver.fusedDown) },
  };
  let bMax = 0;
  let bSq = 0;
  let fluid = 0;
  for (let c = 0; c < n; c += 1) {
    if (P.types[c] !== 1) continue;
    fluid += 1;
    const v = Math.abs(P.b[c]!);
    bMax = Math.max(bMax, v);
    bSq += v * v;
  }
  out.fluid = fluid;
  out.bMax = bMax;
  out.bRms = Math.sqrt(bSq / Math.max(1, fluid));

  const once = async (encode: (pass: GPUComputePassEncoder) => void) => {
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    encode(pass);
    pass.end();
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
  };
  const residualStats = async () => {
    await once((p) => solver.encodeResidual(p));
    const s = new Float32Array(await read(solver.scalars, 64));
    return { rel: Math.sqrt(s[8]! / s[9]!), nact: s[10]! };
  };
  const divStats = async () => {
    await once((p) => div.encode(p));
    const d = new Float32Array(await read(div.div, n * 4));
    let mx = 0;
    let sq = 0;
    for (let c = 0; c < n; c += 1) {
      const v = Math.abs(d[c]!);
      if (v > mx) mx = v;
      sq += v * v;
    }
    return { maxAbs: mx, rms: Math.sqrt(sq / Math.max(1, fluid)), maxRel: mx / bMax };
  };

  await once((p) => solver.encodeBuild(p));
  out.buildDispatches = solver.lastDispatches;

  if (!cfg.timingOnly) {
    // f32 convergence trace: recursive and true residual every iteration
    await once((p) => solver.encodeSolve(p, cfg.traceIters, { trace: true }));
    const h = new Float32Array(await read(solver.history, (cfg.traceIters + 1) * 16));
    const r0 = h[0]!;
    out.trace = {
      iters: cfg.traceIters,
      relRecursive: Array.from({ length: cfg.traceIters + 1 }, (_, k) => Math.sqrt(h[4 * k]! / r0)),
      relTrue: Array.from({ length: cfg.traceIters + 1 }, (_, k) => Math.sqrt(h[4 * k + 2]! / r0)),
      alpha: Array.from({ length: cfg.traceIters + 1 }, (_, k) => h[4 * k + 3]!),
    };
    const sc = new Float32Array(await read(solver.scalars, 64));
    out.nact = sc[4];
    // solutions at fixed counts (no trace: the shipped dispatch sequence)
    const at: Record<string, unknown> = {};
    for (const K of cfg.keep) {
      await once((p) => solver.encodeSolve(p, K));
      const x = new Float32Array(await read(solver.x, n * 4));
      kept.set(`${name}.x${K}`, x);
      at[K] = { residual: await residualStats(), divergence: await divStats() };
    }
    out.atIters = at;
  }

  // ---- timing ----
  const R = cfg.reps;
  out.timing = {
    build: summary(await timePasses(R, (p) => solver.encodeBuild(p))),
    vcycle: summary(await timePasses(4 * R, (p) => solver.encodeVcycle(p))),
    vcycle10: summary(await timePasses(R, (p) => { for (let i = 0; i < 10; i += 1) solver.encodeVcycle(p); })),
    matvec: summary(await timePasses(R, (p) => { for (let i = 0; i < 10; i += 1) solver.encodeMatvec(p); })),
    solve: {} as Record<string, unknown>,
    sweep: {} as Record<string, unknown>,
  };
  const timing = out.timing as { solve: Record<string, unknown>; sweep: Record<string, unknown> };
  for (const K of cfg.timeIters) {
    let dispatches = 0;
    const s = summary(await timePasses(R, (p) => { solver.encodeSolve(p, K); dispatches = solver.lastDispatches; }));
    const sb = summary(await timePasses(R, (p) => { solver.encodeBuild(p); solver.encodeSolve(p, K); }));
    const wall = await wallFrames(R, (enc) => {
      const pass = enc.beginComputePass();
      solver.encodeBuild(pass);
      solver.encodeSolve(pass, K);
      pass.end();
    });
    timing.solve[K] = { solve: s, buildPlusSolve: sb, frameWallMs: wall, dispatches };
  }
  const SW = 100;
  const jt = summary(await timePasses(5, (p) => solver.encodeJacobi(p, SW)));
  const st = summary(await timePasses(5, (p) => solver.encodeRbgs(p, SW, 1)));
  timing.sweep = { jacobiMs: (jt.gpuMedianMs || jt.wallPerRepMs) / SW, rbgsMs: (st.gpuMedianMs || st.wallPerRepMs) / SW };

  // ---- baselines: shipped counts, and equal time to each timed UAAMG-PCG solve ----
  if (!cfg.timingOnly && !cfg.noBaselines) {
    const base: Record<string, unknown> = {};
    const jms = timing.sweep.jacobiMs as number;
    const rms = timing.sweep.rbgsMs as number;
    const runJ = async (sweeps: number) => {
      await once((p) => solver.encodeJacobi(p, sweeps));
      return { sweeps, residual: await residualStats(), divergence: await divStats() };
    };
    const runS = async (sweeps: number, omega: number) => {
      await once((p) => solver.encodeRbgs(p, sweeps, omega));
      return { sweeps, omega, residual: await residualStats(), divergence: await divStats() };
    };
    base.shipped = {
      jacobi: await (async () => { const o = []; for (const s of cfg.jacobiSweeps) o.push(await runJ(s)); return o; })(),
      sor: await (async () => { const o = []; for (const s of cfg.sorSweeps) o.push(await runS(s, cfg.sorOmega)); return o; })(),
      rbgs: await (async () => { const o = []; for (const s of cfg.sorSweeps) o.push(await runS(s, 1)); return o; })(),
    };
    const eq: Record<string, unknown> = {};
    for (const K of cfg.timeIters) {
      const T = ((timing.solve[K] as { solve: { gpuMedianMs: number; wallPerRepMs: number } }).solve);
      const ms = Number.isFinite(T.gpuMedianMs) ? T.gpuMedianMs : T.wallPerRepMs;
      const nj = Math.max(1, Math.round(ms / jms));
      const nr = Math.max(1, Math.round(ms / rms));
      eq[K] = { uaamgMs: ms, jacobi: await runJ(nj), rbgs: await runS(nr, 1), sor: await runS(nr, cfg.sorOmega) };
    }
    base.equalTime = eq;
    out.baselines = base;
  }
  out.errors = [...errors];
  div.destroy();
  solver.destroy();
  for (const b of [...Object.values(bufs), ...F]) b.destroy();
  return out;
}

function readX(key: string, offset: number, bytes: number): string {
  const a = kept.get(key);
  if (!a) throw new Error(`no kept array ${key}`);
  const u = new Uint8Array(a.buffer, a.byteOffset + offset, Math.min(bytes, a.byteLength - offset));
  const tb = (u as Uint8Array & { toBase64?: () => string }).toBase64;
  if (tb) return tb.call(u);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

(window as unknown as Record<string, unknown>).__poisson = {
  info: init,
  run,
  readX,
  size: (key: string) => kept.get(key)?.byteLength ?? -1,
  drop: () => kept.clear(),
};
(window as unknown as Record<string, unknown>).__poissonReady = true;
