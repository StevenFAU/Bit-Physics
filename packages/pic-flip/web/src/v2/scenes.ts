// Wave Tank's scenes (09-pic-flip.md, "Scenes"). M0 builds two flume scenes
// on the shipped kernels and the shared pressure solver: Dam Break (a column
// of water at the far end of the flume collapses down it over a shallow pool —
// the moving free surface the pressure solve is measured on) and Still Water
// (the hydrostatic null test). The Flume with its paddle and beach, Ripple
// Tank, Harbour, Rogue Wave and Spinning Bucket land with M1–M3.

import type { Tier } from "@bp/gpu";
import { mulberry32 } from "../presets.js";
import type { Dims } from "./model/tank.js";

export type SceneId = "dam" | "still";

/** A box of water as fractions of the flume's interior (x along the flume, y across, z up). */
export interface Block {
  min: [number, number, number];
  max: [number, number, number];
}

export interface SceneDef {
  id: SceneId;
  title: string;
  prompt: string;
  eyebrow: string;
  blocks: Block[];
  camera: { yaw: number; pitch: number; distance: number };
}

export const EYEBROW = "09 / WAVE TANK";

export const SCENES: readonly SceneDef[] = [
  {
    id: "dam",
    title: "Dam Break",
    prompt: "A wall of water lets go down the flume. Drag to look around.",
    eyebrow: EYEBROW,
    blocks: [
      { min: [0, 0, 0], max: [0.28, 1, 0.55] },
      { min: [0.28, 0, 0], max: [1, 1, 0.1] },
    ],
    camera: { yaw: 0.55, pitch: 0.32, distance: 1.25 },
  },
  {
    id: "still",
    title: "Still Water",
    prompt: "Water at rest should stay at rest. Open Prove to measure the pressure solve.",
    eyebrow: `${EYEBROW} · LEARN`,
    blocks: [{ min: [0, 0, 0], max: [1, 1, 0.3] }],
    camera: { yaw: 0.55, pitch: 0.28, distance: 1.25 },
  },
];

export function sceneById(id: string): SceneDef {
  return SCENES.find((s) => s.id === id) ?? SCENES[0]!;
}

/** Flume grids per tier (09-pic-flip.md, "Performance targets"): x along the flume, z up. */
export const GRIDS: Record<Tier, Dims> = {
  T3: [192, 64, 64],
  T2: [128, 48, 48],
  T1: [96, 32, 32],
};

/** Solid cells on each face of the grid (v1's live n_wall). */
export const N_WALL = 2;

/** Cell size: the flume is 1 m tall (wall to wall), whatever the tier. */
export function cellSize(dims: Dims): number {
  return 1 / dims[2];
}

/**
 * Lattice-fill the scene's blocks: 2 particles per cell axis (spacing dx/2, 8
 * per cell — v1's seeding) with seeded jitter of 0.2 × spacing, clamped into
 * the interior box [n_wall dx, (n − 1 − n_wall) dx] (v1 seedScene, presets.ts).
 */
export function seedTank(scene: SceneDef, dims: Dims, seed: number): { positions: Float32Array; n: number } {
  const { ranges, spacing, lo, hi, axis, count } = lattice(scene, dims);
  const rng = mulberry32(0x9e3779b9 ^ seed);
  const out = new Float32Array(count * 3);
  let o = 0;
  for (const r of ranges) {
    const xs = axis(r.min[0]!, r.max[0]!);
    const ys = axis(r.min[1]!, r.max[1]!);
    const zs = axis(r.min[2]!, r.max[2]!);
    for (const x of xs) {
      for (const y of ys) {
        for (const z of zs) {
          const jx = (rng() * 2 - 1) * 0.2 * spacing;
          const jy = (rng() * 2 - 1) * 0.2 * spacing;
          const jz = (rng() * 2 - 1) * 0.2 * spacing;
          out[o++] = Math.min(Math.max(x + jx, lo), hi[0]);
          out[o++] = Math.min(Math.max(y + jy, lo), hi[1]);
          out[o++] = Math.min(Math.max(z + jz, lo), hi[2]);
        }
      }
    }
  }
  return { positions: out, n: count };
}

function lattice(scene: SceneDef, dims: Dims) {
  const dx = cellSize(dims);
  const lo = N_WALL * dx;
  const hi = dims.map((n) => (n - 1 - N_WALL) * dx) as [number, number, number];
  const spacing = 0.5 * dx;
  const ranges = scene.blocks.map((b) => {
    const min = b.min.map((v, a) => lo + v * (hi[a]! - lo));
    const max = b.max.map((v, a) => lo + v * (hi[a]! - lo));
    return { min, max };
  });
  const axis = (a: number, b: number): number[] => {
    const out: number[] = [];
    for (let x = a + 0.5 * spacing; x < b; x += spacing) out.push(x);
    return out;
  };
  let count = 0;
  for (const r of ranges) count += axis(r.min[0]!, r.max[0]!).length * axis(r.min[1]!, r.max[1]!).length * axis(r.min[2]!, r.max[2]!).length;
  return { ranges, spacing, lo, hi, axis, count };
}

/** Particles a scene seeds at a tier (sizes the buffers). */
export function sceneParticles(scene: SceneDef, dims: Dims): number {
  return lattice(scene, dims).count;
}
