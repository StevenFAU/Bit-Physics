// Spike benchmark only: the projection a sim would run after the solve, and the divergence
// it leaves. Fp_a = F_a - w_a (p[c + e_a] - p[c]) on each +a face (p = 0 on air/solid
// cells, as the solver leaves it), then div = sum_a Fp_a[c] - Fp_a[c - e_a] on fluid cells.

struct D { nx: u32, ny: u32, nz: u32, axis: u32 }
@group(0) @binding(0) var<uniform> U: D;
@group(0) @binding(1) var<storage, read> f: array<f32>;
@group(0) @binding(2) var<storage, read> w: array<f32>;
@group(0) @binding(3) var<storage, read> p: array<f32>;
@group(0) @binding(4) var<storage, read_write> fp: array<f32>;
@group(0) @binding(5) var<storage, read> fpx: array<f32>;
@group(0) @binding(6) var<storage, read> fpy: array<f32>;
@group(0) @binding(7) var<storage, read> fpz: array<f32>;
@group(0) @binding(8) var<storage, read> dg: array<f32>;
@group(0) @binding(9) var<storage, read_write> div: array<f32>;

@compute @workgroup_size(32, 4, 2)
fn project(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= U.nx || g.y >= U.ny || g.z >= U.nz) { return; }
  let c = g.x + U.nx * (g.y + U.ny * g.z);
  var e = 1u; var inside = g.x + 1u < U.nx;
  if (U.axis == 1u) { e = U.nx; inside = g.y + 1u < U.ny; }
  if (U.axis == 2u) { e = U.nx * U.ny; inside = g.z + 1u < U.nz; }
  var v = f[c];
  if (inside) { v = v - w[c] * (p[c + e] - p[c]); }
  fp[c] = v;
}

@compute @workgroup_size(32, 4, 2)
fn divergence(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= U.nx || g.y >= U.ny || g.z >= U.nz) { return; }
  let sy = U.nx; let sz = U.nx * U.ny;
  let c = g.x + sy * g.y + sz * g.z;
  if (!(dg[c] > 0.0)) { div[c] = 0.0; return; }
  var s = fpx[c] + fpy[c] + fpz[c];
  if (g.x > 0u) { s -= fpx[c - 1u]; }
  if (g.y > 0u) { s -= fpy[c - sy]; }
  if (g.z > 0u) { s -= fpz[c - sz]; }
  div[c] = s;
}
