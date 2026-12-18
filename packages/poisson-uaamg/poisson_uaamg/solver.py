"""UAAMG-preconditioned conjugate gradients with a fixed iteration count (Sun et al. 2025, section 5).

The V-cycle (``vcycle``) is the paper's Algorithm 3 with two choices pinned so the
preconditioner is symmetric (CG needs that):

* pre-smooth is one red-black Gauss-Seidel sweep in the order red, black, from a zero
  initial guess; post-smooth is its adjoint, black then red;
* the coarsest level runs ``2 * coarse_sweeps - 1`` alternating half-sweeps starting and
  ending with red from a zero guess -- ``coarse_sweeps`` forward sweeps followed by the same
  number backward, with the repeated black half-sweep in the middle dropped (it is
  idempotent) -- a palindrome, so symmetric;
* the prolongated correction is scaled by 2: ``x += 2 P x_coarse``.

Red cells are those with ``(i + j + k)`` even. The WGSL port runs the same sequence.

``pcg`` runs a fixed number of iterations (no early exit, as on the GPU), records the
recursively updated residual norm after each, and optionally the true residual
``||b - A x||``. ``recenter`` removes the mean of the residual over the active cells after
every update -- needed for a pure-Neumann problem, whose operator is singular (the paper's
"recentering", section 6.1.2).
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .operator import (
    Level,
    apply,
    coarsen,
    level_shapes,
    neighbour_sum,
    prolong,
    restrict,
)


def parity(shape: tuple[int, int, int]) -> np.ndarray:
    nz, ny, nx = shape
    k, j, i = np.ogrid[:nz, :ny, :nx]
    return (i + j + k) % 2


@dataclass
class Hierarchy:
    levels: list[Level]
    coarse_sweeps: int = 10
    _parity: list[np.ndarray] = field(default_factory=list)

    def __post_init__(self) -> None:
        self._parity = [parity(lv.shape) for lv in self.levels]


def build_hierarchy(
    fine: Level, min_coarse: int = 8, coarse_sweeps: int = 10
) -> Hierarchy:
    shapes = level_shapes(fine.shape, min_coarse)
    levels = [fine]
    for _ in shapes[1:]:
        levels.append(coarsen(levels[-1]))
    return Hierarchy(levels, coarse_sweeps)


def half_sweep(
    level: Level, par: np.ndarray, colour: int, x: np.ndarray, b: np.ndarray
) -> None:
    """In place: x_i = (b_i + sum_nb w x_nb) / diag_i on active cells of one colour."""
    s = neighbour_sum(level, x)
    act = level.active
    upd = np.where(act, (b + s) / np.where(act, level.diag, 1), 0)
    m = par == colour
    x[m] = upd[m]


def vcycle(h: Hierarchy, b: np.ndarray, level: int = 0) -> np.ndarray:
    lv = h.levels[level]
    par = h._parity[level]
    x = np.zeros_like(b)
    if level == len(h.levels) - 1:
        for s in range(2 * h.coarse_sweeps - 1):
            half_sweep(lv, par, s % 2, x, b)
        return x
    half_sweep(lv, par, 0, x, b)
    half_sweep(lv, par, 1, x, b)
    r = np.where(lv.active, b - apply(lv, x), 0)
    xc = vcycle(h, restrict(r), level + 1)
    x += 2 * prolong(xc, lv.shape)
    x = np.where(lv.active, x, 0)
    half_sweep(lv, par, 1, x, b)
    half_sweep(lv, par, 0, x, b)
    return x


@dataclass
class PcgResult:
    x: np.ndarray
    #: ||r_k|| from the recurrence, k = 0..iters
    residual: np.ndarray
    #: ||b - A x_k||, k = 0..iters (only when true_residual=True)
    true_residual: np.ndarray | None
    #: ||b|| after recentering (the relative-residual denominator)
    b_norm: float


def _recenter(v: np.ndarray, act: np.ndarray, n_act: int) -> np.ndarray:
    return np.where(act, v - v[act].sum() / n_act, 0)


def pcg(
    h: Hierarchy,
    b: np.ndarray,
    iters: int,
    *,
    recenter: bool = False,
    true_residual: bool = False,
    precondition: bool = True,
    x0: np.ndarray | None = None,
) -> PcgResult:
    fine = h.levels[0]
    act = fine.active
    n_act = int(act.sum())
    b = np.where(act, b, 0).astype(fine.diag.dtype)
    if recenter:
        b = _recenter(b, act, n_act)
    x = np.zeros_like(b) if x0 is None else np.where(act, x0, 0).astype(b.dtype)
    r = b - apply(fine, x)
    if recenter:
        r = _recenter(r, act, n_act)
    M = (lambda v: vcycle(h, v)) if precondition else (lambda v: v.copy())
    z = M(r)
    p = z.copy()
    rz = float(np.vdot(r, z))
    res = [float(np.sqrt(np.vdot(r, r)))]
    tres = [res[0]] if true_residual else None
    for _ in range(iters):
        q = apply(fine, p)
        pq = float(np.vdot(p, q))
        alpha = rz / pq if pq != 0 else 0.0
        x += alpha * p
        r -= alpha * q
        if recenter:
            r = _recenter(r, act, n_act)
        res.append(float(np.sqrt(np.vdot(r, r))))
        if tres is not None:
            t = b - apply(fine, x)
            if recenter:
                t = _recenter(t, act, n_act)
            tres.append(float(np.sqrt(np.vdot(t, t))))
        z = M(r)
        rz_new = float(np.vdot(r, z))
        beta = rz_new / rz if rz != 0 else 0.0
        rz = rz_new
        p = z + beta * p
    return PcgResult(
        x,
        np.array(res),
        None if tres is None else np.array(tres),
        float(np.sqrt(np.vdot(b, b))),
    )


def iterations_to(rel: np.ndarray, tol: float) -> int | None:
    """First k with rel[k] <= tol, or None."""
    hit = np.nonzero(rel <= tol)[0]
    return int(hit[0]) if hit.size else None


# --- baselines (what the sims would otherwise run) -------------------------------------


def jacobi(fine: Level, b: np.ndarray, iters: int, omega: float = 1.0) -> np.ndarray:
    x = np.zeros_like(b)
    act = fine.active
    d = np.where(act, fine.diag, 1)
    for _ in range(iters):
        xn = np.where(act, (b + neighbour_sum(fine, x)) / d, 0)
        x = x + omega * (xn - x)
    return x


def rbgs(fine: Level, b: np.ndarray, iters: int, omega: float = 1.0) -> np.ndarray:
    """Red-black Gauss-Seidel / SOR: ``iters`` full sweeps (red then black)."""
    x = np.zeros_like(b)
    par = parity(fine.shape)
    act = fine.active
    d = np.where(act, fine.diag, 1)
    for _ in range(iters):
        for c in (0, 1):
            gs = np.where(act, (b + neighbour_sum(fine, x)) / d, 0)
            m = par == c
            x[m] = x[m] + omega * (gs[m] - x[m])
    return x


def relative_residual(
    fine: Level, b: np.ndarray, x: np.ndarray, recenter: bool = False
) -> float:
    act = fine.active
    bb = np.where(act, b, 0).astype(np.float64)
    if recenter:
        bb = _recenter(bb, act, int(act.sum()))
    r = np.where(act, bb - apply(fine, x.astype(np.float64)), 0)
    if recenter:
        r = _recenter(r, act, int(act.sum()))
    return float(np.linalg.norm(r) / np.linalg.norm(bb))
