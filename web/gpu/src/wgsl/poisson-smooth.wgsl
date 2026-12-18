// Shared 3D pressure solver — red-black Gauss-Seidel / SOR half-sweeps, fused
// residual + restriction, and the Jacobi baseline. See poisson-level.wgsl for the level
// layout; f64 reference: packages/poisson-uaamg/poisson_uaamg/solver.py.

struct Lv {
  nx: u32, ny: u32, nz: u32,
  colour: u32,
  flags: u32,
  ncx: u32, ncy: u32,
  omega: f32,
}

@group(0) @binding(0) var<uniform> L: Lv;
@group(0) @binding(1) var<storage, read> dg: array<f32>;
@group(0) @binding(2) var<storage, read> ax: array<f32>;
@group(0) @binding(3) var<storage, read> ay: array<f32>;
@group(0) @binding(4) var<storage, read> az: array<f32>;
@group(0) @binding(5) var<storage, read_write> x: array<f32>;
@group(0) @binding(6) var<storage, read> b: array<f32>;
@group(0) @binding(7) var<storage, read> xc: array<f32>;
@group(0) @binding(8) var<storage, read_write> bc: array<f32>;
@group(0) @binding(9) var<storage, read> xin: array<f32>;

const ZERO_INIT: u32 = 1u;
const PROLONG: u32 = 2u;
// SOR from a zero guess: the cell's own previous value is taken as 0 (first black half-sweep)
const SELF_ZERO: u32 = 4u;

// Neighbour value under the fused prolongation: x[n] + 2 * xc[parent(n)].
fn xp(n: u32, i: u32, j: u32, k: u32) -> f32 {
  return x[n] + 2.0 * xc[(i >> 1u) + L.ncx * ((j >> 1u) + L.ncy * (k >> 1u))];
}

// Gauss-Seidel / SOR update of cell (i, j, k) of this level.
fn relax(i: u32, j: u32, k: u32, flags: u32) {
  let sy = L.nx;
  let sz = L.nx * L.ny;
  let c = i + sy * j + sz * k;
  let d = dg[c];
  if (!(d > 0.0)) { x[c] = 0.0; return; }
  if ((flags & ZERO_INIT) != 0u) {
    let v = b[c] / d;
    if (L.omega == 1.0) { x[c] = v; } else { x[c] = L.omega * v; }
    return;
  }
  var s = b[c];
  if ((flags & PROLONG) != 0u) {
    if (i + 1u < L.nx) { s += ax[c] * xp(c + 1u, i + 1u, j, k); }
    if (i > 0u) { s += ax[c - 1u] * xp(c - 1u, i - 1u, j, k); }
    if (j + 1u < L.ny) { s += ay[c] * xp(c + sy, i, j + 1u, k); }
    if (j > 0u) { s += ay[c - sy] * xp(c - sy, i, j - 1u, k); }
    if (k + 1u < L.nz) { s += az[c] * xp(c + sz, i, j, k + 1u); }
    if (k > 0u) { s += az[c - sz] * xp(c - sz, i, j, k - 1u); }
  } else {
    if (i + 1u < L.nx) { s += ax[c] * x[c + 1u]; }
    if (i > 0u) { s += ax[c - 1u] * x[c - 1u]; }
    if (j + 1u < L.ny) { s += ay[c] * x[c + sy]; }
    if (j > 0u) { s += ay[c - sy] * x[c - sy]; }
    if (k + 1u < L.nz) { s += az[c] * x[c + sz]; }
    if (k > 0u) { s += az[c - sz] * x[c - sz]; }
  }
  let gs = s / d;
  if (L.omega == 1.0) {
    x[c] = gs;
  } else if ((flags & SELF_ZERO) != 0u) {
    x[c] = L.omega * gs;
  } else {
    x[c] = x[c] + L.omega * (gs - x[c]);
  }
}

// One colour of a red-black sweep: threads cover (ceil(nx/2), ny, nz) and pick the cell
// of the right parity in each pair, so no lane idles on the wrong colour.
@compute @workgroup_size(16, 4, 4)
fn rb_half(@builtin(global_invocation_id) g: vec3u) {
  let j = g.y; let k = g.z;
  if (j >= L.ny || k >= L.nz) { return; }
  let i = 2u * g.x + ((j + k + L.colour) & 1u);
  if (i >= L.nx) { return; }
  relax(i, j, k, L.flags);
}

// The coarsest level's whole schedule in ONE workgroup: L.colour holds the number of
// half-sweeps (2n - 1, red first), zero initial guess, a storage barrier between
// half-sweeps. Same arithmetic, same order per cell as the 2n - 1 separate rb_half
// dispatches; one dispatch instead of 2n - 1 (the coarsest level is a few thousand cells).
@compute @workgroup_size(256)
fn coarse_solve(@builtin(local_invocation_index) li: u32) {
  let half = (L.nx + 1u) / 2u;
  let count = half * L.ny * L.nz;
  for (var s = 0u; s < L.colour; s += 1u) {
    let colour = s & 1u;
    var flags = 0u;
    if (s == 0u) { flags = ZERO_INIT; }
    for (var t = li; t < count; t += 256u) {
      let gx = t % half;
      let rest = t / half;
      let j = rest % L.ny;
      let k = rest / L.ny;
      let i = 2u * gx + ((j + k + colour) & 1u);
      if (i < L.nx) { relax(i, j, k, flags); }
    }
    storageBarrier();
  }
}

// Residual of the 2x2x2 children, summed into the coarse right-hand side (R = P^T).
// One thread per coarse cell; L.nx/ny/nz are the fine dims.
@compute @workgroup_size(32, 4, 2)
fn residual_restrict(@builtin(global_invocation_id) g: vec3u) {
  let ncz = (L.nz + 1u) / 2u;
  if (g.x >= L.ncx || g.y >= L.ncy || g.z >= ncz) { return; }
  let sy = L.nx;
  let sz = L.nx * L.ny;
  var acc = 0.0;
  for (var dz = 0u; dz < 2u; dz += 1u) {
    for (var dy = 0u; dy < 2u; dy += 1u) {
      for (var dx = 0u; dx < 2u; dx += 1u) {
        let i = 2u * g.x + dx; let j = 2u * g.y + dy; let k = 2u * g.z + dz;
        if (i >= L.nx || j >= L.ny || k >= L.nz) { continue; }
        let c = i + sy * j + sz * k;
        let d = dg[c];
        if (!(d > 0.0)) { continue; }
        var s = 0.0;
        if (i + 1u < L.nx) { s += ax[c] * x[c + 1u]; }
        if (i > 0u) { s += ax[c - 1u] * x[c - 1u]; }
        if (j + 1u < L.ny) { s += ay[c] * x[c + sy]; }
        if (j > 0u) { s += ay[c - sy] * x[c - sy]; }
        if (k + 1u < L.nz) { s += az[c] * x[c + sz]; }
        if (k > 0u) { s += az[c - sz] * x[c - sz]; }
        acc += b[c] - (d * x[c] - s);
      }
    }
  }
  bc[g.x + L.ncx * (g.y + L.ncy * g.z)] = acc;
}

// ---- fused down-stroke (Sun et al. 2025 section 5.3): pre-smooth (red from a zero guess,
// then black) + residual + restriction in ONE dispatch per level instead of three.
//
// From a zero guess the red half-sweep is local (x_red = b / d) and a black value needs only
// its red neighbours. After the black half-sweep a black cell's residual is exactly zero
// (Gauss-Seidel) and a red cell's is sum_nb w x_black(nb). One workgroup per 4x4x4 coarse
// cells = an 8^3 fine core: red values for the core + 2 halo (12^3) and black values for the
// core + 1 (10^3) live in workgroup memory; x is written for the core and each coarse cell
// sums its red children's residuals. Equal to rb_half(ZERO_INIT) + rb_half +
// residual_restrict up to f32 rounding (those compute b - d (b / d) and the black residual,
// zero here). Measured slower than the three plain dispatches on an RX 6800 XT (see the spike
// report): kept as an option for GPUs whose last-level cache does not hold a level.
const T: u32 = 12u;      // tile edge with halo
const T3: u32 = 1728u;
var<workgroup> xs: array<f32, 1728>;

fn tile_cell(o: vec3i, l: u32) -> vec4i {
  // global fine coords of local index l, and w = 1 when inside the grid
  let lx = i32(l % T); let ly = i32((l / T) % T); let lz = i32(l / (T * T));
  let g = o + vec3i(lx, ly, lz);
  let inside = g.x >= 0 && g.y >= 0 && g.z >= 0 && g.x < i32(L.nx) && g.y < i32(L.ny) && g.z < i32(L.nz);
  return vec4i(g, select(0, 1, inside));
}

@compute @workgroup_size(256)
fn down_tiled(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let o = vec3i(wg * 8u) - vec3i(2);
  let sy = L.nx;
  let sz = L.nx * L.ny;
  // red, core + 2
  for (var l = li; l < T3; l += 256u) {
    let q = tile_cell(o, l);
    var v = 0.0;
    if (q.w == 1 && ((q.x + q.y + q.z) & 1) == 0) {
      let c = u32(q.x) + sy * u32(q.y) + sz * u32(q.z);
      let d = dg[c];
      if (d > 0.0) { v = b[c] / d; }
    }
    xs[l] = v;
  }
  workgroupBarrier();
  // black, core + 1 (local 1..10): reads red neighbours from xs
  for (var l = li; l < T3; l += 256u) {
    let lx = l % T; let ly = (l / T) % T; let lz = l / (T * T);
    if (lx < 1u || ly < 1u || lz < 1u || lx > 10u || ly > 10u || lz > 10u) { continue; }
    let q = tile_cell(o, l);
    if (q.w == 0 || ((q.x + q.y + q.z) & 1) == 0) { continue; }
    let i = u32(q.x); let j = u32(q.y); let k = u32(q.z);
    let c = i + sy * j + sz * k;
    let d = dg[c];
    var v = 0.0;
    if (d > 0.0) {
      var s2 = b[c];
      if (i + 1u < L.nx) { s2 += ax[c] * xs[l + 1u]; }
      if (i > 0u) { s2 += ax[c - 1u] * xs[l - 1u]; }
      if (j + 1u < L.ny) { s2 += ay[c] * xs[l + T]; }
      if (j > 0u) { s2 += ay[c - sy] * xs[l - T]; }
      if (k + 1u < L.nz) { s2 += az[c] * xs[l + T * T]; }
      if (k > 0u) { s2 += az[c - sz] * xs[l - T * T]; }
      v = s2 / d;
    }
    xs[l] = v;
  }
  workgroupBarrier();
  // core: write x (both colours)
  for (var m = li; m < 512u; m += 256u) {
    let l = (2u + (m & 7u)) + T * (2u + ((m >> 3u) & 7u)) + T * T * (2u + (m >> 6u));
    let q = tile_cell(o, l);
    if (q.w == 1) { x[u32(q.x) + sy * u32(q.y) + sz * u32(q.z)] = xs[l]; }
  }
  // one thread per coarse cell: its red children's residuals sum_nb w x_black(nb)
  if (li < 64u) {
    let cx = li & 3u; let cy = (li >> 2u) & 3u; let cz = li >> 4u;
    let gc = wg * 4u + vec3u(cx, cy, cz);
    let ncz = (L.nz + 1u) / 2u;
    if (gc.x < L.ncx && gc.y < L.ncy && gc.z < ncz) {
      var acc = 0.0;
      for (var ch = 0u; ch < 8u; ch += 1u) {
        let lx = 2u + 2u * cx + (ch & 1u); let ly = 2u + 2u * cy + ((ch >> 1u) & 1u); let lz = 2u + 2u * cz + (ch >> 2u);
        let l = lx + T * ly + T * T * lz;
        let q = tile_cell(o, l);
        if (q.w == 0 || ((q.x + q.y + q.z) & 1) == 1) { continue; }
        let i = u32(q.x); let j = u32(q.y); let k = u32(q.z);
        let c = i + sy * j + sz * k;
        if (!(dg[c] > 0.0)) { continue; }
        var s2 = 0.0;
        if (i + 1u < L.nx) { s2 += ax[c] * xs[l + 1u]; }
        if (i > 0u) { s2 += ax[c - 1u] * xs[l - 1u]; }
        if (j + 1u < L.ny) { s2 += ay[c] * xs[l + T]; }
        if (j > 0u) { s2 += ay[c - sy] * xs[l - T]; }
        if (k + 1u < L.nz) { s2 += az[c] * xs[l + T * T]; }
        if (k > 0u) { s2 += az[c - sz] * xs[l - T * T]; }
        acc += s2;
      }
      bc[gc.x + L.ncx * (gc.y + L.ncy * gc.z)] = acc;
    }
  }
}

// Jacobi baseline: x = (b + sum w xin_nb) / diag, ping-ponged by the caller; omega damps.
@compute @workgroup_size(32, 4, 2)
fn jacobi(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= L.nx || g.y >= L.ny || g.z >= L.nz) { return; }
  let i = g.x; let j = g.y; let k = g.z;
  let sy = L.nx;
  let sz = L.nx * L.ny;
  let c = i + sy * j + sz * k;
  let d = dg[c];
  if (!(d > 0.0)) { x[c] = 0.0; return; }
  if ((L.flags & ZERO_INIT) != 0u) { x[c] = L.omega * (b[c] / d); return; }
  var s = b[c];
  if (i + 1u < L.nx) { s += ax[c] * xin[c + 1u]; }
  if (i > 0u) { s += ax[c - 1u] * xin[c - 1u]; }
  if (j + 1u < L.ny) { s += ay[c] * xin[c + sy]; }
  if (j > 0u) { s += ay[c - sy] * xin[c - sy]; }
  if (k + 1u < L.nz) { s += az[c] * xin[c + sz]; }
  if (k > 0u) { s += az[c - sz] * xin[c - sz]; }
  x[c] = xin[c] + L.omega * (s / d - xin[c]);
}
