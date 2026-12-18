"""Committed goldens: the f64 reference's hierarchy and residual history on four canonical cases
(one Neumann box, one box with obstacles, one free surface, one thin-sheet/droplet case).
Regenerate with ``python -m poisson_uaamg goldens`` only when the algorithm changes on purpose."""

from __future__ import annotations

import json

import numpy as np
import pytest

from poisson_uaamg.__main__ import GOLDEN_CASES, GOLDEN_DIR, golden


@pytest.mark.parametrize("name", GOLDEN_CASES)
def test_golden(name):
    want = json.loads((GOLDEN_DIR / f"{name}.json").read_text())
    got = golden(name)
    # inputs are integer-exact by construction: the digest is a hard identity
    assert got["input_sha256"] == want["input_sha256"]
    for key in (
        "shape_zyx",
        "recenter",
        "fluid_cells",
        "levels_zyx",
        "level_active",
        "iters",
        "probe_cells",
        "iters_to_1e-4",
        "iters_to_1e-6",
    ):
        assert got[key] == want[key], key
    np.testing.assert_allclose(
        got["level_diag_sum"], want["level_diag_sum"], rtol=1e-12
    )
    # summation order may differ across NumPy builds / CPUs: compare, not hash, the f64 results
    for key in ("rel_residual", "rel_true_residual"):
        g, w = np.array(got[key]), np.array(want[key])
        # converged tail sits at the rounding floor; compare above it
        m = w > 1e-11
        np.testing.assert_allclose(g[m], w[m], rtol=1e-7)
    scale = np.abs(want["probe_x"]).max()
    np.testing.assert_allclose(
        got["probe_x"], want["probe_x"], rtol=0, atol=1e-10 * scale
    )
    assert got["x_norm"] == pytest.approx(want["x_norm"], rel=1e-10)
