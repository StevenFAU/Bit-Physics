// Wave Tank's renderer, M0 (09-pic-flip.md, "The look"): the flume's water as
// an F4 LiquidSurface on a dark studio floor. The glass flume, the concrete
// beach, the overcast light and foam come with M1–M3; M0 draws the water the
// pressure solver moves, so the shell, the surface and the frame budget can be
// measured together.
//
// The solver's coordinates are metres with z up and the flume along x; F3 is
// y up. View3D's model transform maps solver (x, y, z) to world (x, z, −y),
// centred on the flume with its floor (the interior's lowest plane) at world
// y = 0, so the particle buffer is drawn as the solver wrote it.

import type { GpuProfiler } from "@bp/gpu";
import type { EnvironmentLook, HdrPipeline, LiquidLook, OrbitCamera, Vec3 } from "@bp/render";
import { DEPTH_FORMAT, DepthTarget, Environment, EnvironmentProbe, LiquidSurface, STUDIO_DARK, View3D, WATER, similarity } from "@bp/render";

/** Overcast key light, from above the far end of the flume. */
export const KEY_LIGHT: Vec3 = (() => {
  const v: Vec3 = [0.35, 0.85, 0.4];
  const l = Math.hypot(...v);
  return [v[0] / l, v[1] / l, v[2] / l];
})();

/** A dark lab floor with a faint metre grid. */
export const LAB: EnvironmentLook = {
  ...STUDIO_DARK,
  zenith: [0.03, 0.036, 0.045],
  horizon: [0.07, 0.08, 0.092],
  nadir: [0.012, 0.014, 0.017],
  glow: 0.25,
  ground: { height: 0, color: [0.05, 0.055, 0.06], grid: 0.5, fade: 14, shadow: 0 },
};

/** Water that deepens to slate green (art direction: absorbs red, then blue). Rendering only. */
export const FLUME_WATER: LiquidLook = {
  ...WATER,
  absorption: [1.6, 0.42, 0.62],
  scatter: [0.006, 0.02, 0.02],
  environment: 1,
  refraction: 0.2,
  maxRefractThickness: 0.5,
  lightDir: KEY_LIGHT,
  lightColor: [18, 18, 19],
  shininess: 500,
};

export interface TankFrame {
  camera: OrbitCamera;
  particles: GPUBuffer;
  count: number;
  /** Impostor radius, m. */
  radius: number;
  /** Volume per particle (spacing³), m³. */
  particleVolume: number;
}

export class TankView {
  readonly view3d: View3D;
  readonly depth: DepthTarget;
  showWater = true;

  private constructor(
    readonly env: Environment,
    readonly liquid: LiquidSurface,
    readonly probe: EnvironmentProbe,
    view3d: View3D,
    device: GPUDevice,
  ) {
    this.view3d = view3d;
    this.depth = new DepthTarget(device, DEPTH_FORMAT);
    liquid.look = { ...FLUME_WATER };
    liquid.filter = { ...liquid.filter, iterations: 3, radius: 4 };
    liquid.setProbe(probe);
  }

  static async create(device: GPUDevice, liquidScale: number): Promise<TankView> {
    const view3d = new View3D(device);
    const [env, liquid] = await Promise.all([
      Environment.create(device, view3d, LAB, { depthFormat: DEPTH_FORMAT }),
      LiquidSurface.create(device, view3d, { scale: liquidScale, depthFormat: DEPTH_FORMAT }),
    ]);
    const probe = new EnvironmentProbe(device, 128);
    await probe.captureEnvironment(LAB, [0, 0.3, 0]);
    return new TankView(env, liquid, probe, view3d, device);
  }

  /** Map the solver's flume into the world: its centre line (cx, cy) to x = z = 0 and its floor plane z = floor to y = 0. */
  setFlume(cx: number, cy: number, floor: number): void {
    // world = (x, z, −y) + (−cx, −floor, cy)
    this.view3d.setModel(similarity(1, [1, 0, 0], [0, 0, -1], [0, 1, 0], [-cx, -floor, cy]), 1);
  }

  encode(enc: GPUCommandEncoder, hdr: HdrPipeline, f: TankFrame, profiler?: GpuProfiler | null): void {
    this.view3d.update(f.camera, hdr.width, hdr.height);
    const depth = this.depth.ensure(hdr.width, hdr.height);
    const a = enc.beginRenderPass({
      label: "tank-studio",
      colorAttachments: [{ view: hdr.sceneView, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      depthStencilAttachment: { view: depth, depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1 },
      timestampWrites: (profiler?.pass("studio") as GPURenderPassTimestampWrites | undefined) ?? undefined,
    });
    this.env.draw(a);
    a.end();
    if (this.showWater && f.count > 0) {
      this.liquid.encode(enc, hdr, { particles: { buffer: f.particles, count: f.count, stride: 4, offset: 0 }, radius: f.radius, particleVolume: f.particleVolume, depth }, profiler);
    }
  }
}
