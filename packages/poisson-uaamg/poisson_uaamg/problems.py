"""Canonical test problems, defined so the TypeScript mirror builds bit-identical inputs.

Mirror: ``web/gpu/src/poisson-problems.ts``. Every quantity is either an integer test or a
short sequence of float64 +, -, *, / (correctly rounded in both NumPy and JavaScript, in
the same order), rounded once to float32. No transcendental functions.

A problem is a pre-projection face flux ``F`` (per axis, stored at the cell on the face's
minus side), cell types, operator face weights ``w`` and the right-hand side
``b = -div F`` on fluid cells. With ``p`` the solution of ``A p = b`` the projected flux is
``F - w * grad p`` (air ``p = 0``) and its divergence is the residual -- the quantity a sim
reports as max |div u|.

Random draws use the repo's counter hash (lowbias32, ``bp_hash3`` / ``hash3``):
``noise = (hash3(seed, cell, axis) >> 12) / 2**20 * 2 - 1`` -- a multiple of 2**-19 in
[-1, 1), so fluxes and their 6-term divergence are exact in float32 whenever face
fractions are multiples of 1/4.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass

import numpy as np

from .operator import AIR, FLUID, SOLID

THETA_MIN = 0.02


def mix32(x: np.ndarray) -> np.ndarray:
    x = np.asarray(x, dtype=np.uint32).copy()
    x ^= x >> np.uint32(16)
    x *= np.uint32(0x7FEB352D)
    x ^= x >> np.uint32(15)
    x *= np.uint32(0x846CA68B)
    x ^= x >> np.uint32(16)
    return x


def hash3(a, b, c) -> np.ndarray:
    a = np.asarray(a, dtype=np.uint32)
    b = np.asarray(b, dtype=np.uint32)
    c = np.asarray(c, dtype=np.uint32)
    return mix32(a ^ mix32(b ^ mix32(c)))


@dataclass
class Problem:
    name: str
    shape: tuple[int, int, int]  # (nz, ny, nx)
    types: np.ndarray  # uint32
    w: tuple[
        np.ndarray, np.ndarray, np.ndarray
    ]  # float32 operator weights (x, y, z faces)
    flux: tuple[np.ndarray, np.ndarray, np.ndarray]  # float32 pre-projection face flux
    b: np.ndarray  # float32
    recenter: bool

    def digest(self) -> str:
        """sha256 over types, wx, wy, wz, b (little-endian, cell order) -- matched by the TS mirror."""
        h = hashlib.sha256()
        for a in (
            self.types.astype("<u4"),
            *(x.astype("<f4") for x in self.w),
            self.b.astype("<f4"),
        ):
            h.update(np.ascontiguousarray(a).tobytes())
        return h.hexdigest()


def _grid(shape):
    nz, ny, nx = shape
    k, j, i = np.meshgrid(np.arange(nz), np.arange(ny), np.arange(nx), indexing="ij")
    return i, j, k


def _cell(shape):
    nz, ny, nx = shape
    return np.arange(nx * ny * nz, dtype=np.uint32).reshape(shape)


def _noise(seed: int, cell: np.ndarray, axis: int) -> np.ndarray:
    h = hash3(np.uint32(seed), cell, np.uint32(axis))
    return (h >> np.uint32(12)).astype(np.float64) / 1048576.0 * 2.0 - 1.0


def _shift(a: np.ndarray, axis: int, fill) -> np.ndarray:
    """a at (index + e_axis), `fill` past the end."""
    out = np.full_like(a, fill)
    src = [slice(None)] * 3
    dst = [slice(None)] * 3
    src[axis] = slice(1, None)
    dst[axis] = slice(0, -1)
    out[tuple(dst)] = a[tuple(src)]
    return out


def _unshift(a: np.ndarray, axis: int, fill) -> np.ndarray:
    """a at (index - e_axis), `fill` before the start."""
    out = np.full_like(a, fill)
    src = [slice(None)] * 3
    dst = [slice(None)] * 3
    src[axis] = slice(0, -1)
    dst[axis] = slice(1, None)
    out[tuple(dst)] = a[tuple(src)]
    return out


AXES = ((0, 2), (1, 1), (2, 0))  # (axis id used in the hash, numpy axis) for x, y, z


def _finish(
    name, shape, types, frac, theta, phi_free, noise_amp, gz, seed, recenter
) -> Problem:
    """Common tail: fluxes, operator weights and b from types, open fractions and theta.

    ``frac[a]``: open fraction of the +a face (float64, multiples of 1/4); ``theta[a]``:
    ghost-fluid fraction for a fluid-air face (float64, used as frac/theta), or None.
    """
    cell = _cell(shape)
    w_out, f_out = [], []
    for (aid, ax_np), fr, th in zip(AXES, frac, theta):
        nb = _shift(types, ax_np, SOLID)
        here = types
        solid = (here == SOLID) | (nb == SOLID)
        ff = (here == FLUID) & (nb == FLUID)
        fa = ((here == FLUID) & (nb == AIR)) | ((here == AIR) & (nb == FLUID))
        live = ~solid & (ff | fa)
        u = noise_amp * _noise(seed, cell, aid)
        if aid == 2:
            u = u + gz
        flux = np.where(live, fr * u, 0.0)
        w = np.where(ff, fr, 0.0)
        w = np.where(fa, fr / th if th is not None else fr, w)
        w = np.where(live, w, 0.0)
        w_out.append(w.astype(np.float32))
        f_out.append(flux.astype(np.float32))
    # b = -div F, summed x+, x-, y+, y-, z+, z- in float64 from the float32 fluxes
    s = np.zeros(shape, np.float64)
    for (_aid, ax_np), f in zip(AXES, f_out):
        f64 = f.astype(np.float64)
        s = s + f64
        s = s - _unshift(f64, ax_np, 0.0)
    b = np.where(types == FLUID, -s, 0.0).astype(np.float32)
    return Problem(
        name, shape, types.astype(np.uint32), tuple(w_out), tuple(f_out), b, recenter
    )


def box(nx: int, ny: int, nz: int, seed: int = 1) -> Problem:
    """Closed box, all fluid: pure Neumann (recentered)."""
    shape = (nz, ny, nx)
    types = np.full(shape, FLUID, np.uint32)
    one = np.ones(shape)
    return _finish(
        f"box-{nx}x{ny}x{nz}",
        shape,
        types,
        (one, one, one),
        (None, None, None),
        None,
        1.0,
        0.0,
        seed,
        True,
    )


def _corners_outside(i, j, k, axis, spheres):
    """Count of the 4 corners of the +axis face of cell (i,j,k) outside every sphere (doubled coords)."""
    count = np.zeros(i.shape, np.int64)
    for a in (0, 1):
        for c in (0, 1):
            if axis == 0:
                X, Y, Z = 2 * i + 2, 2 * j + 2 * a, 2 * k + 2 * c
            elif axis == 1:
                X, Y, Z = 2 * i + 2 * a, 2 * j + 2, 2 * k + 2 * c
            else:
                X, Y, Z = 2 * i + 2 * a, 2 * j + 2 * c, 2 * k + 2
            out = np.ones(i.shape, bool)
            for cx, cy, cz, r in spheres:
                out &= (X - cx) ** 2 + (Y - cy) ** 2 + (Z - cz) ** 2 >= r * r
            count += out
    return count


def obstacle_spheres(n: int):
    """(cx, cy, cz, r) in doubled cell coordinates (cell centre = 2 i + 1)."""
    e = n // 8
    return [
        (6 * e, 4 * e, 6 * e, 2 * e),
        (11 * e, 11 * e, 5 * e + 1, 3 * e // 2),
        (4 * e + 1, 12 * e, 12 * e, e),
    ]


def obstacles(n: int, seed: int = 2) -> Problem:
    """Closed n^3 box with three spheres (cut-face fractions), a shelf with a gap and a fin. Pure Neumann."""
    assert n % 8 == 0
    shape = (n, n, n)
    i, j, k = _grid(shape)
    spheres = obstacle_spheres(n)
    inside = np.zeros(shape, bool)
    for cx, cy, cz, r in spheres:
        inside |= (2 * i + 1 - cx) ** 2 + (2 * j + 1 - cy) ** 2 + (
            2 * k + 1 - cz
        ) ** 2 < r * r
    e = n // 8
    shelf = (k >= 4 * e) & (k < 4 * e + 2) & (i < 6 * e)
    fin = (i >= 5 * e) & (i < 5 * e + 2) & (j < 6 * e) & (k < 4 * e)
    types = np.where(inside | shelf | fin, SOLID, FLUID).astype(np.uint32)
    frac = tuple(
        _corners_outside(i, j, k, a, spheres).astype(np.float64) / 4.0
        for a in (0, 1, 2)
    )
    return _finish(
        f"obstacles-{n}",
        shape,
        types,
        frac,
        (None, None, None),
        None,
        1.0,
        0.0,
        seed,
        True,
    )


def _smoothstep01(u):
    u = np.minimum(np.maximum(u, 0.0), 1.0)
    return u * u * (3.0 - 2.0 * u)


def _ghost_theta(phi: np.ndarray, types: np.ndarray, ax_np: int) -> np.ndarray:
    """theta for the +axis face of each cell where one side is fluid (phi > 0) and the other air."""
    phn = _shift(phi, ax_np, -1.0)
    here_f = types == FLUID
    # fluid side phi_f > 0, air side phi_a <= 0: theta = phi_f / (phi_f - phi_a)
    pf = np.where(here_f, phi, phn)
    pa = np.where(here_f, phn, phi)
    den = pf - pa
    th = np.where(den > 0, pf / np.where(den > 0, den, 1.0), 1.0)
    return np.minimum(np.maximum(th, THETA_MIN), 1.0)


def dambreak(nx: int, ny: int, nz: int, seed: int = 3) -> Problem:
    """Wave Tank dam break: a collapsing column over a shallow pool, ghost-fluid free surface."""
    shape = (nz, ny, nx)
    i, j, k = _grid(shape)
    x = i + 0.5
    t = (j + 0.5) / ny
    zc = k + 0.5
    h0 = 0.15 * nz
    hcol = 0.8 * nz
    front = 0.35 * nx + 0.1 * nx * (4.0 * t * (1.0 - t))
    u = (front - x) / (0.15 * nx) + 0.5
    h = h0 + (hcol - h0) * _smoothstep01(u)
    phi = h - zc
    types = np.where(phi > 0, FLUID, AIR).astype(np.uint32)
    one = np.ones(shape)
    theta = tuple(_ghost_theta(phi, types, ax_np) for _aid, ax_np in AXES)
    return _finish(
        f"dambreak-{nx}x{ny}x{nz}",
        shape,
        types,
        (one, one, one),
        theta,
        phi,
        0.25,
        -1.0,
        seed,
        False,
    )


def sheets(nx: int, ny: int, nz: int, seed: int = 4) -> Problem:
    """Hard case: a shallow pool, one-cell sheets (one perforated, one a staircase of strips) and
    single-cell / 2x2x2 droplets in air. Fluid-air faces off the pool get random theta in [1/16, 1]."""
    shape = (nz, ny, nx)
    i, j, k = _grid(shape)
    cell = _cell(shape)
    zc = k + 0.5
    phi = 0.15 * nz - zc
    pool = phi > 0
    s1 = (
        (k == (55 * nz) // 100)
        & (i >= nx // 5)
        & (i < (4 * nx) // 5)
        & (j >= ny // 5)
        & (j < (4 * ny) // 5)
    )
    holes = (hash3(np.uint32(seed), cell, np.uint32(5)) >> np.uint32(8)) < np.uint32(
        int(0.3 * (1 << 24))
    )
    s2 = (
        (k == (7 * nz) // 10)
        & (i >= nx // 8)
        & (i < (7 * nx) // 8)
        & (j >= ny // 4)
        & (j < (3 * ny) // 4)
        & ~holes
    )
    s3 = (
        (i >= nx // 2)
        & (i < (7 * nx) // 8)
        & (k == nz // 4 + (i - nx // 2) // 4)
        & (j >= ny // 8)
        & (j < (7 * ny) // 8)
    )
    hd = hash3(np.uint32(seed), cell, np.uint32(6))
    seed_drop = (
        ((hd >> np.uint32(8)) < np.uint32(int(0.004 * (1 << 24))))
        & (zc > 0.2 * nz)
        & (k < nz - 2)
        & (i < nx - 2)
        & (j < ny - 2)
    )
    big = (hd & np.uint32(1)) == 1
    drops = seed_drop.copy()
    # a 2x2x2 droplet grows from a seed cell with the low hash bit set
    grow = seed_drop & big
    for di in (0, 1):
        for dj in (0, 1):
            for dk in (0, 1):
                if di == dj == dk == 0:
                    continue
                g = np.zeros(shape, bool)
                g[dk:, dj:, di:] = grow[: nz - dk, : ny - dj, : nx - di]
                drops |= g
    fluid = pool | s1 | s2 | s3 | drops
    types = np.where(fluid, FLUID, AIR).astype(np.uint32)
    one = np.ones(shape)
    theta = []
    for aid, ax_np in AXES:
        th_pool = _ghost_theta(phi, types, ax_np)
        nb_pool = _shift(pool, ax_np, False)
        rnd = (
            (hash3(np.uint32(seed), cell, np.uint32(10 + aid)) & np.uint32(15)).astype(
                np.float64
            )
            + 1.0
        ) / 16.0
        theta.append(np.where(pool | nb_pool, th_pool, rnd))
    return _finish(
        f"sheets-{nx}x{ny}x{nz}",
        shape,
        types,
        (one, one, one),
        tuple(theta),
        phi,
        0.25,
        -1.0,
        seed,
        False,
    )


CASES = {
    "box": box,
    "obstacles": obstacles,
    "dambreak": dambreak,
    "sheets": sheets,
}


def make(name: str) -> Problem:
    """``box-64``, ``box-96x32x32``, ``obstacles-128``, ``dambreak-192x64x64``, ``sheets-192x64x64``."""
    kind, size = name.split("-", 1)
    dims = [int(s) for s in size.split("x")]
    if kind == "obstacles":
        return obstacles(dims[0])
    if len(dims) == 1:
        dims = dims * 3
    return CASES[kind](*dims)
