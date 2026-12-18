"""CLI.

python -m poisson_uaamg goldens            # rewrite goldens/*.json (committed)
python -m poisson_uaamg reference OUT CASE [CASE ...] [--iters N] [--keep K,K]
    # f64 runs for the GPU comparison: OUT/<case>.json (histories, digest) and
    # OUT/<case>.x<K>.f64 (solution after K iterations, raw little-endian)
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np

from . import assemble, build_hierarchy, make, pcg
from .operator import level_shapes
from .solver import iterations_to

GOLDEN_DIR = Path(__file__).resolve().parent.parent / "goldens"
GOLDEN_CASES = ["box-32", "obstacles-32", "dambreak-48x16x16", "sheets-64x32x32"]
GOLDEN_ITERS = 20
PROBES = 16


def golden(name: str) -> dict:
    P = make(name)
    L = assemble(P.types, *P.w)
    h = build_hierarchy(L)
    res = pcg(
        h, P.b.astype(np.float64), GOLDEN_ITERS, recenter=P.recenter, true_residual=True
    )
    act = np.flatnonzero(L.active.ravel())
    probe = act[np.linspace(0, act.size - 1, PROBES).astype(int)]
    x = res.x.ravel()
    return {
        "case": name,
        "shape_zyx": list(P.shape),
        "recenter": P.recenter,
        "input_sha256": P.digest(),
        "fluid_cells": int(L.active.sum()),
        "levels_zyx": [list(s) for s in level_shapes(P.shape)],
        "level_active": [int(lv.active.sum()) for lv in h.levels],
        "level_diag_sum": [float(lv.diag.sum()) for lv in h.levels],
        "iters": GOLDEN_ITERS,
        "b_norm": res.b_norm,
        "rel_residual": (res.residual / res.b_norm).tolist(),
        "rel_true_residual": (res.true_residual / res.b_norm).tolist(),
        "iters_to_1e-4": iterations_to(res.true_residual / res.b_norm, 1e-4),
        "iters_to_1e-6": iterations_to(res.true_residual / res.b_norm, 1e-6),
        "probe_cells": probe.tolist(),
        "probe_x": x[probe].tolist(),
        "x_norm": float(np.linalg.norm(x)),
        "x_mean_active": float(x[act].mean()),
    }


def write_goldens() -> None:
    GOLDEN_DIR.mkdir(exist_ok=True)
    for name in GOLDEN_CASES:
        g = golden(name)
        (GOLDEN_DIR / f"{name}.json").write_text(json.dumps(g, indent=1) + "\n")
        print(name, g["iters_to_1e-4"], g["iters_to_1e-6"])


def reference(out: Path, cases: list[str], iters: int, keep: list[int]) -> None:
    out.mkdir(parents=True, exist_ok=True)
    for name in cases:
        t0 = time.time()
        P = make(name)
        L = assemble(P.types, *P.w)
        h = build_hierarchy(L)
        b = P.b.astype(np.float64)
        rec: dict = {
            "case": name,
            "shape_zyx": list(P.shape),
            "input_sha256": P.digest(),
            "recenter": P.recenter,
        }
        rec["fluid_cells"] = int(L.active.sum())
        rec["levels_zyx"] = [list(lv.shape) for lv in h.levels]
        rec["level_active"] = [int(lv.active.sum()) for lv in h.levels]
        for K in keep:
            r = pcg(h, b, K, recenter=P.recenter)
            r.x.astype("<f8").tofile(out / f"{name}.x{K}.f64")
        res = pcg(h, b, iters, recenter=P.recenter, true_residual=True)
        rel = res.true_residual / res.b_norm
        rec.update(
            iters=iters,
            b_norm=res.b_norm,
            rel_residual=(res.residual / res.b_norm).tolist(),
            rel_true_residual=rel.tolist(),
            iters_to={
                f"{t:g}": iterations_to(rel, t)
                for t in (1e-2, 1e-3, 1e-4, 1e-5, 1e-6, 1e-8)
            },
            seconds=time.time() - t0,
        )
        res.x.astype("<f8").tofile(out / f"{name}.x{iters}.f64")
        (out / f"{name}.json").write_text(json.dumps(rec, indent=1) + "\n")
        print(name, rec["iters_to"], f"{rec['seconds']:.1f}s", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser(prog="poisson_uaamg")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("goldens")
    r = sub.add_parser("reference")
    r.add_argument("out", type=Path)
    r.add_argument("cases", nargs="+")
    r.add_argument("--iters", type=int, default=40)
    r.add_argument("--keep", default="")
    a = ap.parse_args()
    if a.cmd == "goldens":
        write_goldens()
    else:
        reference(a.out, a.cases, a.iters, [int(k) for k in a.keep.split(",") if k])


if __name__ == "__main__":
    main()
