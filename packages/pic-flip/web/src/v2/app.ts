// Wave Tank — the live app, M0: the clock, the tank (model/tank.ts), the
// renderer (render/tank-view.ts), the orbit camera and the frame loop. The
// visitor's tools (the paddle, Probe, Obstacle, Dye), history and the
// director land with M1 (09-pic-flip.md, milestones).
//
// The recipe is v1's live one with the grid sized for the flume: unit face
// weights, 8 particles a cell, APIC, drift and push-apart on, and v1's ratio
// of cell size to time step (dx/dt = 4.5 m/s at v1's 40³ box and dt 1/180 s,
// so the speed ceiling vmax = 0.4 dx/dt = 1.8 m/s is v1's too).
//
// Frame loop (web/README.md): up to `maxInFlight` frames on the GPU at once;
// a callback that finds them all in flight makes an empty queue.submit([])
// and returns, and the time step and fps are taken after that gate. The live
// loop stays off the GPU while the gate runs (GateRunner.busy), a capture is
// in flight, or a measurement holds it (`busy`).

import type { GpuContext, GpuProfiler, Tier } from "@bp/gpu";
import type { HdrPipeline } from "@bp/render";
import { OrbitCamera } from "@bp/render";
import type { QualityGovernor } from "@bp/runtime";
import { SimClock } from "@bp/runtime";
import type { Studio, ToolSpec } from "@bp/studio";
import { CanvasInput, h, toggle } from "@bp/studio";
import { isCapturing } from "@bp/verify";
import type { Dims, TankKernels, TankParams } from "./model/tank.js";
import { Tank } from "./model/tank.js";
import type { GateRunner } from "./proof/gate.js";
import type { TankView } from "./render/tank-view.js";
import type { SceneDef, SceneId } from "./scenes.js";
import { GRIDS, N_WALL, SCENES, cellSize, sceneById, sceneParticles, seedTank } from "./scenes.js";

/** v1's live ratio dx/dt (40³ box, dt 1/180 s), m/s. */
export const DX_OVER_DT = 4.5;
/** v1's live speed ceiling, in cells a step. */
export const VMAX_CELLS = 0.4;
/** Model seconds per wall second at 1× (slow motion: see 09-pic-flip.md, status). */
export const TIME_SCALE: Record<Tier, number> = { T3: 0.4, T2: 0.4, T1: 0.4 };
/**
 * UAAMG-PCG iterations per step, measured on the running dam break (09-pic-flip.md, status):
 * warm-started K = 12 reaches the f32 floor (≤ 2.1e-5 relative residual) at T2 and T1 for the
 * whole run, but leaves up to 2.1e-4 in T3's first 0.3 s; K = 15 holds ≤ 4.8e-5 there for
 * 0.45 ms more a step.
 */
export const ITERATIONS: Record<Tier, number> = { T3: 15, T2: 12, T1: 12 };
/** Impostor radius per particle spacing (dx/2). */
export const RADIUS_PER_SPACING = 0.9;
const WARM_UP_MS = 2500;

export function tankParams(dims: Dims): TankParams {
  const dx = cellSize(dims);
  const dt = dx / DX_OVER_DT;
  return {
    dims,
    nWall: N_WALL,
    dx,
    dt,
    rho: 1,
    gravity: [0, 0, -9.81],
    mode: "apic",
    nExtrap: 3,
    cfl: 0.5,
    driftOn: true,
    driftK: 0.05,
    pushOn: true,
    pushIters: 2,
    pushRadiusFactor: 0.25,
    flipRatio: 1,
    vmax: (VMAX_CELLS * dx) / dt,
  };
}

/** The flume's interior extents (m): where particles may be. */
export function interior(dims: Dims): { lo: number; hi: [number, number, number] } {
  const dx = cellSize(dims);
  return { lo: N_WALL * dx, hi: dims.map((n) => (n - 1 - N_WALL) * dx) as [number, number, number] };
}

export interface AppHooks {
  onSceneChange?: (scene: SceneDef) => void;
  onFrame?: (now: number) => void;
}

export class App {
  readonly clock: SimClock;
  readonly camera = new OrbitCamera();
  readonly tank: Tank;
  readonly radius: number;
  scene: SceneDef = sceneById("dam");
  seed = 1;
  hooks: AppHooks = {};
  profiler: GpuProfiler | null = null;
  governor: QualityGovernor | null = null;
  writeUrl: () => void = () => {};
  maxInFlight = 3;
  fps = 0;
  stepsTotal = 0;
  learnOpen = false;
  /** Held off the GPU (a scene load, a measurement, a Prove run). */
  busy = false;

  private inFlight = 0;
  private last = performance.now();
  private frames = 0;
  private fpsT0 = performance.now();
  private sceneT0 = performance.now();
  private rateT0 = performance.now();
  private rateSteps = 0;
  private stepsPerSecond = 0;
  private snapshotWanted = false;
  private disposed = false;
  onSnapshot: ((b: Blob) => void) | null = null;

  constructor(
    readonly gpu: GpuContext,
    readonly studio: Studio,
    readonly hdr: HdrPipeline,
    readonly view: TankView,
    kernels: TankKernels,
    readonly gate: GateRunner,
    readonly tier: Tier,
  ) {
    const dims = GRIDS[tier];
    const params = tankParams(dims);
    const maxN = Math.max(...SCENES.map((s) => sceneParticles(s, dims)));
    this.tank = new Tank(gpu.device, kernels, params, maxN);
    this.tank.iterations = ITERATIONS[tier];
    this.radius = RADIUS_PER_SPACING * 0.5 * params.dx;
    this.clock = new SimClock(TIME_SCALE[tier] / params.dt, 4);
    const { lo, hi } = interior(dims);
    view.setFlume(0.5 * (lo + hi[0]), 0.5 * (lo + hi[1]), lo);
    this.camera.reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.camera.minDistance = 0.6;
    this.camera.maxDistance = 12;
    this.camera.near = 0.02;
    this.camera.far = 80;
    this.camera.ground = 0.03;
    new CanvasInput(
      studio.canvas,
      this.camera,
      { paints: () => false, down: () => {}, move: () => {}, up: () => {}, hover: () => {}, tap: () => {} },
      () => true,
    );
    studio.rail.setTools(this.tools(), "camera");
  }

  private tools(): ToolSpec[] {
    return [
      {
        id: "camera",
        label: "Camera",
        icon: "orbit",
        hint: "Drag to orbit, scroll or pinch to zoom, double-click to reset.",
        options: () => {
          const reset = h("button", { type: "button", class: "bp-btn bp-btn-quiet" }, "Reset view");
          reset.addEventListener("click", () => this.camera.fit(1, true));
          const water = toggle("Show the water", this.view.showWater, (on) => {
            this.view.showWater = on;
          });
          return h("div", { class: "wt-options" }, water.el, reset);
        },
      },
    ];
  }

  selectTool(id: string): void {
    this.studio.rail.select(id, false);
  }

  // -------------------------------------------------------------- scene --

  async loadScene(id: SceneId, o: { seed?: number } = {}): Promise<void> {
    this.busy = true;
    try {
      await this.gpu.device.queue.onSubmittedWorkDone();
      const scene = sceneById(id);
      this.scene = scene;
      if (o.seed !== undefined) this.seed = o.seed;
      this.clock.reset();
      const { positions, n } = seedTank(scene, this.tank.dims, this.seed);
      await this.tank.load(positions, n);
      const cw = this.studio.canvas.clientWidth || 1;
      const ch = this.studio.canvas.clientHeight || 1;
      this.camera.setViewport(cw, ch);
      const length = this.tank.dims[0] * this.tank.params.dx;
      this.camera.setHome({ ...scene.camera, distance: scene.camera.distance * length * this.fitFactor(cw, ch), target: [0, 0.22, 0] });
      this.sceneT0 = performance.now();
      this.studio.heading.set(scene.title, scene.prompt, scene.eyebrow);
      this.studio.heading.setCurrent(scene.id);
      this.hdr.resetExposure();
      this.hooks.onSceneChange?.(scene);
    } finally {
      this.busy = false;
    }
  }

  async restart(): Promise<void> {
    await this.loadScene(this.scene.id, { seed: this.seed });
  }

  /** A portrait viewport backs the camera off so the flume keeps its length in view. */
  private fitFactor(w: number, h: number): number {
    return Math.max(1, 1.6 / Math.max(w / Math.max(h, 1), 1e-3));
  }

  /** Advance n steps off the frame loop (measurements, tests). */
  async advance(n: number): Promise<void> {
    this.busy = true;
    try {
      const device = this.gpu.device;
      let left = n;
      while (left > 0) {
        const k = Math.min(left, 8);
        const enc = device.createCommandEncoder({ label: "tank-advance" });
        this.tank.encodeSteps(enc, k);
        device.queue.submit([enc.finish()]);
        this.stepsTotal += k;
        this.clock.advance(k);
        left -= k;
        await device.queue.onSubmittedWorkDone();
      }
    } finally {
      this.busy = false;
    }
  }

  // ------------------------------------------------------------ transport --

  togglePlay(): void {
    this.clock.paused = !this.clock.paused;
    this.studio.transport.setPlaying(!this.clock.paused);
  }

  setSpeed(v: number): void {
    this.clock.speed = v;
    this.studio.transport.setSpeed(v);
    this.writeUrl();
  }

  requestSnapshot(): void {
    this.snapshotWanted = true;
  }

  // -------------------------------------------------------------- frame --

  start(): void {
    const frame = (now: number): void => {
      if (this.disposed) return;
      requestAnimationFrame(frame);
      this.tick(now);
    };
    requestAnimationFrame(frame);
  }

  private tick(now: number): void {
    if (isCapturing() || this.gate.busy > 0 || this.busy) return;
    const device = this.gpu.device;
    if (this.inFlight >= this.maxInFlight) {
      device.queue.submit([]);
      return;
    }
    const dt = Math.min((now - this.last) / 1000, 0.1);
    this.last = now;
    this.frames += 1;
    if (now - this.fpsT0 > 1000) {
      this.fps = (this.frames * 1000) / (now - this.fpsT0);
      this.frames = 0;
      this.fpsT0 = now;
      const st = this.governor?.status();
      this.studio.transport.setStatus(`${Math.round(this.fps)} fps`, !!st?.degraded, st?.message ?? "");
    }
    if (this.governor && now - this.sceneT0 > WARM_UP_MS) this.governor.sample(dt * 1000, now);

    const rect = this.studio.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = this.governor?.renderScale ?? 1;
    this.hdr.resize(rect.width, rect.height, dpr, scale);
    if (rect.width > 1 && rect.height > 1 && (rect.width !== this.camera.viewW || rect.height !== this.camera.viewH)) {
      const before = this.camera.viewW > 1 ? this.fitFactor(this.camera.viewW, this.camera.viewH) : 1;
      this.camera.rescale(this.fitFactor(rect.width, rect.height) / before);
    }
    this.camera.setViewport(rect.width, rect.height);
    this.camera.update(dt, now);

    const n = this.clock.due(dt);
    const profiler = this.profiler;
    profiler?.begin(n);
    const enc = device.createCommandEncoder({ label: "tank-frame" });
    if (n > 0) this.tank.encodeSteps(enc, n, profiler ? (name) => profiler.pass(name) : undefined);
    this.clock.advance(n);
    this.stepsTotal += n;
    const t = this.tank;
    this.view.encode(enc, this.hdr, { camera: this.camera, particles: t.buf.pos!, count: t.n, radius: this.radius, particleVolume: (0.5 * t.params.dx) ** 3 }, profiler);
    this.hdr.encode(enc, dt, profiler ?? undefined);
    profiler?.end(enc);
    device.queue.submit([enc.finish()]);
    profiler?.submitted();
    if (this.snapshotWanted) {
      this.snapshotWanted = false;
      this.studio.canvas.toBlob((b) => b && this.onSnapshot?.(b), "image/png");
    }
    this.inFlight += 1;
    void device.queue.onSubmittedWorkDone().then(() => {
      this.inFlight -= 1;
    });

    if (now - this.rateT0 > 1000) {
      this.stepsPerSecond = ((this.stepsTotal - this.rateSteps) * 1000) / (now - this.rateT0);
      this.rateT0 = now;
      this.rateSteps = this.stepsTotal;
    }
    this.studio.transport.setClock(this.clock.paused ? `t ${t.time.toFixed(2)} s` : `t ${t.time.toFixed(2)} s · ${Math.round(this.stepsPerSecond)} steps/s`);
    this.hooks.onFrame?.(now);
  }

  /** Model seconds per wall second, measured over the last second. */
  get measuredTimeScale(): number {
    return this.stepsPerSecond * this.tank.params.dt;
  }

  get rate(): number {
    return this.stepsPerSecond;
  }

  dispose(): void {
    this.disposed = true;
  }
}
