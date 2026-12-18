// Canonical Poisson test problems — a bit-exact mirror of
// packages/poisson-uaamg/poisson_uaamg/problems.py (fixtures for the solver's tests and the
// spike benchmark, not used by sims). Integer tests and float64 +, −, ×, ÷ in the
// reference's order, rounded once to float32; no transcendentals. The input digest
// (sha256 over types, wx, wy, wz, b) must equal the reference's.

import { CELL_AIR as AIR, CELL_FLUID as FLUID, CELL_SOLID as SOLID } from "./poisson.js";

// lowbias32, as WGSL bp/hash and @bp/runtime hash3 (kept local: @bp/gpu does not depend on runtime)
function mix32(x0: number): number {
  let x = x0 >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

export function hash3(a: number, b: number, c: number): number {
  return mix32((a ^ mix32((b ^ mix32(c >>> 0)) >>> 0)) >>> 0);
}

export const THETA_MIN = 0.02;

export interface PoissonProblem {
  name: string;
  /** [nx, ny, nz] */
  dims: [number, number, number];
  types: Uint32Array;
  wx: Float32Array;
  wy: Float32Array;
  wz: Float32Array;
  /** pre-projection face flux, +x/+y/+z face of each cell */
  fx: Float32Array;
  fy: Float32Array;
  fz: Float32Array;
  b: Float32Array;
  recenter: boolean;
}

type Cell = (i: number, j: number, k: number) => number;

function noise(seed: number, cell: number, axis: number): number {
  return ((hash3(seed, cell, axis) >>> 12) / 1048576.0) * 2.0 - 1.0;
}

interface Spec {
  name: string;
  dims: [number, number, number];
  types: Uint32Array;
  /** open fraction of the +axis face (axis 0, 1, 2) */
  frac: (axis: number, i: number, j: number, k: number) => number;
  /** theta of a fluid–air +axis face, or null (plain Dirichlet) */
  theta: ((axis: number, i: number, j: number, k: number) => number) | null;
  noiseAmp: number;
  gz: number;
  seed: number;
  recenter: boolean;
}

function finish(s: Spec): PoissonProblem {
  const [nx, ny, nz] = s.dims;
  const n = nx * ny * nz;
  const t = s.types;
  const w = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const f = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const stride = [1, nx, nx * ny];
  const extent = [nx, ny, nz];
  for (let k = 0; k < nz; k += 1) {
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const c = i + nx * (j + ny * k);
        const ijk = [i, j, k];
        for (let a = 0; a < 3; a += 1) {
          const nbIn = ijk[a]! + 1 < extent[a]!;
          const here = t[c]!;
          const nb = nbIn ? t[c + stride[a]!]! : SOLID;
          if (here === SOLID || nb === SOLID) continue;
          const ff = here === FLUID && nb === FLUID;
          const fa = (here === FLUID && nb === AIR) || (here === AIR && nb === FLUID);
          if (!ff && !fa) continue;
          const fr = s.frac(a, i, j, k);
          let u = s.noiseAmp * noise(s.seed, c, a);
          if (a === 2) u = u + s.gz;
          f[a]![c] = fr * u;
          w[a]![c] = ff ? fr : s.theta ? fr / s.theta(a, i, j, k) : fr;
        }
      }
    }
  }
  const b = new Float32Array(n);
  for (let k = 0; k < nz; k += 1) {
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const c = i + nx * (j + ny * k);
        if (t[c] !== FLUID) continue;
        const ijk = [i, j, k];
        let acc = 0.0;
        for (let a = 0; a < 3; a += 1) {
          acc = acc + f[a]![c]!;
          acc = acc - (ijk[a]! > 0 ? f[a]![c - stride[a]!]! : 0.0);
        }
        b[c] = -acc;
      }
    }
  }
  return { name: s.name, dims: s.dims, types: t, wx: w[0]!, wy: w[1]!, wz: w[2]!, fx: f[0]!, fy: f[1]!, fz: f[2]!, b, recenter: s.recenter };
}

function fill(dims: [number, number, number], fn: (i: number, j: number, k: number, c: number) => number): Uint32Array {
  const [nx, ny, nz] = dims;
  const out = new Uint32Array(nx * ny * nz);
  for (let k = 0; k < nz; k += 1) for (let j = 0; j < ny; j += 1) for (let i = 0; i < nx; i += 1) {
    const c = i + nx * (j + ny * k);
    out[c] = fn(i, j, k, c);
  }
  return out;
}

export function boxProblem(nx: number, ny: number, nz: number, seed = 1): PoissonProblem {
  const dims: [number, number, number] = [nx, ny, nz];
  return finish({ name: `box-${nx}x${ny}x${nz}`, dims, types: fill(dims, () => FLUID), frac: () => 1.0, theta: null, noiseAmp: 1.0, gz: 0.0, seed, recenter: true });
}

export function obstacleSpheres(n: number): [number, number, number, number][] {
  const e = Math.floor(n / 8);
  return [
    [6 * e, 4 * e, 6 * e, 2 * e],
    [11 * e, 11 * e, 5 * e + 1, Math.floor((3 * e) / 2)],
    [4 * e + 1, 12 * e, 12 * e, e],
  ];
}

export function obstaclesProblem(n: number, seed = 2): PoissonProblem {
  if (n % 8 !== 0) throw new Error("obstacles: n must be a multiple of 8");
  const dims: [number, number, number] = [n, n, n];
  const spheres = obstacleSpheres(n);
  const e = n / 8;
  const types = fill(dims, (i, j, k) => {
    let inside = false;
    for (const [cx, cy, cz, r] of spheres) {
      if ((2 * i + 1 - cx) ** 2 + (2 * j + 1 - cy) ** 2 + (2 * k + 1 - cz) ** 2 < r * r) inside = true;
    }
    const shelf = k >= 4 * e && k < 4 * e + 2 && i < 6 * e;
    const fin = i >= 5 * e && i < 5 * e + 2 && j < 6 * e && k < 4 * e;
    return inside || shelf || fin ? SOLID : FLUID;
  });
  const frac = (axis: number, i: number, j: number, k: number): number => {
    let count = 0;
    for (const a of [0, 1]) for (const c of [0, 1]) {
      const X = axis === 0 ? 2 * i + 2 : 2 * i + 2 * a;
      const Y = axis === 0 ? 2 * j + 2 * a : axis === 1 ? 2 * j + 2 : 2 * j + 2 * c;
      const Z = axis === 2 ? 2 * k + 2 : 2 * k + 2 * c;
      let out = true;
      for (const [cx, cy, cz, r] of spheres) if ((X - cx) ** 2 + (Y - cy) ** 2 + (Z - cz) ** 2 < r * r) out = false;
      if (out) count += 1;
    }
    return count / 4.0;
  };
  return finish({ name: `obstacles-${n}`, dims, types, frac, theta: null, noiseAmp: 1.0, gz: 0.0, seed, recenter: true });
}

function smoothstep01(u: number): number {
  const v = Math.min(Math.max(u, 0.0), 1.0);
  return v * v * (3.0 - 2.0 * v);
}

/** theta of the +axis face from a level set phi (fluid where phi > 0), clamped to [THETA_MIN, 1]. */
function ghostTheta(phi: Float64Array, types: Uint32Array, dims: [number, number, number]) {
  const [nx, ny] = dims;
  const stride = [1, nx, nx * ny];
  const extent = dims;
  return (axis: number, i: number, j: number, k: number): number => {
    const c = i + nx * (j + ny * k);
    const ijk = [i, j, k];
    const phn = ijk[axis]! + 1 < extent[axis]! ? phi[c + stride[axis]!]! : -1.0;
    const here = types[c] === FLUID;
    const pf = here ? phi[c]! : phn;
    const pa = here ? phn : phi[c]!;
    const den = pf - pa;
    const th = den > 0 ? pf / den : 1.0;
    return Math.min(Math.max(th, THETA_MIN), 1.0);
  };
}

export function dambreakProblem(nx: number, ny: number, nz: number, seed = 3): PoissonProblem {
  const dims: [number, number, number] = [nx, ny, nz];
  const phi = new Float64Array(nx * ny * nz);
  const types = fill(dims, (i, j, k, c) => {
    const x = i + 0.5;
    const t = (j + 0.5) / ny;
    const zc = k + 0.5;
    const h0 = 0.15 * nz;
    const hcol = 0.8 * nz;
    const front = 0.35 * nx + 0.1 * nx * (4.0 * t * (1.0 - t));
    const u = (front - x) / (0.15 * nx) + 0.5;
    const h = h0 + (hcol - h0) * smoothstep01(u);
    phi[c] = h - zc;
    return phi[c]! > 0 ? FLUID : AIR;
  });
  return finish({
    name: `dambreak-${nx}x${ny}x${nz}`, dims, types, frac: () => 1.0, theta: ghostTheta(phi, types, dims), noiseAmp: 0.25, gz: -1.0, seed, recenter: false,
  });
}

export function sheetsProblem(nx: number, ny: number, nz: number, seed = 4): PoissonProblem {
  const dims: [number, number, number] = [nx, ny, nz];
  const n = nx * ny * nz;
  const at: Cell = (i, j, k) => i + nx * (j + ny * k);
  const phi = new Float64Array(n);
  const pool = new Uint8Array(n);
  const seedDrop = new Uint8Array(n);
  const holesCut = Math.trunc(0.3 * (1 << 24));
  const dropCut = Math.trunc(0.004 * (1 << 24));
  const fluid = new Uint8Array(n);
  for (let k = 0; k < nz; k += 1) for (let j = 0; j < ny; j += 1) for (let i = 0; i < nx; i += 1) {
    const c = at(i, j, k);
    const zc = k + 0.5;
    phi[c] = 0.15 * nz - zc;
    pool[c] = phi[c]! > 0 ? 1 : 0;
    const s1 = k === Math.floor((55 * nz) / 100) && i >= Math.floor(nx / 5) && i < Math.floor((4 * nx) / 5) && j >= Math.floor(ny / 5) && j < Math.floor((4 * ny) / 5);
    const holes = hash3(seed, c, 5) >>> 8 < holesCut;
    const s2 = k === Math.floor((7 * nz) / 10) && i >= Math.floor(nx / 8) && i < Math.floor((7 * nx) / 8) && j >= Math.floor(ny / 4) && j < Math.floor((3 * ny) / 4) && !holes;
    const s3 = i >= Math.floor(nx / 2) && i < Math.floor((7 * nx) / 8) && k === Math.floor(nz / 4) + Math.floor((i - Math.floor(nx / 2)) / 4) && j >= Math.floor(ny / 8) && j < Math.floor((7 * ny) / 8);
    const hd = hash3(seed, c, 6);
    seedDrop[c] = hd >>> 8 < dropCut && zc > 0.2 * nz && k < nz - 2 && i < nx - 2 && j < ny - 2 ? ((hd & 1) === 1 ? 2 : 1) : 0;
    fluid[c] = pool[c]! || s1 || s2 || s3 ? 1 : 0;
  }
  for (let k = 0; k < nz; k += 1) for (let j = 0; j < ny; j += 1) for (let i = 0; i < nx; i += 1) {
    const sd = seedDrop[at(i, j, k)]!;
    if (sd === 0) continue;
    fluid[at(i, j, k)] = 1;
    if (sd === 2) for (const dk of [0, 1]) for (const dj of [0, 1]) for (const di of [0, 1]) fluid[at(i + di, j + dj, k + dk)] = 1;
  }
  const types = fill(dims, (_i, _j, _k, c) => (fluid[c] ? FLUID : AIR));
  const pt = ghostTheta(phi, types, dims);
  const stride = [1, nx, nx * ny];
  const extent = [nx, ny, nz];
  const theta = (axis: number, i: number, j: number, k: number): number => {
    const c = at(i, j, k);
    const ijk = [i, j, k];
    const nbPool = ijk[axis]! + 1 < extent[axis]! ? pool[c + stride[axis]!]! : 0;
    if (pool[c] || nbPool) return pt(axis, i, j, k);
    return ((hash3(seed, c, 10 + axis) & 15) + 1.0) / 16.0;
  };
  return finish({ name: `sheets-${nx}x${ny}x${nz}`, dims, types, frac: () => 1.0, theta, noiseAmp: 0.25, gz: -1.0, seed, recenter: false });
}

/** `box-64`, `box-96x32x32`, `obstacles-128`, `dambreak-192x64x64`, `sheets-192x64x64`. */
export function makeProblem(name: string): PoissonProblem {
  const [kind, size] = name.split("-", 2) as [string, string];
  const d = size.split("x").map(Number);
  if (kind === "obstacles") return obstaclesProblem(d[0]!);
  const [nx, ny, nz] = d.length === 1 ? [d[0]!, d[0]!, d[0]!] : (d as [number, number, number]);
  if (kind === "box") return boxProblem(nx, ny, nz);
  if (kind === "dambreak") return dambreakProblem(nx, ny, nz);
  if (kind === "sheets") return sheetsProblem(nx, ny, nz);
  throw new Error(`unknown problem ${name}`);
}

/** The bytes the reference digests: types (u32), wx, wy, wz, b (f32), little-endian. */
export function problemBytes(p: PoissonProblem): Uint8Array[] {
  return [p.types, p.wx, p.wy, p.wz, p.b].map((a) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
}
