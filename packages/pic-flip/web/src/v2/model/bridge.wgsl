// Wave Tank: the one pass between the shipped kernels and the shared pressure
// solver. compute_rhs (picflip_core.wgsl) writes the shipped right-hand side
// (rho/dt) div u − drift on fluid cells and 0 elsewhere; the shipped Jacobi /
// RBGS node update solves  diag p − sum_fluid p_nb = −dx² rhs  with unit face
// weights (diag = non-solid neighbours, air = Dirichlet 0). PoissonSolver
// solves A x = b for the same operator, so b = −dx² rhs and x is the pressure.

struct Bridge {
  n: u32,
  scale: f32,
  pad0: u32,
  pad1: u32,
}

@group(0) @binding(0) var<uniform> U: Bridge;
@group(0) @binding(1) var<storage, read> rhs: array<f32>;
@group(0) @binding(2) var<storage, read_write> b: array<f32>;

@compute @workgroup_size(256)
fn scale_rhs(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= U.n) { return; }
  b[g.x] = U.scale * rhs[g.x];
}
