# Pressure solver spike — matrix-free UAAMG-PCG on WebGPU

*Spike for Wave Tank (`docs/planning/rebuild-v2/09-pic-flip.md`) and Plume
(`docs/planning/rebuild-v2/11-eulerian-smoke.md`), 2026-12-17. Measured on one desktop GPU;
read "What is not measured" before planning around these numbers.*

## Decision

**GO.** One shared solver serves both sims: unsmoothed-aggregation multigrid as a
preconditioner for CG (UAAMG-PCG, after Sun et al., *Leapfrog Flow Maps*, SIGGRAPH 2025,
section 5), matrix-free, f32, with a fixed iteration count and no readback in the loop.

- **Wave Tank: ship K = 12.** At T3 (192×64×64), one solve takes 2.29 ms GPU, and
  rebuilding the hierarchy every step adds 0.22 ms. That gives a relative residual of about
  6e-5 (dam break) and post-projection divergence of 1.1e-4 of the input. The shipped solver
  (red-black SOR, ω = 1.9, 40 iterations) leaves 0.89 on the same problem. Even 1000 SOR
  sweeps only reach 1.8e-4.
- **Plume: ship K = 10.** A solve takes 7.08 ms at 128³, 2.87 ms at 96³ and 1.46 ms at
  64³. That gives a relative residual of 2e-6 (closed box) to 6e-5 (box with obstacles).
  **T3 128³ fits only with the sim at 30 Hz** (the plan already allows this). T2 96³ fits at
  60 Hz. Drop Jacobi as the T1 fallback: at 64³, UAAMG-PCG takes 1.46 ms; the same time
  buys about 220 Jacobi sweeps, which only reach 1e-2.
- **Ship plain kernels.** Two fused variants were built and give convergence identical to
  the plain path:
  - a tiled kernel that does pre-smooth, residual and restriction in one dispatch;
  - a single-workgroup coarsest solve.

  On this GPU they were **slower**, or equal within 2% at 128³. They stay as opt-in
  options, off by default.
- **f32 is enough.** Up to its floor, f32 needs the same iteration counts as f64.
  - **Closed boxes and boxes with obstacles:** the floor is 1.4–1.9e-7, so K = 12 is
    nowhere near it.
  - **Free surfaces:** the floor is 0.8–3e-5 (relative true residual), reached at K = 12–14.
    Running Wave Tank past K = 13 buys nothing in f32.
- **Re-measured on the running water in Wave Tank M0** (2026-12-18, "On the running liquid"
  below). Warm-started K = 12 holds at T2 and T1. At T3 it leaves up to 2.1e-4 in the first
  0.3 s of a dam break, so the page runs K = 15 there (2.64 ms a step). The solver is 6.5% of a
  T3 step: the particle passes, not the pressure, decide Wave Tank's tiers.

Timings are GPU timestamps (medians over 15 reps) on an AMD Radeon RX 6800 XT. The adapter
string is `amd / rdna-2 / 0x73bf / AMD Radeon RX 6800 XT (RADV NAVI21)`, the browser
`HeadlessChrome/158.0.0.0` on Linux, with default limits plus `timestamp-query`.
**No integrated GPU was available**, and no other vendor. A SwiftShader run is reported
only as a software floor.

## What was built

| Piece | Where |
|---|---|
| f64 NumPy reference: operator, aggregation, Galerkin coarse operators, V-cycle, PCG, Jacobi/RBGS/SOR baselines, canonical problems | `packages/poisson-uaamg/` |
| Committed goldens: Neumann box, box with obstacles, ghost-fluid free surface, thin sheets + droplets | `packages/poisson-uaamg/goldens/` |
| Tests against SciPy: `Pᵀ A P`, `spsolve`, preconditioner symmetric positive definite, goldens | `packages/poisson-uaamg/tests/` |
| WebGPU module (`PoissonSolver`), f32, baseline WebGPU only | `web/gpu/src/poisson.ts`, `web/gpu/src/wgsl/poisson-*.wgsl` |
| Byte-identical TS mirror of the canonical problems, digests checked against the goldens | `web/gpu/src/poisson-problems.ts`, `web/gpu/src/poisson.test.ts` |
| Headless benchmark (not a sim page) and GPU-vs-f64 comparison | `web/tools/poisson-bench/`, `packages/poisson-uaamg/poisson_uaamg/compare.py` |

### The algorithm, as built

- **Operator.** A 7-point variable-coefficient Laplacian over a cell-type mask:
  - air (Dirichlet), fluid, or solid (Neumann);
  - per-face weights: open fractions for cut cells and obstacles, and `frac/θ` on a
    ghost-fluid free-surface face (θ clamped at 0.02);
  - stored as four channels per level: the diagonal and three coupling weights (+x, +y, +z).
- **Hierarchy.** 8→1 aggregation with piecewise-constant prolongation.
  - The Galerkin coarse operator `R A P` stays 7-point and is built on the GPU by one
    dispatch per level (plus a fix-up pass).
  - An aggregate whose coarse diagonal falls below 1e-4 of the sum of its children's
    diagonals is dropped; the principal submatrix is unchanged.
  - Coarsening halves each dimension (rounding up) while the coarser level's smallest
    dimension stays ≥ 8.
- **V-cycle.** Symmetric: one red-black Gauss–Seidel half-sweep pair before and after each
  restriction (red→black down, black→red up), and the correction is scaled by 2. The
  coarsest level does 19 half-sweeps in a palindrome (10 sweeps, red first and last). The
  symmetry keeps the preconditioner symmetric positive definite, which the tests check as
  a dense matrix.
- **PCG.**
  - A fixed iteration count with all scalars kept on the GPU (one-workgroup reductions).
    No readback, no early exit.
  - Pure-Neumann problems subtract the residual mean every iteration (the paper's
    "recentering"), which costs one extra dispatch per iteration.
  - Per iteration: 5 dispatches × (levels − 1), plus 19 coarse, plus 7.
  - A K = 12 solve is 466–609 dispatches in one compute pass.
- **WebGPU constraints respected:**
  - at most 8 storage buffers per stage across the pipeline layout;
  - no subgroups and no f16;
  - no integer `%` in stencils;
  - `smooth` and `target` are reserved words in WGSL, so the kernel is named `rb_half`.

## Convergence: f32 GPU against the f64 reference

Iterations to a relative residual (‖r‖/‖b‖, true residual for the GPU). The **rate** is the
mean reduction per iteration down to 1e-4. The **f32 floor** is the smallest relative true
residual the GPU reached in 40 iterations, with the iteration where it got there.

| Case | Cells | Fluid | Levels | f64 → 1e-2/1e-3/1e-4/1e-5/1e-6 | f32 → same | Rate | f32 floor (at K) | GPU busy % before/after |
|---|---|---|---|---|---|---|---|---|
| box-64 | 262,144 | 262,144 | 4 | 3/5/6/9/11 | 3/5/6/9/11 | 0.21 | 1.40e-7 (12) | 11,10 / 34 |
| box-96 | 884,736 | 884,736 | 4 | 3/5/7/10/13 | 3/5/7/10/13 | 0.26 | 1.47e-7 (14) | 7 / 24 |
| box-128 | 2,097,152 | 2,097,152 | 5 | 3/5/7/9/11 | 3/5/7/9/11 | 0.23 | 1.43e-7 (13) | 13,10 / 17 |
| box-256 | 16,777,216 | 16,777,216 | 6 | 3/5/7/9/11 | 3/5/7/9/11 | 0.23 | 1.42e-7 (13) | 11,7 / 67 |
| obstacles-64 | 262,144 | 249,754 | 4 | 3/5/7/13/15 | 3/5/7/13/15 | 0.27 | 1.61e-7 (17) | 7 / 18 |
| obstacles-96 | 884,736 | 853,187 | 4 | 3/5/10/14/17 | 3/5/10/14/17 | 0.39 | 1.93e-7 (25) | 9 / 15 |
| obstacles-128 | 2,097,152 | 2,034,193 | 5 | 3/5/10/13/15 | 3/5/10/13/15 | 0.38 | 1.66e-7 (17) | 7 / 13 |
| dambreak-96×32×32 | 98,304 | 42,114 | 3 | 8/10/12/15/17 | 8/10/12/—/— | 0.45 | 1.39e-5 (14) | 1 / 19 |
| dambreak-128×48×48 | 294,912 | 122,620 | 3 | 9/11/13/14/16 | 9/11/13/—/— | 0.46 | 1.97e-5 (14) | 8 / 20 |
| dambreak-192×64×64 | 786,432 | 332,640 | 4 | 8/10/12/14/16 | 8/10/12/—/— | 0.44 | 3.05e-5 (13) | 2 / 35 |
| sheets-192×64×64 | 786,432 | 144,605 | 4 | 6/7/10/12/14 | 6/7/10/12/— | 0.36 | 7.63e-6 (12) | 9 / 20 |

**Reading the GPU-busy column.** "Before" is the `gpu_busy_percent` samples taken while
waiting for the shared GPU to be idle (≤ 10%). "After" includes this benchmark's own load.
Each run is one headless Chromium on a GPU other sessions share.

**The canonical problems** are defined in `packages/poisson-uaamg/poisson_uaamg/problems.py`.
Integer hashes give the right-hand side and per-face noise, so the f64 and TS builds produce
byte-identical inputs:

- **box:** closed (pure Neumann), recentered, with a noisy divergence.
- **obstacles:** three spheres with fractional face weights, a shelf and a fin.
- **dambreak:** a smoothstep water column over a shallow pool, with a ghost-fluid free
  surface whose θ comes from a signed distance.
- **sheets:** the hard case. It has a pool, a one-cell sheet, a perforated sheet, a
  staircase sheet, and 0.4% of the cells as one-cell or 2³ droplets. Free faces away from
  the pool get random θ.

**The f64 counts are consistent with the paper's.** Sun et al. report 14/15/16 iterations
at 128³/256³/512³ to a relative error of 1e-6. That is a different metric from the residual
used here. A closed box here needs 11–13 iterations to a residual of 1e-6 at every size
from 64³ to 256³, and the same 11 at 128³ and 256³. So the count does not grow with
resolution, as claimed.

**Free surfaces are the hard case.** The ghost-fluid θ makes the operator strongly
anisotropic near the surface. The first two orders of magnitude cost 8 iterations instead
of 3. The rate after that is like the obstacle case.

### GPU solution and divergence against the reference

Each comparison uses the same canonical input and the same K. Neumann cases are compared
after removing the mean. Divergence is measured after projection, as max |A x − b| / max |b|
over fluid cells. For a pressure solve this equals the max |∇·u| left over, relative to
the max before projection.

| Case (worst over K = 6…20) | max \|Δx\| / max \|x\| | rms Δx / rms x | Divergence GPU vs ref at K = 12 |
|---|---|---|---|
| box-64 / 96 / 128 | 3.5e-7 / 4.7e-7 / 6.4e-7 | 2.9e-7 / 3.8e-7 / 6.2e-7 | 4.4e-7 / 4.2e-7 / 5.4e-7 |
| obstacles-64 / 96 / 128 | 8.4e-7 / 5.8e-7 / **2.10e-6** | 1.9e-6 / 6.6e-7 / **4.70e-6** | 3.5e-7 / 4.4e-7 / 4.1e-7 |
| dambreak-96 / 128 / 192 | 7.2e-7 / 5.5e-7 / 9.5e-7 | 2.0e-7 / 2.0e-7 / 5.2e-7 | 2.0e-5 / 2.4e-5 / **4.0e-5** |
| sheets-192 | 8.4e-7 | 2.9e-7 | 1.2e-5 |

Above the f32 floor, the GPU's post-projection divergence equals the reference's to two or
three digits. For example, dambreak-192 at K = 12 gives 1.09e-4 for both, and box-128 at
K = 10 gives 4.05e-6 against 4.04e-6. Below the floor, the GPU's divergence stays at the
floor and the reference's keeps falling. The free-surface "GPU vs ref" column is that floor.

**Proposed tolerance (proposal only, not added to the ledger).** If a sim gates the
solver, compare against the f64 reference at the shipped K on a canonical input:

- **Solution:** max |Δx| / max |x| ≤ 1e-5. The measured worst is 2.10e-6 (obstacles-128),
  0.21 of the budget.
- **Divergence after projection:** |div_gpu − div_ref| ≤ 1e-4 relative to max |b|. The
  measured worst at K ≤ 12 is 4.0e-5 (dambreak-192), 0.40 of the budget. It is set by the
  f32 floor on free surfaces, not by the solver.

New categories enter through an operator decision plus `[defaults.<category>]` in
`tools/testkit/equivalence/tolerance.toml` and a `[budgets.<category>.cross_stack]` cap in
`tools/testkit/equivalence/tolerance-budget.toml`, as `heat-equation` and `lbm-multiphase`
did. That belongs in the M0 of the first sim that gates its pressure solve, measured again
on that sim's own canonical input.

## Timing

GPU medians in ms; 15 reps of each pass, each rep its own submit, after at least 60 ms of
the same work so the GPU leaves its idle clocks. Without that warm-up, a single V-cycle
measured 3–4× slower than inside a solve. The busy readings are as in the convergence
table.

| Case | Build | V-cycle | K6 | K8 | K10 | K12 | K15 | K20 | K12 build + solve | K12 dispatches | Jacobi sweep | RBGS sweep |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| box-64 | 0.121 | 0.103 | 0.92 | 1.19 | 1.46 | 1.72 | 2.12 | 2.80 | 1.75 | 544 | 0.0065 | 0.0153 |
| box-96 | 0.136 | 0.191 | 1.82 | 2.35 | 2.87 | 3.40 | 4.19 | 5.51 | 3.47 | 544 | 0.0195 | 0.0421 |
| box-128 | 0.176 | 0.473 | 4.47 | 5.77 | **7.08** | 8.38 | 10.32 | 13.60 | 8.55 | 609 | 0.0658 | 0.1236 |
| box-256 | 2.694 | 6.822 | — | — | 107.6 | — | — | — | — | — | 1.112 | 2.235 |
| obstacles-64 | 0.104 | 0.102 | 0.92 | 1.19 | 1.46 | 1.73 | 2.13 | 2.79 | 1.76 | 544 | 0.0066 | 0.0150 |
| obstacles-96 | 0.086 | 0.190 | 1.80 | 2.33 | 2.86 | 3.38 | 4.17 | 5.48 | 3.45 | 544 | 0.0194 | 0.0417 |
| obstacles-128 | 0.178 | 0.479 | 4.46 | 5.76 | 7.06 | 8.35 | 10.30 | 13.53 | 8.54 | 609 | 0.0655 | 0.1230 |
| dambreak-96×32×32 | 0.069 | 0.075 | 0.61 | 0.78 | 0.95 | 1.12 | 1.38 | 1.81 | 1.14 | 466 | 0.0026 | 0.0053 |
| dambreak-128×48×48 | 0.101 | 0.100 | 0.92 | 1.18 | 1.45 | 1.71 | 2.11 | 2.77 | 1.74 | 466 | 0.0096 | 0.0191 |
| dambreak-192×64×64 | 0.223 | 0.128 | 1.22 | 1.58 | 1.93 | **2.29** | 2.82 | 3.71 | 2.34 | 531 | 0.0109 | 0.0226 |
| sheets-192×64×64 | 0.191 | 0.125 | 1.20 | 1.55 | 1.90 | 2.25 | 2.77 | 3.65 | 2.31 | 531 | 0.0106 | 0.0208 |

- **Small grids are bound by dispatch count, not by bandwidth.** A solve at
  96×32×32 or 64³ costs about 2.4–3.2 µs per dispatch. The cost of a T1 solve is therefore
  its ~470–540 dispatches. Fewer levels or fewer coarse half-sweeps are the levers there,
  not fusion.
- **128³ costs about 0.65 ms per iteration:** a V-cycle of 0.47 ms plus about 0.18 ms of
  matvec, dots and updates.
- **256³ is 15× the cost of 128³ for 8× the cells.** The likely cause is the cache: a 128³
  array is 8 MB, so what one kernel touches fits the 6800 XT's 128 MB Infinity Cache, and
  at 256³ (64 MB per array) it does not. That is a hypothesis; no counters were read.
  256³ is not a target. Its convergence matches 128³ exactly, which is what the run was
  for.
- **Hierarchy build:**
  - liquid (Wave Tank) rebuilds every step: 0.07 / 0.10 / 0.22 ms at T1 / T2 / T3, which
    is 3–10% of the solve;
  - smoke (Plume) builds once and rebuilds only when obstacles change: 0.18 ms at 128³.
  - A build is `assemble` plus one coarsen and fix-up per level plus an active-cell count.
- **Wall time.** Submit to `onSubmittedWorkDone` for one solve frame is 0.6–4.5 ms above GPU
  time (2.3–10 ms in all at K = 12) and noisy. That is queue latency in headless Chromium,
  not solver work; plan frame budgets from GPU time.
- **Against the paper.** Sun et al. on an RTX 4090 (1008 GB/s) measured 5.61 ms for a
  128³ solve with separate kernels, at 14 iterations. Here, with separate kernels on a
  512 GB/s card, K = 15 takes 10.3 ms. That is 1.84× slower, matching the bandwidth ratio.
  Their fused and trimmed version takes 3.45 ms (see below for why fusion did not pay here).

### Fused kernels (tried; slower here)

The brief said to try fusion only if plain kernels missed budget. Plume T3 at 60 Hz does
miss it, so both of the paper's fusions were built:

- **Fused down-stroke** (`fusedDown`, `down_tiled`). One dispatch per level does the
  pre-smooth from zero, the residual and the restriction. It uses a 12³ red / 10³ black
  halo tile in workgroup memory around an 8³ core.
- **Fused coarse solve** (`fusedCoarse`, `coarse_solve`). All 19 coarsest half-sweeps run
  in one workgroup of 256 threads with `storageBarrier`.

Both give the same convergence as the plain path, to the printed digits. Times below are
GPU K = 10 in ms (V-cycle in parentheses). The plain column is from the full run above;
the variant columns are short timing-only runs taken straight after it (busy before ≤ 10%).

| Case | Plain | Tiled fused down-stroke | Fused coarse solve |
|---|---|---|---|
| box-64 | 1.46 (0.103) | 2.42 (0.144) | — |
| box-128 | 7.08 (0.473) | 8.08 (0.577) | 6.97 (0.468) |
| obstacles-128 | 7.06 (0.479) | 7.98 (0.566) | — |
| dambreak-96×32×32 | 0.95 (0.075) | 1.07 (0.086) | 1.31 (0.103) |
| dambreak-192×64×64 | 1.93 (0.128) | — | 2.26 (0.158) |

A naive fused down-stroke, which recomputes neighbours per thread, measured about 2×
slower (box-128 K10 13.5 ms) and was removed.

- **Why the fused down-stroke loses here (hypothesis, no counters read).** Its saving is
  DRAM traffic. On this card a level up to 128³ likely stays in the 128 MB last-level
  cache, so there is little traffic to save. The tile's halo recompute and its lower
  occupancy cost more.
- **Why the fused coarse solve loses on small grids.** A single workgroup of 256 threads
  serialises 19 half-sweeps behind barriers. On the coarsest level of a 192×64×64 problem
  (24×8×8), the plain dispatches are cheaper than that latency. At 128³ (8³ coarsest) it
  is within 2% of plain.
- **Keep both as options.** A GPU with a small last-level cache (most iGPUs, older
  discrete cards) may rank them differently. That is unmeasured.

### Baselines at equal GPU time

Relative true residual. Equal time means as many sweeps as fit in the UAAMG-PCG solve's
GPU time, using the measured per-sweep costs above.

| Case | UAAMG-PCG | Jacobi (sweeps) | RBGS (sweeps) | SOR ω = 1.9 (sweeps) | Shipped |
|---|---|---|---|---|---|
| box-128, K10 (7.08 ms) | **2.0e-6** | 1.6e-2 (108) | 1.2e-3 (57) | 2.6e-3 (57) | Jacobi-20: 5.3e-2 |
| obstacles-128, K10 (7.06 ms) | **6.2e-5** | 1.7e-2 (108) | 1.3e-3 (57) | 2.6e-3 (57) | Jacobi-20: 5.4e-2 |
| box-96, K10 (2.87 ms) | **5.7e-6** | 1.4e-2 (148) | 9.6e-4 (68) | 8.8e-4 (68) | Jacobi-20: 5.5e-2 |
| box-64, K10 (1.46 ms) | **1.5e-6** | 1.1e-2 (223) | 7.1e-4 (95) | 2.6e-4 (95) | Jacobi-20: 5.4e-2 |
| dambreak-192×64×64, K12 (2.29 ms) | **5.9e-5** | 1.0e-1 (211) | 1.5e-1 (101) | 5.0e-1 (101) | SOR-40: 8.9e-1 |
| dambreak-128×48×48, K12 (1.71 ms) | **1.2e-4** | 1.1e-1 (179) | 1.5e-1 (90) | 3.6e-1 (90) | SOR-40: 8.7e-1 |
| dambreak-96×32×32, K12 (1.12 ms) | **6.8e-5** | 7.4e-2 (429) | 1.0e-1 (213) | 3.6e-4 (213) | SOR-40: 6.0e-1 |
| sheets-192×64×64, K12 (2.25 ms) | **9.2e-6** | 1.1e-1 (212) | 1.5e-1 (108) | 8.4e-5 (108) | SOR-40: 3.3e-2 |

The shipped solvers, run longer for reference:

- **Jacobi at 128³:** 200 sweeps give 1.1e-2 and 1000 give 4.3e-3.
- **SOR 1.9 on dambreak-192:** 200 sweeps give 2.1e-1 and 1000 give 1.8e-4. The 1000-sweep
  run takes about 23 ms of GPU time, 10× the UAAMG-PCG solve, and is still 3× worse.
- **Free-surface problems stall Jacobi and RBGS at about 1e-1.** They never touch the long
  wavelengths of a deep column. UAAMG-PCG is 3–4 orders of magnitude better at equal time
  on every case, and the gap grows with the grid.

### Software floor (SwiftShader, labelled floor only)

This is a correctness floor, **not a target device**. The adapter is
`google / swiftshader / 0xc0de / SwiftShader Device (Subzero)`: Chromium's CPU WebGPU,
running on this machine's 20 CPU threads. Timings are its timestamp queries. The npm test
suite overlapped the box-64 run, so those timings may be high.

| Case | Iterations to 1e-2/1e-3/1e-4/1e-5/1e-6 | f32 floor | K10 max \|Δx\| / max \|x\| vs f64 | K10 divergence (ref) | V-cycle | Build | K10 solve |
|---|---|---|---|---|---|---|---|
| box-64 | 3/5/6/9/11 (as f64) | 1.49e-7 | 5.1e-7 | 2.90e-6 (2.91e-6) | 47.7 ms | 153 ms | 2298 ms |
| dambreak-96×32×32 | 8/10/12/—/— (f64: 15/17 for the last two) | 1.45e-5 | 6.4e-7 | 9.96e-4 (9.97e-4) | 21.6 ms | 53 ms | 1843 ms |

- **Convergence and accuracy match the RX 6800 XT** to the printed digits. The proposed
  tolerance holds on a second, unrelated WGSL implementation (0.05–0.06 of the 1e-5 x
  budget).
- **Speed is 1000–2000× slower.** A machine without a WebGPU-capable GPU cannot run
  either sim; this was expected and needs no fallback beyond the no-WebGPU screen.

## On the running liquid (Wave Tank M0)

Measured 2026-12-18 in the Wave Tank page itself (`packages/pic-flip/web/src/v2/`, see
`docs/planning/rebuild-v2/09-pic-flip.md`). The system is the shipped pic-flip operator on the node
grid: cell types from the shipped labels, unit face weights, b = −dx²·rhs, where the shipped rhs is
(ρ/Δt)·div u minus a density-drift term. The scene is the M0 dam break: a column of 0.28 × 0.55 of the
flume's interior over a 0.1-deep pool, eight particles a cell. `Tank.measurePressure`
(`packages/pic-flip/web/src/v2/model/tank.ts`) takes the system at a given step without advancing the
run, solves it from zero ("cold") and from the previous step's pressure ("warm") for each K, applies
the shipped gradient update, and reads the shipped divergence probe. The residual ‖b − Ax‖₂ / ‖b‖₂ is
recomputed in f64 on the CPU from the f32 solution. The script is
`window.__tank.tank.measurePressure([...])` in the page; the GPU's busy reading was 1–3% before each
run (16% before T2's, which does not change convergence).

**Relative residual at T3** (192×64×64, 1,186,254 particles, 156–163k fluid cells, dt = 3.47 ms):

| t (s) | cold K 8 | cold 10 | cold 12 | cold 15 | warm K 8 | warm 10 | warm 12 | warm 15 | warm 20 | v1 SOR-40 (warm / cold) |
|---|---|---|---|---|---|---|---|---|---|---|
| 0.02 | 4.6e-2 | 6.7e-3 | 1.5e-3 | 1.0e-4 | 1.0e-3 | 2.7e-4 | 8.0e-5 | 3.0e-5 | 2.8e-5 | 1.7e-2 / 1.19 |
| 0.15 | 5.1e-2 | 7.4e-3 | 1.5e-3 | 1.4e-4 | 3.3e-3 | 8.0e-4 | 2.0e-4 | 4.8e-5 | 3.2e-5 | 4.5e-2 / 1.27 |
| 0.30 | 2.9e-2 | 3.6e-3 | 9.1e-4 | 8.0e-5 | 4.0e-3 | 9.4e-4 | 2.1e-4 | 2.8e-5 | 2.0e-5 | 5.7e-2 / 0.83 |
| 0.60 | 8.0e-3 | 1.4e-3 | 3.5e-4 | 2.8e-5 | 2.8e-3 | 5.8e-4 | 1.3e-4 | 1.7e-5 | 1.7e-5 | 5.5e-2 / 0.52 |
| 1.0 | 3.4e-3 | 5.4e-4 | 7.4e-5 | 1.3e-5 | 6.4e-4 | 1.5e-4 | 2.1e-5 | 1.3e-5 | 1.3e-5 | 5.1e-2 / 0.19 |
| 1.5 | 4.2e-3 | 7.3e-4 | 9.9e-5 | 2.0e-5 | 6.6e-4 | 1.3e-4 | 2.4e-5 | 1.9e-5 | 2.0e-5 | 1.2e-1 / 0.82 |
| 2.5 | 2.5e-3 | 4.4e-4 | 6.6e-5 | 1.6e-5 | 3.4e-4 | 6.2e-5 | 1.7e-5 | 1.6e-5 | 1.6e-5 | 2.8e-2 / 0.39 |
| 4.0 | 1.7e-3 | 2.9e-4 | 3.8e-5 | 1.4e-5 | 3.3e-4 | 5.4e-5 | 1.5e-5 | 1.4e-5 | 1.4e-5 | 3.3e-2 / 0.38 |

**Worst warm-started residual over the same eight times, per tier:**

| Tier | Grid | Particles | Fluid cells | warm K 10 | warm K 12 | warm K 15 | f32 floor (K 20) |
|---|---|---|---|---|---|---|---|
| T3 | 192×64×64 | 1,186,254 | 156–163k | 9.4e-4 | 2.1e-4 | 4.8e-5 | 1.3–3.2e-5 |
| T2 | 128×48×48 | 415,896 | 56.6–58.5k | 1.4e-4 | 2.1e-5 | 1.7e-5 | 0.9–1.7e-5 |
| T1 | 96×32×32 | 117,990 | 16.6–17.5k | 8.1e-5 | 1.6e-5 | 9.6e-6 | 0.5–1.0e-5 |

- **Is K = 12 still right?** At T2 and T1, yes: warm K = 12 sits at the f32 floor for the whole run.
  At T3 the moving free surface is harder than the synthetic dam break: K = 12 leaves 1.5–2.1e-4
  through the first 0.3 s (the surge), and 1e-4 needs K = 14–15. K = 15 costs 2.64 ms a step
  against 2.19 ms (GPU timestamps in the running page, below), so Wave Tank runs **K = 15 at T3**.
  The synthetic dam break's 5.9e-5 at K = 12 underestimated the surge by about 3×.
- **The gain from warm starts.** At K = 12, starting from the previous step's pressure lowers the
  residual 19× in the first steps and 2.7–7× during the surge, and 2.5–4× later, where the floor
  caps it. Measured in iterations, it is worth 2–3: warm K = 10 is about cold K = 12. Every M0 run
  is warm-started. The v1 SOR columns are a reference only. They start from the multigrid's
  previous pressure, not from SOR's own history, and SOR at ω = 1.9 from zero ends above 1.0: its
  residual rises before it falls.
- **Divergence after the projection.** The shipped rhs subtracts a density-drift term
  (`drift_k` 0.05), which deliberately leaves divergence where particles bunch. With drift on, max
  |div u| after the projection stays at 2–6 s⁻¹ for every K ≥ 6 from t ≈ 0.15 s on, the drift's own
  target. With
  drift switched off for the measurement only (the same states), at T3:

  | t (s) | max \|div u\| before (s⁻¹) | cold K 12 | warm K 10 | warm K 12 | warm K 15 | v1 SOR-40 (warm) |
  |---|---|---|---|---|---|---|
  | 0.02 | 13.8 | 6.6e-3 | 6.7e-3 | 1.7e-3 | 2.2e-4 | 0.16 |
  | 0.30 | 54.2 | 1.9e-2 | 3.7e-2 | 6.3e-3 | 5.9e-4 | 110 |
  | 1.0 | 53.1 | 1.4e-3 | 6.1e-3 | 5.8e-4 | 9.4e-5 | 120 |
  | 2.5 | 61.5 | 8.7e-4 | 1.8e-3 | 1.7e-4 | 9.5e-5 | 35 |

  The floor is about 1e-4 s⁻¹. At dt = 3.47 ms, warm K = 12 lets the worst cell change volume by at
  most 2.2e-5 a step. The "before" column is max |b| / (dx²·ρ/Δt), from the solver's own
  right-hand side.

**Frame time with particles, solver and rendering** (dam break, `?bench=1`, three frames in flight,
1280×720, 10 s after a 2.5 s settle; GPU ms per step from timestamp queries; GPU busy 0–1% before
each run):

| Tier | P2G | Pressure | G2P | Push-apart (2 iterations) | Step | Surface | fps (p50 / p90 frame) |
|---|---|---|---|---|---|---|---|
| T3 192×64×64 | 8.54 | 2.19 (K 12) · 2.64 (K 15) | 2.92 | 19.86 | 33.5 ms | 0.89 | 8.3 (133 / 150 ms) |
| T2 128×48×48 | 3.64 | 1.56 | 1.09 | 8.66 | 15.0 ms | 0.33 | 18.4 (50 / 67 ms) |
| T1 96×32×32 | 0.49 | 1.14 | 0.18 | 2.98 | 4.8 ms | 0.14 | 60 (16.7 / 16.7 ms) |

- The live solve matches the spike: 2.19 ms (spike 2.29 + 0.22 build) at T3, 1.56 ms (1.71 + 0.10)
  at T2, 1.14 ms (1.12 + 0.07) at T1. The T1 row is timed with the clock asking for four steps a
  frame. At T1's default of one step a frame, the GPU idles between frames and clocks down, and the
  same passes read 1.33 / 2.94 / 0.40 / 5.60 ms (the warm-clock trap from the timing section). The
  frame still holds 60 fps with 5.3 ms of GPU.
- **The solver is not the bottleneck.** It is 6.5% of a T3 step and 10% of T2. Push-apart is
  59% and P2G 25% (fixed-point atomics from unsorted particles). Wave Tank's tiers wait on the
  particle passes; see `docs/planning/rebuild-v2/09-pic-flip.md` (risks).

## Recommended grids and iteration counts

GPU time for the pressure solve alone, from the tables above. The rest of each sim's frame
(P2G/G2P or advection, rendering) is not measured here.

| Sim | Tier | Grid | K | Solve + build (GPU ms) | Relative residual at K (canonical) | Fits |
|---|---|---|---|---|---|---|
| Wave Tank | T3 | 192×64×64 | 12 → **15** (M0) | 2.29 + 0.22; live 2.64 at K 15 | 5.9e-5 (dam break), 9.2e-6 (sheets); running surge 2.1e-4 at 12, 4.8e-5 at 15 | the solve, yes (about 15% of a frame); the particles, no (M0) |
| Wave Tank | T2 | 128×48×48 | 12 | 1.71 + 0.10 | 1.2e-4 | 60 fps |
| Wave Tank | T1 | 96×32×32 | 12 | 1.12 + 0.07 | 6.8e-5 | 30 fps (dispatch-bound; check on an iGPU) |
| Plume | T3 | 128³ | 10 | 7.08 (build once) | 2.0e-6 (box), 6.2e-5 (obstacles) | sim at 30 Hz with render interpolation, as the plan allows |
| Plume | T3-alt | 96³ | 10 | 2.87 | 5.7e-6 / 8.9e-5 | sim at 60 Hz, if T3 must be 60 Hz |
| Plume | T2 | 96³ | 10 | 2.87 | 5.7e-6 / 8.9e-5 | 60 fps |
| Plume | T1 | 64³ | 10 | 1.46 | 1.5e-6 / 6.3e-5 | 30 fps; no Jacobi fallback needed |

- **Why K = 12 for Wave Tank.** Free surfaces need 12 iterations to reach 1e-4 and hit the
  f32 floor at 13–14. K = 12 is the last count that still buys accuracy.
- **Why K = 10 for Plume.** 1e-4 takes 7 iterations in a closed box and 10 with obstacles.
  Plume's open top (Dirichlet) should converge faster than the closed box, but that is
  unmeasured. The first Plume milestone could try K = 8 (5.77 ms at 128³) against the
  visual residual.
- **Chimney (192×128×128, 3.1M cells) is not measured.** It is 1.5× the cells of 128³ and
  past the point where a level fits this GPU's cache. Expect more than 1.5× the 128³ time;
  plan it as a 30 Hz scene until measured.

## What is not measured

- **Other GPUs.** No integrated GPU and no second vendor were available. All timings are
  one RX 6800 XT. iGPUs have far less bandwidth and small caches. They may make the tiled
  fused down-stroke worthwhile, and they make Wave Tank T1's dispatch count the thing to
  watch.
- **Firefox (wgpu) and Safari.**
  - Not run. The solve's ~500 dispatches per pass and the `coarse_solve` loop are where
    wgpu could differ: naga's loop bounding stopped RADV unrolling `var`-array loops in
    Grow.
  - Safari: the foundation plan's browser matrix (`docs/planning/rebuild-v2/00-foundation.md`)
    applies; nothing here uses an optional feature beyond `timestamp-query`, and that only
    in the benchmark.
- **Real sim right-hand sides.** Measured for Wave Tank in its M0 ("On the running liquid"
  above), with unit face weights. Ghost-fluid θ weights from a particle level set are not
  measured; nor is Plume's divergence from MacCormack advection plus buoyancy.
- **Warm starts.** Measured for Wave Tank (worth 2–3 iterations at K = 12). For smoke this could
  cut K, but it is not measured on a smoke time series.
- **Open boundaries and moving solids.** Dirichlet tops for smoke are not measured. A
  paddle with prescribed velocity changes only the right-hand side, not the operator, so
  it is not expected to change convergence.
- **Trimming.** The paper skips inactive tiles. Dam break is 42% fluid and sheets 18%, so
  trimming fine-level kernels could save up to about half of Wave Tank's solve. It is not
  needed for the budget and not built.
- **256³ baselines.** Single submits of 1000 Jacobi or SOR sweeps at 256³ lost the device
  (`VK_ERROR_DEVICE_LOST`), so box-256 ran with `--no-baselines`. Its solve itself runs
  cleanly. A sim never submits that much work at once.
- **Frame-level budget.** Wave Tank's is measured in its M0 (above): the solve fits, and the
  particle passes do not, at T3 and T2. Plume T3 with MacCormack and the volume march is for
  Plume's M0.

## Reproducing

```bash
# f64 reference tests (from the repo root)
uv run --no-sync python -m pytest packages/poisson-uaamg/tests
# f64 runs for the comparison (box-256 takes about 2 minutes)
uv run --no-sync python -m poisson_uaamg reference OUT/ref box-128 dambreak-192x64x64 --iters 40 --keep 6,8,10,12,15,20
# GPU runs: needs a WebGPU Chromium and a display; waits for the GPU to be idle first
CHROME_BIN=/snap/bin/chromium DISPLAY=:0 node web/tools/poisson-bench/run.mjs OUT/gpu box-128 dambreak-192x64x64
# comparison
uv run --no-sync python -m poisson_uaamg.compare OUT/ref OUT/gpu --out OUT/compare.json
```

The run script takes these flags:

- `--quick`, `--timing-only`, `--no-keep` and `--no-baselines` trim the run;
- `--fused-down` and `--fused-coarse` select the fused variants;
- `--swiftshader` selects the software adapter. Its files carry a `.swiftshader` tag;
  compare them with `--tag swiftshader`.

Set `PLAYWRIGHT_MODULE` to a Playwright install if `playwright` does not resolve from the
working directory.

## References

- Yuchen Sun, Junlin Li, Ruicheng Wang, Sinan Wang, Zhiqi Li, Bart G. van Bloemen
  Waanders, Bo Zhu: *Leapfrog Flow Maps for Real-Time Fluid Simulation*, ACM TOG 44(4),
  Article 94, SIGGRAPH 2025. Section 5 covers the matrix-free UAAMG-PCG,
  recentering and kernel fusion; Tables 4–5 give the iteration counts and RTX 4090
  timings quoted above.
- McAdams, Sifakis & Teran 2010, *A parallel multigrid Poisson solver for fluids
  simulation on large grids*, SCA. This was the MGPCG the plans named first; UAAMG
  replaces its geometric smoother/restriction with aggregation on the same 7-point mask.
- Gibou, Fedkiw, Cheng & Kang 2002, *A second-order-accurate symmetric discretization of
  the Poisson equation on irregular domains*, JCP 176. This is the ghost-fluid `1/θ`
  free-surface weight.
