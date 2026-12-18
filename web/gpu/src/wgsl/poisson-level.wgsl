// Shared 3D pressure solver — per-level kernels (UAAMG hierarchy build, red-black
// Gauss-Seidel smoothing, residual + restriction, Jacobi baseline).
// f64 reference: packages/poisson-uaamg/poisson_uaamg/operator.py and solver.py.
//
// A level is four f32 channels per cell: diag (0 = not a degree of freedom) and the
// coupling weights ax / ay / az >= 0 to the +x / +y / +z neighbour (A[i, i+e] = -w).
// Couplings to or from an inactive cell are zero on every level (`fixup`), so no kernel
// has to test a neighbour's activity.
//
// Cell index c = i + nx * (j + ny * k). Red cells have (i + j + k) even.
// Every pipeline is built with layout "auto"; each entry point touches at most eight
// storage buffers (the baseline limit counts the whole pipeline layout).

struct Lv {
  nx: u32, ny: u32, nz: u32,
  colour: u32,
  // bit 0: zero initial guess (x = b / diag, neighbours not read)
  // bit 1: fused prolongation — neighbours read as x + 2 * xc[parent]
  flags: u32,
  ncx: u32, ncy: u32,
  omega: f32,
}

@group(0) @binding(0) var<uniform> L: Lv;

// ---- build -----------------------------------------------------------------------------
@group(0) @binding(1) var<storage, read> types: array<u32>;
@group(0) @binding(2) var<storage, read> wx: array<f32>;
@group(0) @binding(3) var<storage, read> wy: array<f32>;
@group(0) @binding(4) var<storage, read> wz: array<f32>;
@group(0) @binding(5) var<storage, read_write> o_d: array<f32>;
@group(0) @binding(6) var<storage, read_write> o_ax: array<f32>;
@group(0) @binding(7) var<storage, read_write> o_ay: array<f32>;
@group(0) @binding(8) var<storage, read_write> o_az: array<f32>;
@group(0) @binding(9) var<storage, read> i_d: array<f32>;
@group(0) @binding(10) var<storage, read> i_ax: array<f32>;
@group(0) @binding(11) var<storage, read> i_ay: array<f32>;
@group(0) @binding(12) var<storage, read> i_az: array<f32>;

const AIR: u32 = 0u;
const FLUID: u32 = 1u;
// SOLID = 2: no contribution, like the domain boundary.

// Each fluid side of a fluid-fluid or fluid-air face takes the face weight on its diagonal;
// fluid-fluid faces also couple. Summed x+, x-, y+, y-, z+, z- (the reference's order).
@compute @workgroup_size(32, 4, 2)
fn assemble(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= L.nx || g.y >= L.ny || g.z >= L.nz) { return; }
  let sy = L.nx;
  let sz = L.nx * L.ny;
  let c = g.x + sy * g.y + sz * g.z;
  if (types[c] != FLUID) {
    o_d[c] = 0.0; o_ax[c] = 0.0; o_ay[c] = 0.0; o_az[c] = 0.0;
    return;
  }
  var d = 0.0;
  var ax = 0.0; var ay = 0.0; var az = 0.0;
  if (g.x + 1u < L.nx) {
    let t = types[c + 1u]; let w = wx[c];
    if (t == FLUID) { d += w; ax = w; } else if (t == AIR) { d += w; }
  }
  if (g.x > 0u) {
    let t = types[c - 1u];
    if (t == FLUID || t == AIR) { d += wx[c - 1u]; }
  }
  if (g.y + 1u < L.ny) {
    let t = types[c + sy]; let w = wy[c];
    if (t == FLUID) { d += w; ay = w; } else if (t == AIR) { d += w; }
  }
  if (g.y > 0u) {
    let t = types[c - sy];
    if (t == FLUID || t == AIR) { d += wy[c - sy]; }
  }
  if (g.z + 1u < L.nz) {
    let t = types[c + sz]; let w = wz[c];
    if (t == FLUID) { d += w; az = w; } else if (t == AIR) { d += w; }
  }
  if (g.z > 0u) {
    let t = types[c - sz];
    if (t == FLUID || t == AIR) { d += wz[c - sz]; }
  }
  o_d[c] = d; o_ax[c] = ax; o_ay[c] = ay; o_az[c] = az;
}

// Galerkin coarse operator for 8-to-1 aggregation with piecewise-constant P (R = P^T).
// One thread per coarse cell; L.nx/ny/nz are the FINE dims, L.ncx/ncy the coarse ones.
const NEAR_ZERO_DIAG: f32 = 1e-4;

@compute @workgroup_size(32, 4, 2)
fn coarsen(@builtin(global_invocation_id) g: vec3u) {
  let ncz = (L.nz + 1u) / 2u;
  if (g.x >= L.ncx || g.y >= L.ncy || g.z >= ncz) { return; }
  var dsum = 0.0;
  var internal = 0.0;
  var cx = 0.0; var cy = 0.0; var cz = 0.0;
  for (var dz = 0u; dz < 2u; dz += 1u) {
    for (var dy = 0u; dy < 2u; dy += 1u) {
      for (var dx = 0u; dx < 2u; dx += 1u) {
        let i = 2u * g.x + dx; let j = 2u * g.y + dy; let k = 2u * g.z + dz;
        if (i >= L.nx || j >= L.ny || k >= L.nz) { continue; }
        let f = i + L.nx * (j + L.ny * k);
        dsum += i_d[f];
        if (dx == 0u) { internal += i_ax[f]; } else { cx += i_ax[f]; }
        if (dy == 0u) { internal += i_ay[f]; } else { cy += i_ay[f]; }
        if (dz == 0u) { internal += i_az[f]; } else { cz += i_az[f]; }
      }
    }
  }
  var d = dsum - 2.0 * internal;
  if (!(d > NEAR_ZERO_DIAG * dsum)) { d = 0.0; }
  let c = g.x + L.ncx * (g.y + L.ncy * g.z);
  o_d[c] = d; o_ax[c] = cx; o_ay[c] = cy; o_az[c] = cz;
}

// Zero every coupling that touches an inactive cell (after coarsen, on the coarse level;
// L.nx/ny/nz are this level's dims). i_d is this level's diag, o_a* its couplings.
@compute @workgroup_size(32, 4, 2)
fn fixup(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= L.nx || g.y >= L.ny || g.z >= L.nz) { return; }
  let sy = L.nx;
  let sz = L.nx * L.ny;
  let c = g.x + sy * g.y + sz * g.z;
  let here = i_d[c] > 0.0;
  if (!here || g.x + 1u >= L.nx || !(i_d[c + 1u] > 0.0)) { o_ax[c] = 0.0; }
  if (!here || g.y + 1u >= L.ny || !(i_d[c + sy] > 0.0)) { o_ay[c] = 0.0; }
  if (!here || g.z + 1u >= L.nz || !(i_d[c + sz] > 0.0)) { o_az[c] = 0.0; }
}
