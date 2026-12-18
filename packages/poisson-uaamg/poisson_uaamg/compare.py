"""GPU (f32, WebGPU) against the f64 reference: residual histories, solutions, divergence.

  python -m poisson_uaamg.compare REF_DIR GPU_DIR [--out summary.json]

REF_DIR holds ``python -m poisson_uaamg reference`` output; GPU_DIR holds
``web/tools/poisson-bench/run.mjs`` output for the same cases.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from . import assemble, make
from .operator import apply

TOLS = (1e-2, 1e-3, 1e-4, 1e-5, 1e-6)


def first_at(rel, tol):
    for k, v in enumerate(rel):
        if v <= tol:
            return k
    return None


def compare_case(ref_dir: Path, gpu_dir: Path, name: str, tag: str = "") -> dict:
    ref = json.loads((ref_dir / f"{name}.json").read_text())
    gpu = json.loads((gpu_dir / f"{name}{tag}.gpu.json").read_text())
    out: dict = {
        "case": name,
        "adapter": gpu["adapter"],
        "gpuBusyBefore": gpu["gpuBusyBefore"],
        "gpuBusyAfter": gpu["gpuBusyAfter"],
    }
    rel64 = np.array(ref["rel_true_residual"])
    out["f64_iters_to"] = {f"{t:g}": first_at(rel64, t) for t in TOLS}
    if "trace" in gpu:
        rt = np.array(gpu["trace"]["relTrue"])
        rr = np.array(gpu["trace"]["relRecursive"])
        out["f32_iters_to"] = {f"{t:g}": first_at(rt, t) for t in TOLS}
        floor = float(rt.min())
        out["f32_floor"] = floor
        out["f32_floor_at"] = first_at(rt, 1.5 * floor)
        k4 = first_at(rel64, 1e-4)
        out["f64_rate_to_1e-4"] = float(rel64[k4] ** (1 / k4)) if k4 else None
        out["f32_rate_to_1e-4"] = float(rt[k4] ** (1 / k4)) if k4 else None
        # agreement of the recursive residual with f64 while above the f32 floor
        m = rel64[: len(rr)] > 100 * floor
        n = min(len(rr), len(rel64))
        m = m[:n]
        out["recursive_vs_f64_max_reldiff_above_floor"] = (
            float(np.max(np.abs(rr[:n][m] / rel64[:n][m] - 1))) if m.any() else None
        )
    P = make(name)
    L = assemble(P.types, *P.w)
    act = L.active
    b = np.where(act, P.b.astype(np.float64), 0)
    bmax = float(np.abs(b).max())
    shape = P.shape
    xs = {}
    for K in sorted(int(k) for k in gpu.get("atIters", {})):
        fx = gpu_dir / f"{name}.x{K}{tag}.gpu.f32"
        fr = ref_dir / f"{name}.x{K}.f64"
        if not fx.exists() or not fr.exists():
            continue
        xg = np.fromfile(fx, "<f4").astype(np.float64).reshape(shape)
        xr = np.fromfile(fr, "<f8").reshape(shape)
        if P.recenter:
            xg = np.where(act, xg - xg[act].mean(), 0)
            xr = np.where(act, xr - xr[act].mean(), 0)
        d = np.abs(xg - xr)[act]
        div_g = np.where(act, apply(L, xg) - b, 0)
        div_r = np.where(act, apply(L, xr) - b, 0)
        g = gpu["atIters"][str(K)]
        xs[K] = {
            "x_maxabs_diff_rel": float(d.max() / np.abs(xr[act]).max()),
            "x_rms_diff_rel": float(
                np.sqrt((d**2).mean()) / np.sqrt((xr[act] ** 2).mean())
            ),
            "div_f64_of_gpu_x_maxrel": float(np.abs(div_g).max() / bmax),
            "div_f64_of_ref_x_maxrel": float(np.abs(div_r).max() / bmax),
            "div_gpu_f32_maxrel": g["divergence"]["maxRel"],
            "div_gpu_vs_ref_maxrel": float(np.abs(div_g - div_r).max() / bmax),
            "rel_residual_gpu_true": g["residual"]["rel"],
            "rel_residual_ref": float(rel64[K]),
        }
        xs[K]["div_gpu_f32_minus_ref_maxrel"] = abs(
            g["divergence"]["maxRel"] - xs[K]["div_f64_of_ref_x_maxrel"]
        )
    out["at"] = xs
    out["timing"] = gpu["timing"]
    out["baselines"] = gpu.get("baselines")
    out["levels"] = gpu["levels"]
    out["fluid"] = gpu["fluid"]
    out["dispatches"] = gpu["dispatches"]
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("ref", type=Path)
    ap.add_argument("gpu", type=Path)
    ap.add_argument("cases", nargs="*")
    ap.add_argument(
        "--tag", default="", help="adapter tag of the GPU files, e.g. swiftshader"
    )
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    if a.tag and not a.tag.startswith("."):
        a.tag = "." + a.tag  # run.mjs writes <case>.swiftshader.gpu.json
    cases = a.cases or sorted(
        p.name[: -len(f"{a.tag}.gpu.json")] for p in a.gpu.glob(f"*{a.tag}.gpu.json")
    )
    res = [
        compare_case(a.ref, a.gpu, c, a.tag)
        for c in cases
        if (a.ref / f"{c}.json").exists()
    ]
    text = json.dumps(res, indent=1)
    if a.out:
        a.out.write_text(text + "\n")
    for r in res:
        print(
            r["case"],
            "f64",
            r["f64_iters_to"],
            "f32",
            r.get("f32_iters_to"),
            "floor %.2e" % r.get("f32_floor", float("nan")),
        )
        for K, v in r["at"].items():
            print(
                f"   K{K}: dx {v['x_maxabs_diff_rel']:.2e} rms {v['x_rms_diff_rel']:.2e} | div gpu {v['div_gpu_f32_maxrel']:.2e} ref {v['div_f64_of_ref_x_maxrel']:.2e} f64(gpu x) {v['div_f64_of_gpu_x_maxrel']:.2e}"
            )


if __name__ == "__main__":
    main()
