// Shared 3D pressure solver — preconditioned conjugate gradients with a fixed iteration
// count and no readback: scalars (alpha, beta, the residual mean) live in a storage
// buffer written by one-workgroup reductions and read by the next dispatch.
// f64 reference: packages/poisson-uaamg/poisson_uaamg/solver.py (pcg).
//
// Every vector kernel runs the same (32, 4, 2) grid over the fine level, and writes one
// vec4 partial per workgroup; the reductions sum those `npart` partials.

struct Cg {
  nx: u32, ny: u32, nz: u32,
  npart: u32,
  // bit 0: recenter (pure Neumann: remove the residual's mean over active cells)
  flags: u32,
  hcap: u32,
  pad0: u32, pad1: u32,
}

struct Scalars {
  rz: f32,
  alpha: f32,
  beta: f32,
  mean: f32,
  nact: f32,
  k: u32,
  rr: f32,
  pad: f32,
  // last residual statistic: (||b - A x||^2, ||b||^2) after recentering, nact, 0
  stats: vec4f,
}

@group(0) @binding(0) var<uniform> C: Cg;
@group(0) @binding(1) var<storage, read> dg: array<f32>;
@group(0) @binding(2) var<storage, read> ax: array<f32>;
@group(0) @binding(3) var<storage, read> ay: array<f32>;
@group(0) @binding(4) var<storage, read> az: array<f32>;
@group(0) @binding(5) var<storage, read_write> x: array<f32>;
@group(0) @binding(6) var<storage, read_write> r: array<f32>;
@group(0) @binding(7) var<storage, read_write> z: array<f32>;
@group(0) @binding(8) var<storage, read_write> p: array<f32>;
@group(0) @binding(9) var<storage, read_write> q: array<f32>;
@group(0) @binding(10) var<storage, read> b: array<f32>;
@group(0) @binding(11) var<storage, read_write> part: array<vec4f>;
@group(0) @binding(12) var<storage, read_write> S: Scalars;
// per iteration k (0 = before the first): (||r||^2 recursive, r.z, ||b - A x||^2 traced, alpha)
@group(0) @binding(13) var<storage, read_write> hist: array<vec4f>;
@group(0) @binding(14) var<storage, read> zin: array<f32>;

const RECENTER: u32 = 1u;
// cold start: x = 0 (r = b), whatever x held
const COLD: u32 = 2u;
const WG: u32 = 256u;

var<workgroup> red: array<vec4f, 256>;

fn wg_index(w: vec3u, n: vec3u) -> u32 {
  return w.x + n.x * (w.y + n.y * w.z);
}

// Tree-sum `v` over the workgroup; thread 0 writes the workgroup's partial.
fn wg_partial(v: vec4f, li: u32, wid: u32) {
  red[li] = v;
  workgroupBarrier();
  for (var s = WG / 2u; s > 0u; s >>= 1u) {
    if (li < s) { red[li] += red[li + s]; }
    workgroupBarrier();
  }
  if (li == 0u) { part[wid] = red[0]; }
}

fn cell(g: vec3u) -> u32 {
  return g.x + C.nx * (g.y + C.ny * g.z);
}

fn inside(g: vec3u) -> bool {
  return g.x < C.nx && g.y < C.ny && g.z < C.nz;
}

// (A v)_c for a cell with diag d > 0, reading v from `p` (matvec) — see apply_x for x.
fn nb_p(c: u32, g: vec3u) -> f32 {
  let sy = C.nx; let sz = C.nx * C.ny;
  var s = 0.0;
  if (g.x + 1u < C.nx) { s += ax[c] * p[c + 1u]; }
  if (g.x > 0u) { s += ax[c - 1u] * p[c - 1u]; }
  if (g.y + 1u < C.ny) { s += ay[c] * p[c + sy]; }
  if (g.y > 0u) { s += ay[c - sy] * p[c - sy]; }
  if (g.z + 1u < C.nz) { s += az[c] * p[c + sz]; }
  if (g.z > 0u) { s += az[c - sz] * p[c - sz]; }
  return s;
}

fn nb_x(c: u32, g: vec3u) -> f32 {
  let sy = C.nx; let sz = C.nx * C.ny;
  var s = 0.0;
  if (g.x + 1u < C.nx) { s += ax[c] * x[c + 1u]; }
  if (g.x > 0u) { s += ax[c - 1u] * x[c - 1u]; }
  if (g.y + 1u < C.ny) { s += ay[c] * x[c + sy]; }
  if (g.y > 0u) { s += ay[c - sy] * x[c - sy]; }
  if (g.z + 1u < C.nz) { s += az[c] * x[c + sz]; }
  if (g.z > 0u) { s += az[c - sz] * x[c - sz]; }
  return s;
}

// r = b - A x, or x = 0 and r = b on a cold start; partial (sum r, sum r^2, active count, 0).
@compute @workgroup_size(32, 4, 2)
fn cg_init(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) li: u32,
           @builtin(workgroup_id) w: vec3u, @builtin(num_workgroups) n: vec3u) {
  var v = vec4f(0.0);
  if (inside(g)) {
    let c = cell(g);
    let d = dg[c];
    if (d > 0.0) {
      var rv = b[c];
      if ((C.flags & COLD) != 0u) { x[c] = 0.0; } else { rv = rv - (d * x[c] - nb_x(c, g)); }
      r[c] = rv;
      v = vec4f(rv, rv * rv, 1.0, 0.0);
    } else {
      r[c] = 0.0;
      x[c] = 0.0;
    }
  }
  wg_partial(v, li, wg_index(w, n));
}

// q = A p; partial (p . q).
@compute @workgroup_size(32, 4, 2)
fn matvec(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) li: u32,
          @builtin(workgroup_id) w: vec3u, @builtin(num_workgroups) n: vec3u) {
  var v = vec4f(0.0);
  if (inside(g)) {
    let c = cell(g);
    let d = dg[c];
    var qv = 0.0;
    if (d > 0.0) {
      let pv = p[c];
      qv = d * pv - nb_p(c, g);
      v = vec4f(pv * qv, 0.0, 0.0, 0.0);
    }
    q[c] = qv;
  }
  wg_partial(v, li, wg_index(w, n));
}

// x += alpha p; r -= alpha q; partial (sum r, sum r^2, 0, 0).
@compute @workgroup_size(32, 4, 2)
fn update_xr(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) li: u32,
             @builtin(workgroup_id) w: vec3u, @builtin(num_workgroups) n: vec3u) {
  var v = vec4f(0.0);
  if (inside(g)) {
    let c = cell(g);
    if (dg[c] > 0.0) {
      let a = S.alpha;
      x[c] = x[c] + a * p[c];
      let rv = r[c] - a * q[c];
      r[c] = rv;
      v = vec4f(rv, rv * rv, 0.0, 0.0);
    }
  }
  wg_partial(v, li, wg_index(w, n));
}

// partial (0, 0, active count, 0) — the build-time count used by recentering.
@compute @workgroup_size(32, 4, 2)
fn count_active(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) li: u32,
                @builtin(workgroup_id) w: vec3u, @builtin(num_workgroups) n: vec3u) {
  var v = vec4f(0.0);
  if (inside(g)) {
    if (dg[cell(g)] > 0.0) { v = vec4f(0.0, 0.0, 1.0, 0.0); }
  }
  wg_partial(v, li, wg_index(w, n));
}

// r -= mean on active cells (recentering).
@compute @workgroup_size(32, 4, 2)
fn recenter(@builtin(global_invocation_id) g: vec3u) {
  if (!inside(g)) { return; }
  let c = cell(g);
  if (dg[c] > 0.0) { r[c] = r[c] - S.mean; }
}

// partial (r . z).
@compute @workgroup_size(32, 4, 2)
fn dot_rz(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) li: u32,
          @builtin(workgroup_id) w: vec3u, @builtin(num_workgroups) n: vec3u) {
  var v = vec4f(0.0);
  if (inside(g)) {
    let c = cell(g);
    v = vec4f(r[c] * zin[c], 0.0, 0.0, 0.0);
  }
  wg_partial(v, li, wg_index(w, n));
}

// p = z + beta p (p = z on the first iteration, whatever p held).
@compute @workgroup_size(32, 4, 2)
fn update_p(@builtin(global_invocation_id) g: vec3u) {
  if (!inside(g)) { return; }
  let c = cell(g);
  let bt = S.beta;
  if (bt == 0.0) { p[c] = zin[c]; } else { p[c] = zin[c] + bt * p[c]; }
}

// t = b - A x; partial (sum t, sum t^2, sum b, sum b^2) over active cells — the true
// residual (trace mode and the final statistic), recentered in the reduction.
@compute @workgroup_size(32, 4, 2)
fn true_residual(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) li: u32,
                 @builtin(workgroup_id) w: vec3u, @builtin(num_workgroups) n: vec3u) {
  var v = vec4f(0.0);
  if (inside(g)) {
    let c = cell(g);
    let d = dg[c];
    if (d > 0.0) {
      let t = b[c] - (d * x[c] - nb_x(c, g));
      v = vec4f(t, t * t, b[c], b[c] * b[c]);
    }
  }
  wg_partial(v, li, wg_index(w, n));
}

// ---- one-workgroup reductions ----------------------------------------------------------
var<workgroup> tot: vec4f;

fn sum_partials(li: u32) {
  var acc = vec4f(0.0);
  for (var i = li; i < C.npart; i += WG) { acc += part[i]; }
  red[li] = acc;
  workgroupBarrier();
  for (var s = WG / 2u; s > 0u; s >>= 1u) {
    if (li < s) { red[li] += red[li + s]; }
    workgroupBarrier();
  }
  if (li == 0u) { tot = red[0]; }
  workgroupBarrier();
}

fn recentered_sq(sum: f32, sumsq: f32) -> f32 {
  if ((C.flags & RECENTER) == 0u || S.nact <= 0.0) { return sumsq; }
  let m = sum / S.nact;
  return max(sumsq - S.nact * m * m, 0.0);
}

fn safe_div(a: f32, b: f32) -> f32 {
  let v = a / b;
  if (b == 0.0 || v != v || abs(v) > 3.0e38) { return 0.0; }
  return v;
}

// after cg_init: nact, mean, ||r0||^2 -> hist[0].x; k = 0.
@compute @workgroup_size(256)
fn reduce_init(@builtin(local_invocation_index) li: u32) {
  sum_partials(li);
  if (li != 0u) { return; }
  let t = tot;
  S.nact = t.z;
  S.k = 0u;
  S.beta = 0.0;
  S.alpha = 0.0;
  var m = 0.0;
  if ((C.flags & RECENTER) != 0u && t.z > 0.0) { m = t.x / t.z; }
  S.mean = m;
  let rr = recentered_sq(t.x, t.y);
  S.rr = rr;
  hist[0] = vec4f(rr, 0.0, rr, 0.0);
}

@compute @workgroup_size(256)
fn reduce_nact(@builtin(local_invocation_index) li: u32) {
  sum_partials(li);
  if (li != 0u) { return; }
  S.nact = tot.z;
}

// after matvec: alpha = rz / (p . q).
@compute @workgroup_size(256)
fn reduce_alpha(@builtin(local_invocation_index) li: u32) {
  sum_partials(li);
  if (li != 0u) { return; }
  let a = safe_div(S.rz, tot.x);
  S.alpha = a;
  let k = S.k + 1u;
  if (k < C.hcap) { hist[k].w = a; }
}

// after update_xr: mean and ||r||^2 (recentered) -> hist[k+1].x.
@compute @workgroup_size(256)
fn reduce_rr(@builtin(local_invocation_index) li: u32) {
  sum_partials(li);
  if (li != 0u) { return; }
  let t = tot;
  var m = 0.0;
  if ((C.flags & RECENTER) != 0u && S.nact > 0.0) { m = t.x / S.nact; }
  S.mean = m;
  let rr = recentered_sq(t.x, t.y);
  S.rr = rr;
  let k = S.k + 1u;
  if (k < C.hcap) { hist[k].x = rr; }
}

// trace: ||b - A x||^2 (recentered) -> hist[k+1].z.
@compute @workgroup_size(256)
fn reduce_true(@builtin(local_invocation_index) li: u32) {
  sum_partials(li);
  if (li != 0u) { return; }
  let t = tot;
  let tt = recentered_sq(t.x, t.y);
  let bb = recentered_sq(t.z, t.w);
  S.stats = vec4f(tt, bb, S.nact, 0.0);
  let k = S.k + 1u;
  if (k < C.hcap) { hist[k].z = tt; }
}

// final statistic only (no history write).
@compute @workgroup_size(256)
fn reduce_stats(@builtin(local_invocation_index) li: u32) {
  sum_partials(li);
  if (li != 0u) { return; }
  let t = tot;
  S.stats = vec4f(recentered_sq(t.x, t.y), recentered_sq(t.z, t.w), S.nact, 0.0);
}

// after the first dot_rz: rz0, beta = 0 (p = z).
@compute @workgroup_size(256)
fn reduce_rz0(@builtin(local_invocation_index) li: u32) {
  sum_partials(li);
  if (li != 0u) { return; }
  S.rz = tot.x;
  S.beta = 0.0;
  hist[0].y = tot.x;
}

// after dot_rz: beta = rz_new / rz; k += 1.
@compute @workgroup_size(256)
fn reduce_beta(@builtin(local_invocation_index) li: u32) {
  sum_partials(li);
  if (li != 0u) { return; }
  let rzn = tot.x;
  var bt = safe_div(rzn, S.rz);
  // beta = 0 means "restart p = z" to update_p; keep a true zero distinguishable
  if (bt == 0.0 && rzn != 0.0) { bt = 1e-30; }
  S.beta = bt;
  S.rz = rzn;
  let k = S.k + 1u;
  if (k < C.hcap) { hist[k].y = rzn; }
  S.k = k;
}
