import { describe, expect, it } from "vitest";
import { coarseSchedule, fullGrid, poissonDispatchCounts, poissonLevels, smoothGrid } from "./poisson.js";
import { makeProblem, problemBytes } from "./poisson-problems.js";
import box32 from "../../../packages/poisson-uaamg/goldens/box-32.json";
import obstacles32 from "../../../packages/poisson-uaamg/goldens/obstacles-32.json";
import dambreak from "../../../packages/poisson-uaamg/goldens/dambreak-48x16x16.json";
import sheets from "../../../packages/poisson-uaamg/goldens/sheets-64x32x32.json";

async function sha256(parts: Uint8Array[]): Promise<string> {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.byteLength;
  }
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const GOLDENS = [box32, obstacles32, dambreak, sheets];

describe("poisson problems mirror the f64 reference bit for bit", () => {
  for (const g of GOLDENS) {
    it(`${g.case}: same input digest, fluid count and levels`, async () => {
      const p = makeProblem(g.case);
      expect(await sha256(problemBytes(p))).toBe(g.input_sha256);
      expect(p.recenter).toBe(g.recenter);
      // the reference's shapes are (nz, ny, nx)
      const levels = poissonLevels(p.dims).map((d) => [d[2], d[1], d[0]]);
      expect(levels).toEqual(g.levels_zyx);
    });
  }
  it("a non-cubic box with odd dims", async () => {
    // python -m poisson_uaamg: make("box-12x10x9").digest()
    expect(await sha256(problemBytes(makeProblem("box-12x10x9")))).toBe("190501e28db5b62f7bbb7ad00efe84837fdc71e57454c1e85fdfd6e0c60d6e65");
  });
  it("Wave Tank's free-surface case at full size", async () => {
    expect(await sha256(problemBytes(makeProblem("dambreak-192x64x64")))).toBe("369a3bbe3a10e0628e5152cd304492592ec1e19399157493a9a392d6c5aa1801");
  });
});

describe("poissonLevels", () => {
  it("halves while the coarsest's smallest dimension stays >= 8", () => {
    expect(poissonLevels([64, 64, 64])).toEqual([[64, 64, 64], [32, 32, 32], [16, 16, 16], [8, 8, 8]]);
    expect(poissonLevels([192, 64, 64]).at(-1)).toEqual([24, 8, 8]);
    expect(poissonLevels([128, 48, 48]).at(-1)).toEqual([32, 12, 12]);
    expect(poissonLevels([256, 256, 256])).toHaveLength(6);
    expect(poissonLevels([12, 10, 9])).toEqual([[12, 10, 9]]);
    expect(poissonLevels([9, 9, 9], 4)).toEqual([[9, 9, 9], [5, 5, 5]]);
  });
});

describe("schedules and dispatch shapes", () => {
  it("the coarsest level runs a red-first, red-last palindrome", () => {
    const s = coarseSchedule(10);
    expect(s).toHaveLength(19);
    expect(s).toEqual([...s].reverse());
    expect(s[0]).toBe(0);
  });
  it("grids cover every cell", () => {
    expect(fullGrid([192, 64, 64])).toEqual([6, 16, 32]);
    expect(smoothGrid([192, 64, 64])).toEqual([6, 16, 16]);
    expect(smoothGrid([9, 3, 3])).toEqual([1, 1, 1]);
  });
  it("counts dispatches", () => {
    // 128^3: 5 levels -> 4 * 5 + 19 = 39 per V-cycle; 7 more per CG iteration
    const c = poissonDispatchCounts(5, 10, 10);
    expect(c.vcycle).toBe(39);
    expect(c.perIteration).toBe(46);
    expect(c.solve).toBe(39 + 5 + 10 * 46);
    // the fused coarsest level: one dispatch instead of 19
    expect(poissonDispatchCounts(5, 10, 10, false, false, true).vcycle).toBe(21);
    // the fused down-stroke: one dispatch per level instead of three
    expect(poissonDispatchCounts(5, 10, 10, false, false, false, true).vcycle).toBe(31);
  });
});
