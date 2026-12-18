# 09 — Wave Tank (PIC / FLIP / APIC)

> Part of [Rebuild v2](README.md). Replaces `packages/pic-flip/web`. Wave C.
> Status: planning, v0.1, 2026-10-17; M0 built 2026-12-18 (below). Elsewhere, targets are unmeasured.
>
> **Implementation status (2026-12-18): M0 built** as the `v2/` page of `packages/pic-flip/web`
> (served at `/sims/pic-flip/v2/`, gated through `pipeline.py` `PAGES`; v1 unchanged). Dam Break and
> Still Water in a 3:1:1 flume: the shipped APIC kernels in the Field Studies shell, the pressure on the
> shared `PoissonSolver`, the water drawn by `LiquidSurface`, the Camera tool, Learn and Prove. No flume
> art, paddle, beach or visitor tools yet (M1). Measured on the RX 6800 XT (snap Chromium 158, RADV),
> with the GPU's busy reading at 0–3% before each run unless a line says otherwise.
>
> - **The gate, ported verbatim** (`packages/pic-flip/web/src/v2/proof/gate.ts`): v1's
>   `captureCanonicalInner` (closed-form artifacts, still-pool and hydrostatic probes, the 60-step 12³
>   APIC dam-break replay with Jacobi 600 from the committed IC, v1's manifest) on its own
>   `createPicFlipGpu` instance. The gate's two `.bin` fetches now resolve through `src/sim-root.ts`, so
>   both pages load them. `pipeline.py validate --sim pic-flip` passes on both pages, run twice: worst
>   observable 13.8% of the picflip-observable rel 1e-2 budget (`momentum_x@50`), runs identical; the
>   states and diagnostics of all four captures (v1 and v2, two runs each) hash the same.
> - **The live tank runs the shipped kernels unchanged** (`picflip_core.wgsl`: P2G with fixed-point
>   atomics, grid update, labels, the rhs with drift, the gradient update, extrapolation, G2P, CFL
>   substeps, advection, push-apart) on tier-sized buffers (`src/v2/model/tank.ts`). Two things change
>   outside the kernels. The pressure is `PoissonSolver` (labels as cell types, unit face weights,
>   b = −dx²·rhs in a one-line bridge, the solution written into the shipped pressure buffer, warm-started
>   from the last step, hierarchy rebuilt every step). Push-apart's cell lists come from `@bp/gpu`
>   `CountingSort`, because the shipped Blelloch scan stops at 512² = 262,144 cells and T3 has 786,432.
>   The grid is node-collocated as shipped, not MAC, and the faces carry unit weights, not ghost-fluid
>   1/θ: both are M1 decisions. The recipe is v1's live one, with v1's ratio dx/dt = 4.5 m/s, so the
>   speed cap is v1's 1.8 m/s.
> - **The pressure solve on the running water** (dam break, residual recomputed in f64 on the CPU;
>   tables in `docs/planning/rebuild-v2/poisson-solver-spike.md`). Warm-started K = 12 reaches the f32
>   floor (≤ 2.1e-5 relative residual) at T2 and T1 for the whole run. At T3 it leaves 1.5–2.1e-4 in
>   the first 0.3 s, then ≤ 2.4e-5. K = 15 holds ≤ 4.8e-5 at T3 for 0.45 ms more a step, so the page
>   runs **K = 15 at T3, 12 at T2 and T1**. Starting from the last step's pressure is worth 2–3
>   iterations (2.5–19× lower residual at K = 12). Max |div u| after the projection, drift off: 1.7e-4 to
>   6.3e-3 s⁻¹ from 14–62 s⁻¹ before, at K = 12. v1's SOR-40 leaves 35–120 s⁻¹ once the water moves, and
>   2–12% relative residual, on the same systems.
> - **Frame time — the particles, not the solver, miss the budget.** Dam break, default speed, three
>   frames in flight, 1280×720:
>
>   | Tier | Grid | Particles | P2G | Pressure | G2P | Push-apart | Step | Surface | fps (p50 frame) |
>   |---|---|---|---|---|---|---|---|---|---|
>   | T3 | 192×64×64 | 1,186,254 | 8.54 | 2.19 (K 12) / 2.64 (K 15) | 2.92 | 19.86 | 33.5 ms | 0.89 | 8.3 (133 ms) |
>   | T2 | 128×48×48 | 415,896 | 3.64 | 1.56 | 1.09 | 8.66 | 15.0 ms | 0.33 | 18.4 (50 ms) |
>   | T1 | 96×32×32 | 117,990 | 0.49 | 1.14 | 0.18 | 2.98 | 4.8 ms | 0.14 | 60 (16.7 ms) |
>
>   GPU ms per step from timestamp queries. T1's row is timed with the clock asking for four steps a
>   frame: at its default one step a frame the GPU clocks down and the same passes read 2.1× slower
>   (10.3 ms). The pressure solve is 6.5% of a T3 step; push-apart (two iterations) is 59%, P2G 25%.
>   T3 and T2 run 3.6–3.7 steps a frame and fall behind the clock (0.11 and 0.30 model seconds a wall
>   second against 0.4). The governor drops the render scale to 55% there, which does not help a
>   frame that is all simulation. **None of the planned tiers is declared yet**: that waits for M1's
>   particle work.

## Verdict on the prototype

- **Keep:** APIC with the PIC/FLIP/APIC switch as the signature control; the masked
  free-surface Poisson; the exact-rational closed-form goldens (Props 5.1/5.4/5.5); the
  on-device atomic == lexicographic-oracle transfer identity; the robust-observable web gate
  at the 12³ tier with the `picflip-observable` budget; drift compensation and push-apart
  as honest, toggleable fixes.
- **Drop:** a 40³ box whose default view is a thin teal slab under a floor grid seen from
  below; ten scene chips; the claim *"the first browser APIC fluid"* until verified — a
  WebGL 3D PIC/FLIP demo (David Li, 2016) already exists, so "first FLIP" is false and
  "first APIC" needs checking.
- **Lesson:** FLIP is what film studios use for *big* water. A small box hides everything
  that makes it the industry standard: breaking waves, spray, foam, scale.

## The experience

**Pitch:** *Make waves in a tank and watch them break — with spray, foam, and the transfer
scheme you can switch live.*

**First ten seconds:** a long glass wave flume seen from a low three-quarter angle. A paddle
at the far end pushes a train of waves down the tank; they steepen over a sloped beach,
curl and break, throwing spray and leaving lines of foam that drift back. It is loud
visually and calm in palette — slate water, white foam, pale beach.

**Signature moment — Switch the Physics:** a three-way switch *PIC · FLIP · APIC* in the
transport bar. On PIC the waves go syrupy and die; on FLIP the surface fizzes with noise;
on APIC the breaking crest keeps its curl. Split-screen mode runs two schemes side by side
from the same state.

### Scenes

| Scene | What | Prompt |
|---|---|---|
| **The Flume** (default) | paddle + beach slope | "Make bigger waves. Make them break." |
| **Harbour** | breakwater, pier pilings, a moored box | "Protect the harbour." |
| **Rogue Wave** | focused wave group (dispersive focusing) | "Many small waves become one huge one." |
| **Spinning Bucket** | rotating disk of fluid; angular-momentum plot per scheme | "Which scheme keeps the spin?" |
| **Dam Break** | the classic, kept as the comparison benchmark | "The textbook test, three ways." |
| **Ripple Tank** (Learn) | small-amplitude waves; wavelength vs frequency readout | "Measure a wave. Check the theory." |

### Tools

*Paddle* (amplitude and period; drag to push by hand), *Drop* (a block or sphere),
*Wall* (place breakwater blocks), *Probe* (velocity, pressure, surface height at a point;
a wave gauge plots height vs time), *Camera* (orbit; ride a wave).

## The model

- 3D MAC grid, particles carry velocity and the APIC affine matrix C; P2G with fixed-point
  atomics (the shipped deterministic transfer), G2P with PIC/FLIP blend or APIC.
- **Pressure:** matrix-free UAAMG-PCG (unsmoothed-aggregation multigrid as the CG
  preconditioner, after Sun et al. 2025) on the masked free-surface domain, with ghost-fluid
  `1/θ` face weights. The solver is the shared `PoissonSolver` (`web/gpu/src/poisson.ts`),
  also used by Plume.
  - **Ship a fixed K** with no readback, warm-started, and rebuild the hierarchy every step.
    The spike chose K = 12; measured on the running water in M0, the page runs 15 at T3 and 12
    at T2 and T1 (status above).
  - **Measured at 192×64×64** (spike, `docs/planning/rebuild-v2/poisson-solver-spike.md`):
    2.29 ms solve + 0.22 ms build on an RX 6800 XT, relative residual about 6e-5 on a dam
    break.
  - **The shipped RBGS+SOR** (ω = 1.9, 40 iterations) leaves 0.89 on the same problem.
  - **f32 bottoms out at 1–3e-5** on free surfaces (K = 13–14), so more iterations buy
    nothing.
- **Moving boundaries:** the paddle and placed objects as solid cells with prescribed
  velocity in the Poisson boundary conditions; dropped objects as one-way (scripted) or
  simple two-way rigid bodies (stretch).
- **Narrow-band FLIP** (Ferstl et al. 2016): particles only within a band of the surface;
  the deep interior is represented by the grid and a level set, cutting particle count
  several-fold for a long tank.
- **Whitewater:** spray, foam and bubble diffuse particles emitted from trapped-air, wave
  crest and kinetic-energy potentials (Ihmsen et al. 2012), advected by the grid velocity,
  classified by height relative to the surface; render-only.
- Grids (target): T3 192×64×64 + ~1.5M band particles + ~1M diffuse; T2 128×48×48;
  T1 96×32×32.

## The look

- Art direction: **coastal research lab**. A glass flume on a dark floor, cool overcast
  light, a pale concrete beach. Water absorbs to slate green with depth; foam is
  near-white, spray is fine and backlit.
- Surface via `LiquidSurface` (narrow-range filter tuned for FLIP's noisier particles,
  plus per-particle anisotropy where affordable); M3 evaluates a smoothed level-set
  ray-march for a cleaner large surface.
- Foam as a texture-space layer (density splats with lifetime fade); spray as tiny motion-
  blurred points; bubbles as faint specks under the surface.
- Split-screen and the PIC/FLIP/APIC switch use a consistent label colour per scheme.

## The proof

- Keep the `new_canonical` gate (robust-observable reproduction at the 12³ tier, closed-
  form golden suite, transfer identity, run-twice) and port the gated kernels exactly.
- **Linear wave dispersion (new analytic gate):** small-amplitude paddle waves; measured
  wavelength at the gauge vs the exact relation ω² = g k tanh(k h), within a declared
  tolerance. One of the cleanest analytic checks a free-surface solver can pass.
- **Angular momentum (Spinning Bucket):** APIC conserves it in the transfers (Jiang et al.
  2015); the plot shows APIC flat, PIC decaying — measured each run.
- **Volume:** liquid volume drift over a 5-minute run, live.
- Copy rule: "first" claims only after the verification note above is resolved.

## Performance targets

| Tier | Grid | Band particles | Target |
|---|---|---|---|
| T3 | 192×64×64 | ~1.5M | 60 fps |
| T2 | 128×48×48 | ~500k | 60 fps |
| T1 | 96×32×32 | ~150k | 30 fps |

## Risks and open questions

- Pressure solve measured (spike above, and on the running water in M0): a K = 12 solve is
  466–531 dispatches.
  - T1 is dispatch-bound: 1.14 ms at 96×32×32 in the live step, about 2.4 µs per dispatch.
  - Not yet measured: iGPUs, Firefox/wgpu, and ghost-fluid θ weights (M0 runs unit weights).
- **Particle passes dominate the frame** (M0): at T3, push-apart is 19.9 ms and P2G 8.5 ms of a
  33.5 ms step. Before declaring tiers, M1 should measure:
  - permuting the particles into cell order every few steps (CountingSort's `order` already exists;
    Water in Hand's re-sort made its gathers 1.7× faster);
  - one push-apart iteration a step, or one every few steps;
  - fewer particles a cell;
  - narrow-band FLIP, brought forward from M3 if T3 is to keep its grid.
- Narrow-band FLIP adds a level-set reinitialisation step and band maintenance; ship the
  dense-particle version first if the band slips.
- Breaking waves need enough resolution near the crest; check the beach slope and paddle
  stroke that produce plunging breakers at T2, not only T3.

## Milestones

| Milestone | Done when |
|---|---|
| M0 | Shipped APIC kernels in the shell; pressure on `PoissonSolver` (spike: GO, K = 12); gate ported — **built 2026-12-18** (status above) |
| M1 | The Flume (paddle, beach) with `LiquidSurface`; Ripple Tank dispersion gate |
| M2 | Whitewater; scheme switch + split-screen; Spinning Bucket |
| M3 | Narrow band; Harbour; Rogue Wave; posters/loops |

## References

- Zhu & Bridson 2005, *Animating sand as a fluid*, SIGGRAPH (PIC/FLIP for graphics)
- Jiang et al. 2015, *The affine particle-in-cell method*, ACM TOG 34(4)
- Sun et al. 2025, *Leapfrog Flow Maps for Real-Time Fluid Simulation*, ACM TOG 44(4) (matrix-free UAAMG-PCG, section 5)
- McAdams, Sifakis & Teran 2010, *A parallel multigrid Poisson solver for fluids simulation on large grids*, SCA
- Ferstl et al. 2016, *Narrow band FLIP for liquid simulations*, Computer Graphics Forum 35(2)
- Ihmsen et al. 2012, *Unified spray, foam and air bubbles for particle-based fluids*, The Visual Computer 28
- David Li, *Fluid Particles* (2016, WebGL PIC/FLIP; prior art) — [github.com/dli/fluid](https://github.com/dli/fluid)
- Müller, *Ten Minute Physics 18: FLIP water in the browser* — [demo](https://matthias-research.github.io/pages/tenMinutePhysics/18-flip.html)
