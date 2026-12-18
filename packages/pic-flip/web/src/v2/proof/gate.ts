// The release gate's capture, ported verbatim from the v1 page
// (packages/pic-flip/web/src/main.ts, captureCanonicalInner). Gate kernels are
// frozen (00-foundation.md § 5): the same GPU orchestration (src/solver.ts
// createPicFlipGpu — the same picflip_core.wgsl, the same layout-"auto"
// pipelines and bind groups, the 64³ buffers), the same gate harness
// (src/gate.ts: the closed-form artifacts, the still-pool and hydrostatic
// probes, the 60-step 12³ APIC dam-break replay with fixed-cap Jacobi 600 from
// the committed f32 IC) and v1's manifest. verify.py's _gate_pic_flip applies
// the established new_canonical gate unchanged: run-twice identity plus the
// robust-observable match against the committed f64 references.
//
// The gate runs on its own createPicFlipGpu instance — its own uniforms and
// buffers: nothing the live tank draws or the visitor changes reaches it. The
// live tank (model/tank.ts) re-uses the same WGSL with its own buffers and
// solves its pressure with the shared UAAMG-PCG solver instead; that path is
// never gated. `busy` holds the live loop off the GPU while a run is in
// flight, as v1's withExclusive did.

import V from "../../generated/verification.json";
import { createPicFlipGpu, FP_SCALE } from "../../solver.js";
import type { PicFlipGpu } from "../../solver.js";
import { GATE, checkpointErrors, computeGateArtifacts, fetchIC, fetchRefs, runCanonicalReplay, runStillProbe } from "../../gate.js";
import type { CaptureBundle, CaptureManifestLike, CaptureStepDescriptor } from "@bp/verify";
import { field } from "@bp/verify";

export { GATE, fetchIC, fetchRefs };

/** The repository's blob base (links in Learn and Prove). */
export const REPO_BLOB = "https://github.com/StevenFAU/Bit-Physics/blob/main/";

// ---- constants hard-checked against the data spine (v1's check) -------------
if (
  V.gate_assets.params_as_run.n_jacobi !== 600 ||
  V.gate_assets.params_as_run.nx !== 12 ||
  V.gate_assets.step_count !== 60 ||
  V.gate_assets.capture_interval !== 10 ||
  V.canonical.n_jacobi !== 3000
) {
  throw new Error("verification.json gate values drifted from compute constants — rerun gen-verification.mjs");
}

/** The declared budget: [overrides.pic-flip] → picflip-observable relative. */
export const OBS_REL: number = V.gate.declared_rel as number;

async function sha256hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** sha256 over every checkpoint's f32 position and velocity bytes, in order (run-twice checks). */
export async function captureStatesSha(steps: CaptureStepDescriptor[]): Promise<string> {
  const arrays: Float32Array[] = [];
  for (const s of steps) {
    for (const key of ["position", "velocity"]) {
      const f = s.state[key];
      if (f) arrays.push(Float32Array.from(f.data));
    }
  }
  const all = new Uint8Array(arrays.reduce((n, a) => n + a.byteLength, 0));
  let o = 0;
  for (const a of arrays) {
    all.set(new Uint8Array(a.buffer), o);
    o += a.byteLength;
  }
  return sha256hex(all);
}

export interface GateResult {
  bundle: CaptureBundle;
  /** Worst observable error over all checkpoints, as a fraction of the declared budget. */
  worstRatio: number;
  worstObs: string;
  seconds: number;
}

export class GateRunner {
  /** > 0 while a gate run owns the GPU queue (the live loop waits). */
  busy = 0;

  private constructor(readonly gpu: PicFlipGpu) {}

  static async create(device: GPUDevice): Promise<GateRunner> {
    return new GateRunner(await createPicFlipGpu(device));
  }

  /** v1's captureCanonicalInner, verbatim but for the status callback. */
  async capture(onStatus: (s: string) => void = () => {}): Promise<GateResult> {
    this.busy += 1;
    try {
      const gpu = this.gpu;
      const t0 = performance.now();
      onStatus("Closed-form artifacts (goldens and bit identity)…");
      const art = await computeGateArtifacts(gpu);
      onStatus("Still-pool and hydrostatic probes…");
      const still = await runStillProbe(gpu);
      onStatus(`Canonical replay (${GATE.steps} steps, Jacobi ${GATE.nJacobi})…`);
      const ic = await fetchIC();
      const res = await runCanonicalReplay(gpu, ic, (s) => onStatus(`Canonical step ${s} of ${GATE.steps}…`));
      const steps: CaptureStepDescriptor[] = res.checkpoints.map((cp) => {
        const state: CaptureStepDescriptor["state"] = {
          position: field(cp.pos, [GATE.n, 3], "f32"),
          velocity: field(cp.vel, [GATE.n, 3], "f32"),
        };
        const diagnostics: Record<string, number> = {
          kinetic_energy: cp.obs.kineticEnergy,
          momentum_x: cp.obs.momentum[0],
          momentum_y: cp.obs.momentum[1],
          momentum_z: cp.obs.momentum[2],
          com_x: cp.obs.com[0],
          com_y: cp.obs.com[1],
          com_z: cp.obs.com[2],
          max_speed: cp.obs.maxSpeed,
          fluid_node_count: cp.obs.fluidNodeCount,
          max_column_height: cp.obs.maxColumnHeight,
          max_div_fluid: cp.maxDiv,
          sort_saturated: cp.sortSaturated ? 1 : 0,
        };
        if (cp.step === 0) {
          state.golden_weights_n_f32 = field(art.weightsNF32, [art.weightsNF32.length], "f32");
          state.golden_weights_n_f64 = field(art.weightsNF64, [art.weightsNF64.length], "f64");
          state.golden_moments_f32 = field(art.momentsF32, [art.momentsF32.length], "f32");
          state.golden_moments_f64 = field(art.momentsF64, [art.momentsF64.length], "f64");
          state.golden_am2_f32 = field(art.am2F32, [art.am2F32.length], "f32");
          state.golden_am2_f64 = field(art.am2F64, [art.am2F64.length], "f64");
          state.golden_am3_f32 = field(art.am3F32, [art.am3F32.length], "f32");
          state.golden_am3_f64 = field(art.am3F64, [art.am3F64.length], "f64");
          state.golden_rt_f32 = field(art.rtF32, [art.rtF32.length], "f32");
          state.golden_rt_f64 = field(art.rtF64, [art.rtF64.length], "f64");
          state.golden_transfer_ladder_f64 = field(art.transferLadderF64, [art.transferLadderF64.length], "f64");
          state.p2g_atomic_fp = field(art.atomicF64, [art.atomicF64.length], "f64");
          state.p2g_oracle_fp = field(art.oracleF64, [art.oracleF64.length], "f64");
          diagnostics.pou_max_dev_f32 = art.pouMaxDevF32;
          diagnostics.bit_identity = art.bitIdentityEqual ? 1 : 0;
          diagnostics.fp_headroom_ratio = art.fpHeadroomRatio;
          diagnostics.still_max_speed = still.maxSpeed;
          diagnostics.still_fluid_nodes_delta = still.fluidNodesDelta;
          diagnostics.hydro_dpdz_rel = still.dpdzTargetRel;
          diagnostics.rho_rest_measured = res.rhoRest;
          diagnostics.weights_f32_rel = art.weightsF32RelMax;
          diagnostics.am_f32_cons_rel = art.amF32ConsRelMax;
          diagnostics.rt_f32_rel = art.rtF32ErrRelMax;
        }
        return { step: cp.step, state, diagnostics };
      });
      const manifest: CaptureManifestLike = {
        schema_version: "1.0.0",
        sim: {
          name: "pic-flip",
          category: "particle-fluids",
          variant: "apic-jiang-2015-collocated-wgsl",
        },
        stack: { name: "webgpu", version: "0.0.1", build_id: "web-deploy-6.x" },
        config: {
          tier: "test",
          dims: [GATE.n, 3],
          dtype: "f32",
          seed: 42,
          params: {
            ...V.gate_assets.params_as_run,
            fp_scale: FP_SCALE,
          },
        },
        run: {
          step_count: GATE.steps,
          capture_interval: GATE.interval,
          wall_clock_seconds: (performance.now() - t0) / 1000,
          start_utc: "2026-07-04T00:00:00Z",
        },
        payload: {
          format: "hdf5",
          path: `${V.gate_assets.descriptor}.h5`,
          checksum: `sha256:${V.gate_assets.refs_sha256}`,
        },
        determinism: { claimed: "epsilon", atomic_ops: true, subgroup_ops: false },
      };
      // the in-page verdict (verify.py re-derives it from the bundle)
      const refs = await fetchRefs();
      const err = checkpointErrors(res.checkpoints, refs);
      return { bundle: { manifest, steps }, worstRatio: err.worstRatio, worstObs: err.worstObs, seconds: (performance.now() - t0) / 1000 };
    } finally {
      this.busy -= 1;
    }
  }
}
