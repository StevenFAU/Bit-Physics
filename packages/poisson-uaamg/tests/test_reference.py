"""The f64 UAAMG-PCG reference against independent ground truth (SciPy sparse algebra)."""

from __future__ import annotations

import numpy as np
import pytest
import scipy.sparse as sp
import scipy.sparse.linalg as spla
from scipy import ndimage

from poisson_uaamg import (
    AIR,
    FLUID,
    SOLID,
    apply,
    assemble,
    build_hierarchy,
    coarsen,
    iterations_to,
    make,
    pcg,
    vcycle,
)
from poisson_uaamg.operator import level_shapes, prolong, restrict, to_sparse
from poisson_uaamg.solver import jacobi, rbgs, relative_residual

SMALL = [
    "box-16",
    "obstacles-16",
    "dambreak-24x16x16",
    "sheets-32x16x16",
    "box-12x10x9",
]


def _prolongation(fine_shape, coarse_shape) -> sp.csr_matrix:
    nz, ny, nx = fine_shape
    nzc, nyc, nxc = coarse_shape
    k, j, i = np.meshgrid(np.arange(nz), np.arange(ny), np.arange(nx), indexing="ij")
    rows = (i + nx * (j + ny * k)).ravel()
    cols = (i // 2 + nxc * (j // 2 + nyc * (k // 2))).ravel()
    return sp.csr_matrix(
        (np.ones(rows.size), (rows, cols)), shape=(nx * ny * nz, nxc * nyc * nzc)
    )


@pytest.mark.parametrize("name", SMALL)
def test_galerkin_coarse_operator_is_PtAP(name):
    """Every coarse level equals R A P assembled as sparse matrices (restricted to active cells)."""
    P = make(name)
    h = build_hierarchy(assemble(P.types, *P.w), min_coarse=2)
    assert len(h.levels) >= 3
    for fine, coarse in zip(h.levels, h.levels[1:]):
        A = to_sparse(fine)
        # inactive fine rows in to_sparse carry no entries; drop them from the triple product
        act = fine.active.ravel()
        A = A.multiply(act[:, None]).multiply(act[None, :]).tocsr()
        Pm = _prolongation(fine.shape, coarse.shape)
        Ac = (Pm.T @ A @ Pm).toarray()
        mine = to_sparse(coarse).toarray()
        cact = coarse.active.ravel()
        np.testing.assert_allclose(
            mine[np.ix_(cact, cact)], Ac[np.ix_(cact, cact)], rtol=0, atol=1e-12
        )
        # dropped aggregates are exactly the ones whose Galerkin diagonal vanishes
        np.testing.assert_allclose(np.diag(Ac)[~cact], 0, atol=1e-12)


def test_operator_matches_sparse_apply():
    P = make("dambreak-24x16x16")
    L = assemble(P.types, *P.w)
    x = np.random.default_rng(0).standard_normal(L.shape) * L.active
    np.testing.assert_allclose(
        apply(L, x).ravel(), to_sparse(L) @ x.ravel(), atol=1e-12
    )


def test_restrict_is_prolong_transpose():
    rng = np.random.default_rng(1)
    fine, coarse = (9, 6, 7), (5, 3, 4)
    r = rng.standard_normal(fine)
    xc = rng.standard_normal(coarse)
    assert np.isclose(np.vdot(restrict(r), xc), np.vdot(r, prolong(xc, fine)))


@pytest.mark.parametrize("name", ["box-16", "dambreak-24x16x16", "sheets-32x16x16"])
def test_vcycle_is_symmetric_positive(name):
    """CG needs an SPD preconditioner: M = vcycle as a matrix is symmetric, positive on the active space."""
    P = make(name)
    L = assemble(P.types, *P.w)
    h = build_hierarchy(L, min_coarse=4)
    act = np.flatnonzero(L.active.ravel())
    rng = np.random.default_rng(2)
    pick = rng.choice(act, size=min(60, act.size), replace=False)
    cols = []
    for c in pick:
        e = np.zeros(L.shape)
        e.ravel()[c] = 1
        cols.append(vcycle(h, e).ravel()[pick])
    M = np.array(cols).T
    np.testing.assert_allclose(M, M.T, atol=1e-12 * np.abs(M).max())
    if not P.recenter:
        assert np.linalg.eigvalsh((M + M.T) / 2).min() > 0


@pytest.mark.parametrize("name", SMALL)
def test_pcg_converges_to_sparse_direct_solution(name):
    P = make(name)
    L = assemble(P.types, *P.w)
    h = build_hierarchy(L)
    res = pcg(h, P.b.astype(np.float64), 40, recenter=P.recenter, true_residual=True)
    act = L.active.ravel()
    A = to_sparse(L)[act][:, act]
    b = P.b.astype(np.float64).ravel()[act]
    if P.recenter:
        b = b - b.mean()
        # pin the null space: solve the bordered system [A 1; 1^T 0]
        n = A.shape[0]
        one = sp.csr_matrix(np.ones((n, 1)))
        K = sp.bmat([[A, one], [one.T, None]]).tocsc()
        sol = spla.spsolve(K, np.append(b, 0.0))[:n]
        x = res.x.ravel()[act]
        x = x - x.mean()
    else:
        sol = spla.spsolve(A.tocsc(), b)
        x = res.x.ravel()[act]
    np.testing.assert_allclose(x, sol, atol=1e-10 * np.abs(sol).max())
    rel = res.true_residual / res.b_norm
    assert rel[-1] < 1e-12
    assert iterations_to(rel, 1e-6) is not None and iterations_to(rel, 1e-6) <= 20


def test_recursive_residual_tracks_true_residual_in_f64():
    P = make("obstacles-16")
    h = build_hierarchy(assemble(P.types, *P.w))
    res = pcg(h, P.b.astype(np.float64), 15, recenter=True, true_residual=True)
    np.testing.assert_allclose(
        res.residual[:13], res.true_residual[:13], rtol=1e-6, atol=1e-13 * res.b_norm
    )


def test_level_shapes_rule():
    assert level_shapes((64, 64, 64)) == [
        (64, 64, 64),
        (32, 32, 32),
        (16, 16, 16),
        (8, 8, 8),
    ]
    assert level_shapes((64, 64, 192))[-1] == (8, 8, 24)
    assert level_shapes((48, 48, 128))[-1] == (12, 12, 32)
    assert len(level_shapes((256, 256, 256))) == 6


def test_problem_invariants():
    for name in ["box-16", "obstacles-32", "dambreak-48x16x16", "sheets-64x32x32"]:
        P = make(name)
        fluid = P.types == FLUID
        assert np.all(P.b[~fluid] == 0)
        # face weights vanish on any face touching a solid or the boundary
        for ax_np, w in zip((2, 1, 0), P.w):
            last = [slice(None)] * 3
            last[ax_np] = -1
            assert np.all(w[tuple(last)] == 0)
            assert np.all(w[P.types == SOLID] == 0)
        if P.recenter:
            # a closed box: the divergence sums to zero exactly (fluxes are dyadic)
            assert P.b.astype(np.float64).sum() == 0.0
            lab, n = ndimage.label(fluid)
            assert n == 1
        else:
            assert np.any(P.types == AIR)


def test_baselines_reduce_residual():
    P = make("dambreak-24x16x16")
    L = assemble(P.types, *P.w)
    b = P.b.astype(np.float64)
    r0 = 1.0
    for x in (jacobi(L, b, 50), rbgs(L, b, 50), rbgs(L, b, 50, omega=1.9)):
        r = relative_residual(L, b, x)
        assert r < r0
    assert relative_residual(L, b, rbgs(L, b, 50, omega=1.9)) < relative_residual(
        L, b, jacobi(L, b, 50)
    )


def test_coarsen_drops_isolated_neumann_aggregate():
    """A 2x2x2 fluid pocket sealed by solid is one aggregate with diag_c = 0: inactive, not inverted."""
    types = np.full((4, 4, 4), SOLID, np.uint32)
    types[:2, :2, :2] = FLUID
    one = np.ones((4, 4, 4), np.float32)
    w = []
    for ax_np in (2, 1, 0):
        ww = one.copy()
        last = [slice(None)] * 3
        last[ax_np] = -1
        ww[tuple(last)] = 0
        w.append(ww)
    L = assemble(types, *w)
    c = coarsen(L)
    assert c.diag[0, 0, 0] == 0 and not c.active.any()
