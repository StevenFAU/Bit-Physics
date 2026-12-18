"""Matrix-free 7-point variable-coefficient Poisson operator and its Galerkin coarsening.

Grid layout: arrays are shaped ``(nz, ny, nx)`` (C order, x fastest), so the flat cell
index is ``i + nx * (j + ny * k)`` -- the same as the WGSL kernels in
``web/gpu/src/wgsl/poisson.wgsl``.

A level is four channels (Sun et al. 2025, section 5.2, with the DoF flag folded into the
diagonal):

* ``diag``  -- the diagonal; ``diag == 0`` marks a cell that is not a degree of freedom;
* ``ax``, ``ay``, ``az`` -- the coupling weight ``w >= 0`` between a cell and its +x / +y / +z
  neighbour, so ``A[i, i+e] = -w``.

``(A x)_i = diag_i x_i - sum_nb w_{i,nb} x_nb``.  Inactive cells hold ``x = 0``; their
couplings may be nonzero (a coarse aggregate dropped by the near-zero guard) and then
multiply that zero, so the operator on the active cells is the principal submatrix.

Fine-level assembly from cell types and per-face weights:

* a face between two FLUID cells couples them with its weight;
* a face between FLUID and AIR adds its weight to the fluid cell's diagonal (Dirichlet
  ``p = 0``; a ghost-fluid caller passes ``frac / theta`` in that face);
* a face touching a SOLID cell, or the domain boundary, contributes nothing (Neumann).

Coarsening is 8-to-1 aggregation with piecewise-constant prolongation ``P`` and
``R = P^T``; the Galerkin operator ``A_c = R A P`` is again 7-point:

* ``diag_c = sum(child diag) - 2 * sum(couplings inside the aggregate)``;
* ``ax_c   = sum of the four child +x couplings that cross into the next aggregate``.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

AIR = 0
FLUID = 1
SOLID = 2

#: A coarse diagonal at or below this fraction of its children's diagonal sum is treated
#: as zero (an aggregate that covers a whole isolated Neumann component has diag_c = 0
#: exactly; in floating point the cancellation leaves a residue that must not be inverted).
NEAR_ZERO_DIAG = 1e-4


@dataclass
class Level:
    diag: np.ndarray
    ax: np.ndarray
    ay: np.ndarray
    az: np.ndarray

    @property
    def shape(self) -> tuple[int, int, int]:
        return self.diag.shape  # type: ignore[return-value]

    @property
    def active(self) -> np.ndarray:
        return self.diag > 0


def assemble(
    types: np.ndarray, wx: np.ndarray, wy: np.ndarray, wz: np.ndarray, dtype=np.float64
) -> Level:
    """Fine operator from cell types and +x/+y/+z face weights (all shaped (nz, ny, nx))."""
    t = np.asarray(types)
    fluid = t == FLUID
    air = t == AIR
    diag = np.zeros(t.shape, dtype)
    couplings = []
    for axis, w in ((2, wx), (1, wy), (0, wz)):
        w = np.asarray(w).astype(dtype)
        here = [slice(None)] * 3
        nb = [slice(None)] * 3
        here[axis] = slice(0, -1)
        nb[axis] = slice(1, None)
        here_t, nb_t = tuple(here), tuple(nb)
        wf = w[here_t]
        f_h, f_n = fluid[here_t], fluid[nb_t]
        a_h, a_n = air[here_t], air[nb_t]
        both = f_h & f_n
        a = np.zeros(t.shape, dtype)
        a[here_t] = np.where(both, wf, 0)
        # diagonal: each fluid side of a fluid-fluid or fluid-air face takes the weight
        diag[here_t] += np.where(f_h & (f_n | a_n), wf, 0)
        diag[nb_t] += np.where(f_n & (f_h | a_h), wf, 0)
        couplings.append(a)
    return Level(diag, couplings[0], couplings[1], couplings[2])


def neighbour_sum(level: Level, x: np.ndarray) -> np.ndarray:
    """sum_nb w_{i,nb} x_nb (zero outside the grid)."""
    s = np.zeros_like(x)
    for axis, a in ((2, level.ax), (1, level.ay), (0, level.az)):
        lo = [slice(None)] * 3
        hi = [slice(None)] * 3
        lo[axis] = slice(0, -1)
        hi[axis] = slice(1, None)
        lo_t, hi_t = tuple(lo), tuple(hi)
        s[lo_t] += a[lo_t] * x[hi_t]  # + neighbour
        s[hi_t] += a[lo_t] * x[lo_t]  # - neighbour (its + coupling)
    return s


def apply(level: Level, x: np.ndarray) -> np.ndarray:
    y = level.diag * x - neighbour_sum(level, x)
    return np.where(level.active, y, 0)


def coarse_shape(shape: tuple[int, int, int]) -> tuple[int, int, int]:
    return tuple((n + 1) // 2 for n in shape)  # type: ignore[return-value]


def _blocks(a: np.ndarray) -> np.ndarray:
    """Pad to even dims with zeros and view as (nzc, 2, nyc, 2, nxc, 2)."""
    nz, ny, nx = a.shape
    pz, py, px = nz % 2, ny % 2, nx % 2
    if pz or py or px:
        a = np.pad(a, ((0, pz), (0, py), (0, px)))
    nzc, nyc, nxc = a.shape[0] // 2, a.shape[1] // 2, a.shape[2] // 2
    return a.reshape(nzc, 2, nyc, 2, nxc, 2)


def coarsen(level: Level) -> Level:
    d = _blocks(level.diag)
    ax = _blocks(level.ax)
    ay = _blocks(level.ay)
    az = _blocks(level.az)
    dsum = d.sum(axis=(1, 3, 5))
    internal = (
        ax[:, :, :, :, :, 0].sum(axis=(1, 3))
        + ay[:, :, :, 0, :, :].sum(axis=(1, 4))
        + az[:, 0, :, :, :, :].sum(axis=(2, 4))
    )
    diag_c = dsum - 2 * internal
    diag_c = np.where(diag_c > NEAR_ZERO_DIAG * dsum, diag_c, 0)
    ax_c = ax[:, :, :, :, :, 1].sum(axis=(1, 3))
    ay_c = ay[:, :, :, 1, :, :].sum(axis=(1, 4))
    az_c = az[:, 1, :, :, :, :].sum(axis=(2, 4))
    out = Level(diag_c.astype(level.diag.dtype), ax_c, ay_c, az_c)
    _fixup(out)
    return out


def _fixup(level: Level) -> None:
    """Zero every coupling that touches an inactive cell (the WGSL ``fixup`` pass).

    The principal submatrix on the active cells is unchanged; the point is that no kernel
    has to test a neighbour's activity (the fused prolongation reads x + 2 xc there)."""
    act = level.active
    for axis, a in ((2, level.ax), (1, level.ay), (0, level.az)):
        nb = np.zeros_like(act)
        src = [slice(None)] * 3
        dst = [slice(None)] * 3
        src[axis] = slice(1, None)
        dst[axis] = slice(0, -1)
        nb[tuple(dst)] = act[tuple(src)]
        a[~(act & nb)] = 0


def restrict(r: np.ndarray) -> np.ndarray:
    """R r: sum of the (up to) eight children."""
    return _blocks(r).sum(axis=(1, 3, 5))


def prolong(xc: np.ndarray, shape: tuple[int, int, int]) -> np.ndarray:
    """P xc: each child takes its aggregate's value."""
    nz, ny, nx = shape
    return np.repeat(np.repeat(np.repeat(xc, 2, axis=0), 2, axis=1), 2, axis=2)[
        :nz, :ny, :nx
    ]


def level_shapes(
    shape: tuple[int, int, int], min_coarse: int = 8
) -> list[tuple[int, int, int]]:
    """Fine to coarse: halve (rounding up) while the coarser level's smallest dimension stays >= min_coarse."""
    shapes = [tuple(shape)]
    while True:
        c = coarse_shape(shapes[-1])  # type: ignore[arg-type]
        if min(c) < min_coarse or c == shapes[-1]:
            break
        shapes.append(c)
    return shapes  # type: ignore[return-value]


def to_sparse(level: Level):
    """The level as a scipy CSR matrix over all cells (inactive rows/cols zero except diag 1)."""
    import scipy.sparse as sp

    nz, ny, nx = level.shape
    n = nx * ny * nz
    idx = np.arange(n).reshape(level.shape)
    rows, cols, vals = [], [], []
    act = level.active
    rows.append(idx[act])
    cols.append(idx[act])
    vals.append(level.diag[act])
    for axis, a in ((2, level.ax), (1, level.ay), (0, level.az)):
        lo = [slice(None)] * 3
        hi = [slice(None)] * 3
        lo[axis] = slice(0, -1)
        hi[axis] = slice(1, None)
        lo_t, hi_t = tuple(lo), tuple(hi)
        m = (a[lo_t] != 0) & act[lo_t] & act[hi_t]
        i0, i1, w = idx[lo_t][m], idx[hi_t][m], a[lo_t][m]
        rows += [i0, i1]
        cols += [i1, i0]
        vals += [-w, -w]
    return sp.csr_matrix(
        (np.concatenate(vals), (np.concatenate(rows), np.concatenate(cols))),
        shape=(n, n),
    )
