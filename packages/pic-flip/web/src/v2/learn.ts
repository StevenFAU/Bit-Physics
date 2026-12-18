// Learn (00-foundation.md § 6), M0: what you are seeing, how it works, the
// live numbers and performance, and the model's limits — with the two-tier
// honesty line: the gate binds the verified APIC core (the 12³ canonical);
// the flume you watch runs the same kernels with a different pressure solver.

import type { PassTiming } from "@bp/gpu";
import { h, readout } from "@bp/studio";
import { REPO_BLOB } from "./proof/gate.js";
import type { SceneDef } from "./scenes.js";

const JIANG15 = "https://doi.org/10.1145/2766996";
const ZHU05 = "https://doi.org/10.1145/1073204.1073298";

export interface LearnPane {
  setScene(scene: SceneDef, particles: number, grid: readonly number[], slowMotion: number): void;
  setStats(rows: [string, string][]): void;
  setPerf(rows: [string, string][], passes: PassTiming[], source: string): void;
}

export function buildLearn(pane: HTMLElement): LearnPane {
  pane.textContent = "";
  const link = (href: string, label: string): HTMLAnchorElement => h("a", { href, target: "_blank", rel: "noopener" }, label);
  const src = (label: string, path: string): HTMLAnchorElement => link(`${REPO_BLOB}${path}`, label);

  const seeing = h("p", { class: "wt-lede" }, "");
  const onScreen = h("p", { class: "wt-note", role: "status" }, "");
  pane.append(h("h2", {}, "What you are seeing"), seeing, onScreen);

  pane.append(
    h("h2", {}, "How it works"),
    h("p", {}, "The water is a cloud of particles that carry its velocity, and a grid that makes sure the water never compresses."),
    h(
      "p",
      {},
      "Every step the particles hand their momentum to the grid, the grid takes the step — gravity, then a pressure that removes every bit of compression — and the particles take the new velocity back. " +
        "The particles carry a little matrix as well as a velocity (the affine particle-in-cell method, ",
      link(JIANG15, "Jiang et al. 2015"),
      "), so the swirl inside each cell survives the round trip instead of being smeared out, as in the classic particle-in-cell scheme (",
      link(ZHU05, "Zhu & Bridson 2005"),
      ").",
    ),
    h(
      "details",
      { class: "wt-detail" },
      h("summary", {}, "The pressure solve"),
      h(
        "p",
        {},
        "The pressure is one large linear system per step: one unknown for every grid cell that holds water, up to several hundred thousand of them. " +
          "Wave Tank solves it with conjugate gradients preconditioned by an algebraic multigrid V-cycle built from the water's own shape every step, for a fixed twelve to fifteen iterations, starting from the last step's pressure. " +
          "Measured on the running water, that leaves a relative residual of 10⁻⁴ or less — the earlier sims' relaxation solver left 2 to 12 % of it in place on a grid this size.",
      ),
      h("p", {}, src("The kernels", "packages/pic-flip/src/picflip_core.wgsl"), " · ", src("the pressure solver", "web/gpu/src/poisson.ts"), " · ", src("its report", "docs/planning/rebuild-v2/poisson-solver-spike.md")),
    ),
  );

  pane.append(
    h("h2", {}, "What the proof covers"),
    h(
      "p",
      {},
      "The release gate replays the committed 12³ dam break on your GPU — the same particle and grid kernels — and checks it against the committed double-precision reference (Prove). " +
        "The flume uses those kernels unchanged, but solves its pressure with the multigrid solver instead of the gate's fixed relaxation: its evidence is the residual measured on this water, in Prove, not the gate.",
    ),
  );

  const stats = readout("The simulation");
  const perf = readout("Performance");
  const passes = readout("GPU passes");
  const perfNote = h("p", { class: "wt-note" }, "");
  pane.append(h("h2", {}, "Numbers"), stats.el, h("h2", {}, "Performance"), perf.el, passes.el, perfNote);

  pane.append(
    h("h2", {}, "Model limits"),
    h(
      "ul",
      { class: "wt-limits" },
      h("li", {}, h("strong", {}, "Faithful: "), "the gated APIC transfers, grid update, free-surface labels and extrapolation — the shipped kernels, byte for byte."),
      h(
        "li",
        {},
        h("strong", {}, "Simplified: "),
        "pressure lives on the grid's nodes, not its faces, and the free surface is a cell either full or empty, so small waves are damped faster than in real water; the speed is capped at 1.8 m/s; no surface tension.",
      ),
      h("li", {}, h("strong", {}, "Slow motion: "), "the flume runs slower than real time — each step covers a few milliseconds of model time."),
    ),
  );

  return {
    setScene(scene, particles, grid, slowMotion) {
      seeing.textContent =
        scene.id === "still"
          ? "Still water in a flume. Nothing should move: the pressure grows with depth and holds the water up everywhere at once."
          : "A column of water held at the far end of a flume lets go and runs down it over a shallow pool. The surge, the bore and the slosh are computed live on your GPU.";
      onScreen.textContent = `${particles.toLocaleString()} particles on a ${grid.join(" × ")} grid · about ${slowMotion.toFixed(1)}× slower than real time`;
    },
    setStats(rows) {
      stats.set(rows);
    },
    setPerf(rows, ps, source) {
      perf.set(rows);
      passes.set(ps.map((p) => [p.name, `${p.avg.toFixed(2)} ms`]));
      perfNote.textContent = source === "timestamp" ? "GPU times from timestamp queries." : "This GPU has no timestamp queries: the frame figure is submit-to-done latency.";
    },
  };
}
