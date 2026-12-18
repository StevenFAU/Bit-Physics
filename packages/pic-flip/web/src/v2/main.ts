// Wave Tank — the v2 page (docs/planning/rebuild-v2/09-pic-flip.md), Wave C
// of the Field Studies rebuild. Served at /sims/pic-flip/v2/ while v1 stays
// live at /sims/pic-flip/.
//
// Capture contract with the headless gate (tools/productization/web-deploy):
//   * createStudio mounts the shell; its Prove drawer carries [data-bp-panel];
//   * the drawer footer carries the [data-bp="capture"] button, rendered (never
//     display:none, never disabled at boot) so the driver can click() it at
//     1280×720; it runs proof/gate.ts — v1's capture path ported verbatim on
//     its own createPicFlipGpu instance — and exposeCapture() publishes it;
//   * window.__bitPhysicsReady flips as soon as the gate path is usable (the
//     frozen kernels compiled, the capture button wired). The renderer, the
//     live tank and the scene compile and load afterwards, behind the loading
//     veil; deferred steps that write to the GPU queue wait for a running
//     capture. window.__tankLive flips when the live view runs.
// verify.py then applies the established gate, unchanged (_gate_pic_flip:
// run-twice identity + the robust-observable match against the committed f64
// references).

import "./v2.css";
import type { GpuContext, Tier } from "@bp/gpu";
import { GpuProfiler, WebGPUUnavailableError, acquireGpu, pickTier, readTierEnvironment } from "@bp/gpu";
import { HdrPipeline } from "@bp/render";
import { QualityGovernor, UrlState, percentile } from "@bp/runtime";
import { PerfOverlay, createStudio, h, showNoWebGPU } from "@bp/studio";
import { exposeCapture, isCapturing, markReady, resetCapture, runCaptureExclusive } from "@bp/verify";
import { App, TIME_SCALE } from "./app.js";
import { buildLearn } from "./learn.js";
import { compileTankKernels } from "./model/tank.js";
import type { PressureKind } from "./model/tank.js";
import { GateRunner, captureStatesSha, fetchIC } from "./proof/gate.js";
import { buildProve } from "./proof/prove.js";
import { TankView } from "./render/tank-view.js";
import type { SceneId } from "./scenes.js";
import { EYEBROW, GRIDS, SCENES, sceneById } from "./scenes.js";

const SIM_NAME = "Wave Tank";
const SCENE_IDS = SCENES.map((s) => s.id);

const url = new UrlState(
  {
    s: { kind: "enum", def: "dam", values: SCENE_IDS },
    seed: { kind: "int", def: 1, min: 0, max: 2 ** 31 - 1 },
    sp: { kind: "num", def: 1, min: 0.25, max: 8 },
    cam: { kind: "nums", def: [-99, -99, -1], n: 3, digits: 3 },
  },
  1,
);

function download(blob: Blob, name: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/** Sum of the profiler's passes whose names start with `prefix`, ms. */
function passMs(profiler: GpuProfiler, prefix: string): number {
  return profiler
    .timings()
    .filter((p) => p.name.startsWith(prefix))
    .reduce((s, p) => s + p.avg, 0);
}

async function boot(): Promise<void> {
  const query = new URLSearchParams(location.search);
  const studio = createStudio({
    simName: SIM_NAME,
    eyebrow: EYEBROW,
    canvasLabel: "A long glass flume of water. Drag to turn the view, scroll or pinch to zoom, double-click to reset it.",
  });
  if (query.get("chrome") === "off") studio.setChrome(false);
  studio.heading.set("Dam Break", "A wall of water lets go down the flume.", EYEBROW);
  studio.veil.step("Requesting the GPU");

  let gpu: GpuContext;
  try {
    gpu = await acquireGpu();
  } catch (e) {
    studio.veil.el.hidden = true;
    showNoWebGPU(SIM_NAME, e instanceof WebGPUUnavailableError ? e.message : `The WebGPU adapter request failed: ${(e as Error).message}`);
    return;
  }
  const { device } = gpu;
  const fail = (msg: string): void => {
    studio.veil.el.hidden = false;
    studio.veil.el.classList.remove("is-done");
    studio.veil.fail(`${SIM_NAME} stopped: ${msg}\nReload the page to start a fresh GPU session.`);
  };
  // GPU validation errors are otherwise only console warnings: surface them
  // as errors (the headless gate fails on console errors), a few at most.
  let gpuErrors = 0;
  device.addEventListener("uncapturederror", (e) => {
    if (gpuErrors++ < 5) console.error(`WebGPU error: ${(e as GPUUncapturedErrorEvent).error.message}`);
  });
  device.lost.then((info) => {
    if (info.reason !== "destroyed") fail(`the GPU device was lost (${info.message})`);
  });

  // ------------------------------------------- the gate path, first --
  studio.veil.step("Compiling the gate");
  const gate = await GateRunner.create(device);
  void fetchIC().catch(() => undefined);

  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const held: { governor: QualityGovernor | null } = { governor: null };

  // The developer capture control — the headless gate's entry point.
  const captureStatus = h("p", {}, "Re-emits the canonical capture for the release gate (window.__bitPhysicsCapture).");
  const captureBtn = h("button", { type: "button", class: "bp-btn", "data-bp": "capture" }, "Export proof capture");
  const captureLink = h("a", { href: "#", hidden: true }, "Download the capture JSON");
  captureBtn.addEventListener("click", () => {
    if (isCapturing()) return;
    void runCaptureExclusive(async () => {
      resetCapture();
      captureBtn.disabled = true;
      captureLink.hidden = true;
      if (held.governor) held.governor.suspended = true;
      try {
        const r = await gate.capture((s) => {
          captureStatus.textContent = s;
        });
        exposeCapture(r.bundle, { download: false });
        const sha = await captureStatesSha(r.bundle.steps);
        (globalThis as { __tankCaptureSha?: string }).__tankCaptureSha = sha;
        captureStatus.textContent = `Capture ready: window.__bitPhysicsCapture (states sha256 ${sha.slice(0, 10)}…, ${(r.worstRatio * 100).toFixed(1)} % of budget).`;
        captureLink.hidden = false;
        captureLink.onclick = (e) => {
          e.preventDefault();
          download(new Blob([JSON.stringify(r.bundle)], { type: "application/json" }), "pic-flip-capture.json");
        };
      } catch (e) {
        captureStatus.textContent = `Capture failed: ${(e as Error).message}`;
      } finally {
        captureBtn.disabled = false;
        if (held.governor) held.governor.suspended = false;
      }
    });
  });
  studio.drawer.footer.append(captureStatus, h("div", { class: "wt-capture-row" }, captureBtn, captureLink));

  // Prove works from the gate alone; the live check waits for the water.
  let app: App | null = null;
  const prove = buildProve(studio.drawer.prove, {
    adapter: gpu.adapterId,
    gate,
    pressure: async () => {
      const a = app;
      if (!a) return null;
      a.busy = true;
      try {
        await device.queue.onSubmittedWorkDone();
        const k = a.tank.iterations;
        return { m: await a.tank.measurePressure([k]), k };
      } finally {
        a.busy = false;
      }
    },
  });
  studio.drawer.learn.append(h("p", { class: "wt-note" }, "The page is still loading its live view."));
  markReady();

  // ---------------------------------------------- everything else --
  const tier: Tier = pickTier(gpu, readTierEnvironment(), query.get("tier"));
  studio.veil.step("Compiling the renderer");
  while (isCapturing()) await wait(50);
  const hdr = new HdrPipeline(gpu, studio.canvas, {
    toneMap: "agx",
    exposure: { percentile: 0.9, key: 0.5, min: 0.02, max: 3, tau: 0.8 },
  });
  const profiler = new GpuProfiler(device, gpu.timestamps);
  const governor = new QualityGovernor({ budgetMs: tier === "T1" ? 36 : 20, effectLevels: 1 });
  held.governor = governor;
  studio.veil.step("Compiling the water");
  const liquidScale = query.has("scale") ? Math.min(1, Math.max(0.25, Number(query.get("scale")))) : tier === "T1" ? 0.5 : 0.6;
  const [kernels, view] = await Promise.all([compileTankKernels(device), TankView.create(device, liquidScale)]);
  while (isCapturing()) await wait(50);
  const a = new App(gpu, studio, hdr, view, kernels, gate, tier);
  app = a;
  a.profiler = profiler;
  a.governor = governor;
  // measurement switches: ?solver=sor (v1's live RBGS + SOR), ?k= iterations, ?warm=0
  const solver = query.get("solver");
  if (solver === "sor" || solver === "uaamg") a.tank.solver = solver as PressureKind;
  if (query.has("k")) a.tank.iterations = Math.min(64, Math.max(1, Number(query.get("k")) | 0));
  if (query.get("warm") === "0") a.tank.warmStart = false;
  if (query.has("inflight")) a.maxInFlight = Math.min(3, Math.max(1, Number(query.get("inflight")) | 0));
  if (query.has("ts")) a.clock.ticksPerSecond = Math.max(0.01, Number(query.get("ts"))) / a.tank.params.dt;

  // ---------------------------------------------------------------- URL --
  const parsed = url.parse(location.search).values;
  const current = (): Partial<typeof parsed> => ({
    s: a.scene.id,
    seed: a.seed,
    sp: a.clock.speed,
    cam: [a.camera.yaw, a.camera.pitch, a.camera.distance].map((x) => Number(x.toFixed(3))),
  });
  a.writeUrl = () => url.write(current());

  // -------------------------------------------------------------- Tune --
  studio.tune.setNote("Tools to change the water arrive with the next milestone.");

  // ------------------------------------------------------------- Learn --
  const learn = buildLearn(studio.drawer.learn);

  // ------------------------------------------------- shell wiring --
  studio.heading.setScenes(
    SCENES.map((s) => ({ id: s.id, title: s.title })),
    "dam",
  );
  studio.heading.onPick = (id) => {
    void a.loadScene(id as SceneId).then(() => a.writeUrl());
  };
  studio.rail.onSelect = (id) => a.selectTool(id);
  studio.transport.handlers = {
    play: () => a.togglePlay(),
    step: () => {
      if (!a.clock.paused) a.togglePlay();
      a.clock.stepOnce();
    },
    restart: () => void a.restart(),
    speed: (v) => a.setSpeed(v),
    save: () => {},
    restore: () => {},
    compare: () => {},
    undo: () => {},
  };
  studio.transport.setHistory({ canRestore: false, canCompare: false, comparing: false, canUndo: false });
  studio.transport.onStatus = () => studio.drawer.open("learn");
  studio.drawer.onChange = ((orig) => (open: boolean, tab: "learn" | "prove") => {
    orig?.(open, tab);
    a.learnOpen = open && tab === "learn";
  })(studio.drawer.onChange);
  studio.share.handlers = {
    copyLink: () => {
      const link = url.link(current());
      void navigator.clipboard?.writeText(link).then(
        () => studio.toast.show("Link copied — it reproduces this scene's starting state"),
        () => studio.toast.show(link, 8000),
      );
    },
    snapshot: () => a.requestSnapshot(),
    clip: () => studio.toast.show("Clips arrive with the next milestone"),
  };
  a.onSnapshot = (b) => download(b, `wave-tank-${a.scene.id}.png`);

  studio.key("Space", "Play / pause", () => a.togglePlay());
  studio.key(".", "Step once", () => studio.transport.handlers?.step());
  studio.key("R", "Restart the scene", () => void a.restart());

  const slowMotion = (): number => 1 / Math.max(TIME_SCALE[a.tier] * a.clock.speed, 1e-6);
  a.hooks = {
    onSceneChange: (scene) => learn.setScene(scene, a.tank.n, GRIDS[a.tier], slowMotion()),
  };

  let lastPerf = 0;
  const rafTimes: number[] = [];
  let lastFrame = performance.now();
  let lastCam = -1;
  let lastUrl = 0;
  const overlay = query.get("debug") === "perf" ? new PerfOverlay() : null;
  if (overlay) studio.root.append(overlay.el);
  a.hooks.onFrame = (now) => {
    overlay?.push({ frameMs: now - lastFrame, gpuMs: profiler.frameMs, passes: profiler.timings() });
    rafTimes.push(now - lastFrame);
    if (rafTimes.length > 600) rafTimes.shift();
    lastFrame = now;
    if (a.camera.version !== lastCam && !a.camera.flying && now - lastUrl > 600) {
      lastCam = a.camera.version;
      lastUrl = now;
      a.writeUrl();
    }
    if (!a.learnOpen || now - lastPerf < 1000) return;
    lastPerf = now;
    const st = governor.status();
    const t = a.tank;
    learn.setPerf(
      [
        ["Adapter", gpu.adapterId],
        ["Tier", `${a.tier}${gpu.info.software ? " (software)" : ""}`],
        ["Grid · particles", `${t.dims.join(" × ")} · ${t.n.toLocaleString()}`],
        ["Solver steps / second", `${Math.round(a.rate)} (${(a.rate / Math.max(a.fps, 1)).toFixed(1)} a frame)`],
        ["Model time / wall time", `${a.measuredTimeScale.toFixed(3)} (1× = ${TIME_SCALE[a.tier]})`],
        ["Frame (p50 / p90)", `${percentile(rafTimes, 0.5).toFixed(1)} / ${percentile(rafTimes, 0.9).toFixed(1)} ms`],
        ["GPU per frame", `${profiler.frameAvg.toFixed(2)} ms (solver ${passMs(profiler, "solver").toFixed(2)}, surface ${passMs(profiler, "liquid").toFixed(2)})`],
        ["Render scale", `${Math.round(st.renderScale * 100)}% · surface ${Math.round(view.liquid.scale * 100)}%`],
      ],
      profiler.timings(),
      profiler.source,
    );
    learn.setStats([
      ["Model time", `${t.time.toFixed(3)} s (${t.steps.toLocaleString()} steps of ${(t.params.dt * 1000).toFixed(3)} ms)`],
      ["Cell size", `${(t.params.dx * 1000).toFixed(1)} mm`],
      ["Pressure", t.solver === "uaamg" ? `multigrid-preconditioned CG, ${t.iterations} iterations${t.warmStart ? ", warm-started" : ""}` : "red-black Gauss–Seidel + SOR, 40 sweeps (v1)"],
      ["Speed cap", `${t.params.vmax.toFixed(2)} m/s`],
    ]);
  };

  // ------------------------------------------------------------- start --
  studio.veil.step("Filling the flume");
  const scene = sceneById(parsed.s);
  while (isCapturing()) await wait(50);
  await a.loadScene(scene.id, { seed: parsed.seed });
  if (parsed.cam[2]! > 0) a.camera.set({ yaw: parsed.cam[0]!, pitch: parsed.cam[1]!, distance: parsed.cam[2]!, target: [0, 0.22, 0] });
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  a.setSpeed(reduced && parsed.sp === 1 ? 0.5 : parsed.sp);
  studio.veil.done();
  a.start();
  (globalThis as { __tankLive?: boolean }).__tankLive = true;

  // test / inspection hooks (layout checks, measurements): read-only summaries
  (globalThis as { __bpDebug?: () => unknown }).__bpDebug = () => ({
    // an orbit view: no bounded 2D domain for the shell check's letterbox test
    space: "3d",
    scene: a.scene.id,
    tier: a.tier,
    seed: a.seed,
    grid: a.tank.dims,
    particles: a.tank.n,
    steps: a.tank.steps,
    time: a.tank.time,
    dt: a.tank.params.dt,
    solver: a.tank.solver,
    iterations: a.tank.iterations,
    warmStart: a.tank.warmStart,
    timeScale: TIME_SCALE[a.tier],
    measuredTimeScale: a.measuredTimeScale,
    camera: { yaw: a.camera.yaw, pitch: a.camera.pitch, distance: a.camera.distance, version: a.camera.version },
    renderScale: governor.renderScale,
    liquidScale: view.liquid.scale,
    adapter: gpu.adapterId,
    fps: a.fps,
  });
  (globalThis as { __tank?: App }).__tank = a;
  (globalThis as { __tankProve?: typeof prove }).__tankProve = prove;

  if (query.get("bench") === "1") void bench(a, profiler, rafTimes);
}

async function bench(app: App, profiler: GpuProfiler, rafTimes: number[]): Promise<void> {
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  await wait(2500);
  rafTimes.length = 0;
  const gpuMs: number[] = [];
  const prev = profiler.onFrame;
  profiler.onFrame = (ms) => {
    gpuMs.push(ms);
    prev?.(ms);
  };
  const t0 = performance.now();
  const steps0 = app.stepsTotal;
  await wait(10000);
  profiler.onFrame = prev;
  const seconds = (performance.now() - t0) / 1000;
  const stepsPerSecond = (app.stepsTotal - steps0) / seconds;
  const fps = rafTimes.length / seconds;
  const stepsPerFrame = stepsPerSecond / Math.max(fps, 1e-9);
  const t = app.tank;
  const result = {
    adapter: app.gpu.adapterId,
    tier: app.tier,
    grid: t.dims,
    particles: t.n,
    solver: t.solver,
    iterations: t.iterations,
    warmStart: t.warmStart,
    scene: app.scene.id,
    maxInFlight: app.maxInFlight,
    viewport: [app.camera.viewW, app.camera.viewH],
    surfaceScale: app.view.liquid.scale,
    timing: profiler.source,
    frames: rafTimes.length,
    fps,
    frameP50: percentile(rafTimes, 0.5),
    frameP90: percentile(rafTimes, 0.9),
    gpuP50: percentile(gpuMs, 0.5),
    gpuP90: percentile(gpuMs, 0.9),
    solverMs: passMs(profiler, "solver"),
    p2gMs: passMs(profiler, "solver-p2g"),
    pressureMs: passMs(profiler, "solver-pressure"),
    g2pMs: passMs(profiler, "solver-g2p"),
    pushMs: passMs(profiler, "solver-push"),
    surfaceMs: passMs(profiler, "liquid"),
    stepsPerSecond,
    stepsPerFrame,
    modelSecondsPerSecond: stepsPerSecond * t.params.dt,
    modelTime: t.time,
    passes: profiler.timings().map((p) => ({ name: p.name, avgMs: p.avg })),
    renderScale: app.governor?.renderScale ?? 1,
    governor: app.governor?.status().message ?? "",
  };
  (globalThis as { __bpBench?: unknown }).__bpBench = result;
  console.info(`BP_BENCH ${JSON.stringify(result)}`);
}

void boot();
