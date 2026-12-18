# poisson-uaamg — f64 reference for the shared 3D pressure solver

Rebuild v2's Wave Tank (`docs/planning/rebuild-v2/09-pic-flip.md`) and Plume
(`docs/planning/rebuild-v2/11-eulerian-smoke.md`) share one pressure solver: matrix-free
unsmoothed-aggregation algebraic multigrid as a preconditioner for conjugate gradients
(UAAMG-PCG), after Sun et al., *Leapfrog Flow Maps*, SIGGRAPH 2025, section 5. This package
is its float64 NumPy reference; the WebGPU port is `web/gpu/src/poisson.ts`. The spike that
measured both is `docs/planning/rebuild-v2/poisson-solver-spike.md`.

- `poisson_uaamg/operator.py` — the 7-point variable-coefficient operator assembled from
  cell types (air = Dirichlet, fluid, solid = Neumann) and per-face weights (open fractions;
  `frac / theta` on a ghost-fluid free-surface face); 8-to-1 aggregation, piecewise-constant
  prolongation, Galerkin coarse operators `R A P` (still 7-point).
- `poisson_uaamg/solver.py` — the V-cycle (one red-black Gauss–Seidel pre-smooth red→black
  from a zero guess, the adjoint post-smooth black→red, a palindromic 2n − 1 half-sweep
  coarsest solve, correction scaled by 2), PCG with a fixed iteration count and optional
  recentering for pure-Neumann problems; Jacobi / red-black GS / SOR baselines.
- `poisson_uaamg/problems.py` — the canonical problems (closed box, box with obstacles,
  dam break with a ghost-fluid free surface, thin sheets and droplets), defined with integer
  tests and float64 arithmetic so the TypeScript mirror `web/gpu/src/poisson-problems.ts`
  builds byte-identical inputs (checked by sha256 in `web/gpu/src/poisson.test.ts`).
- `goldens/*.json` — committed f64 results (hierarchy, residual history, probe values) for a
  Neumann box, a box with obstacles, a free surface and the sheets/droplets case.

```bash
# tests (from the repo root; in a worktree add PYTHONPATH=packages/poisson-uaamg)
uv run --no-sync python -m pytest packages/poisson-uaamg/tests
# rewrite the goldens (only when the algorithm changes on purpose)
uv run --no-sync python -m poisson_uaamg goldens
# f64 runs for the GPU comparison, then the comparison itself
uv run --no-sync python -m poisson_uaamg reference OUT box-128 dambreak-192x64x64 --iters 40 --keep 10,12
uv run --no-sync python -m poisson_uaamg.compare OUT GPU_OUT
```

The ground truth the tests check against is independent of this code: SciPy sparse
assembly of `Pᵀ A P` for every coarse level, `spsolve` (with a bordered system for the
Neumann null space) for the converged solution, and the preconditioner's symmetry and
positive definiteness as a dense matrix on small grids.
