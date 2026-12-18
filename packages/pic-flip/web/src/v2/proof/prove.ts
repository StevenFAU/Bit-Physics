// Prove (00-foundation.md § 5), M0: the release gate re-run on this GPU
// (twice: the observable match and run-twice identity, as CI checks it), and
// the live pressure solve measured on the water you are watching — labelled
// illustrative: CI does not gate it.

import { h, proofCard } from "@bp/studio";
import type { PressureMeasurement } from "../model/tank.js";
import type { GateResult, GateRunner } from "./gate.js";
import { OBS_REL, REPO_BLOB, captureStatesSha } from "./gate.js";

/** The spike's convergence target for the relative residual (poisson-solver-spike.md). */
export const RESIDUAL_TARGET = 1e-4;

export interface ProveDeps {
  adapter: string;
  gate: GateRunner;
  /** The pressure solve measured on the running water (null until the live view runs). */
  pressure: () => Promise<{ m: PressureMeasurement; k: number } | null>;
}

export interface ProvePane {
  runGate(): Promise<{ first: GateResult; identical: boolean } | null>;
  results: Record<string, unknown>;
}

const sci = (v: number, d = 2): string => v.toExponential(d).replace("e", "×10^").replace("^+", "^").replace(/\^(-?\d+)/, (_, e: string) => toSup(e));
function toSup(e: string): string {
  const map: Record<string, string> = { "-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹" };
  return [...e].map((c) => map[c] ?? c).join("");
}

export function buildProve(pane: HTMLElement, deps: ProveDeps): ProvePane {
  pane.textContent = "";
  const results: Record<string, unknown> = {};
  pane.append(
    h("h2", {}, "What is checked"),
    h("p", { class: "wt-note" }, "Each card re-runs a check on this GPU. The release gate is the one CI runs before this page is published; the other measures the water you are looking at."),
  );

  const gateCard = proofCard(
    {
      title: "The release gate",
      sentence:
        "The committed 12³ dam break replayed here twice through the shipped kernels: kinetic energy, momentum, centre of mass, top speed, fluid-cell count and column height at all seven checkpoints against the committed double-precision reference, and the two runs byte-identical.",
      label: "reference agreement passed",
      action: "Run on this GPU",
      links: [
        { label: "spec", href: `${REPO_BLOB}packages/pic-flip/web/verification-demo-spec.md` },
        { label: "gate", href: `${REPO_BLOB}tools/productization/web-deploy/verify.py` },
      ],
    },
    () => void runGate(),
  );
  pane.append(gateCard.el);

  async function runGate(): Promise<{ first: GateResult; identical: boolean } | null> {
    const set = (s: string): void => gateCard.set({ status: "running", adapter: deps.adapter, notes: [s] });
    try {
      const first = await deps.gate.capture((s) => set(`Run 1: ${s}`));
      const second = await deps.gate.capture((s) => set(`Run 2: ${s}`));
      const [a, b] = await Promise.all([captureStatesSha(first.bundle.steps), captureStatesSha(second.bundle.steps)]);
      const identical = a === b;
      const pass = identical && first.worstRatio <= 1;
      results.gate = { worstRatio: first.worstRatio, worstObs: first.worstObs, identical, sha: a };
      gateCard.set({
        status: pass ? "pass" : "fail",
        measured: `${(first.worstRatio * 100).toFixed(1)} % of budget`,
        budget: `rel ${sci(OBS_REL, 0)} per observable`,
        ratio: first.worstRatio,
        adapter: deps.adapter,
        notes: [`worst observable: ${first.worstObs}`, `run twice: ${identical ? "byte-identical" : "DIFFERENT"} (sha256 ${a.slice(0, 10)}…)`, `${first.seconds.toFixed(1)} s a run on this GPU`],
      });
      return { first, identical };
    } catch (e) {
      gateCard.set({ status: "fail", adapter: deps.adapter, notes: [`Could not run: ${(e as Error).message}`] });
      return null;
    }
  }

  const pressureCard = proofCard(
    {
      title: "The pressure solve",
      sentence:
        "This step's pressure system, taken from the water as it moves, solved by the live solver from the last step's pressure and from zero; the residual left, ‖b − Ax‖ / ‖b‖, is recomputed in double precision on the CPU. Illustrative: CI does not gate it.",
      label: "measured",
      action: "Measure",
      links: [
        { label: "report", href: `${REPO_BLOB}docs/planning/rebuild-v2/poisson-solver-spike.md` },
        { label: "solver", href: `${REPO_BLOB}web/gpu/src/poisson.ts` },
      ],
    },
    () => void runPressure(),
  );
  pane.append(pressureCard.el);

  async function runPressure(): Promise<void> {
    pressureCard.set({ status: "running", adapter: deps.adapter, notes: ["Solving…"] });
    try {
      const r = await deps.pressure();
      if (!r) {
        pressureCard.set({ status: "info", adapter: deps.adapter, notes: ["The live view is still loading."] });
        return;
      }
      const { m, k } = r;
      results.pressure = m;
      const warm = m.warm[k]!;
      const cold = m.cold[k]!;
      pressureCard.set({
        status: warm.rel <= RESIDUAL_TARGET ? "pass" : "info",
        measured: `${sci(warm.rel)} (${k} iterations, warm)`,
        budget: `${sci(RESIDUAL_TARGET, 0)} target`,
        ratio: warm.rel / RESIDUAL_TARGET,
        adapter: deps.adapter,
        notes: [
          `from zero: ${sci(cold.rel)}`,
          `the earlier sims' relaxation (40 sweeps, warm): ${sci(m.sorWarm.rel)}`,
          `${m.fluidCells.toLocaleString()} water cells at t = ${m.time.toFixed(2)} s (step ${m.step.toLocaleString()})`,
        ],
      });
    } catch (e) {
      pressureCard.set({ status: "fail", adapter: deps.adapter, notes: [`Could not run: ${(e as Error).message}`] });
    }
  }

  return { runGate, results };
}
