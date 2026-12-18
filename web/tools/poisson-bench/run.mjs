// Poisson solver spike benchmark driver (docs/planning/rebuild-v2/poisson-solver-spike.md).
//
//   CHROME_BIN=/snap/bin/chromium DISPLAY=:0 \
//   PLAYWRIGHT_MODULE=<repo>/tools/productization/web-deploy/web/headless/node_modules/playwright/index.mjs \
//   node web/tools/poisson-bench/run.mjs OUT_DIR case [case ...] [--quick] [--timing-only] [--swiftshader]
//
// Builds the bench page (Vite), opens it in headless WebGPU Chromium, runs each canonical
// problem and writes OUT_DIR/<case>.gpu.json, plus the kept f32 solutions as
// OUT_DIR/<case>.gpu.x<K>.f32 for compare.py. Reads the GPU-busy percentage before and after
// each case (other sessions share the GPU) and waits for an idle GPU before timing.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { extname, join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const [outDir, ...cases] = args.filter((a) => !a.startsWith("--"));
if (!outDir || cases.length === 0) throw new Error("usage: run.mjs OUT_DIR case [case ...]");
mkdirSync(outDir, { recursive: true });

if (!flags.has("--no-build")) {
  execFileSync("npx", ["vite", "build", "-c", join(here, "vite.config.ts")], { cwd: repo, stdio: "inherit" });
}
const dist = join(here, "dist");

const busyFiles = readdirSync("/sys/class/drm").filter((d) => /^card\d+$/.test(d)).map((d) => `/sys/class/drm/${d}/device/gpu_busy_percent`).filter((f) => existsSync(f));
const busy = () => busyFiles.map((f) => Number(readFileSync(f, "utf8").trim()));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitIdle(limit = 10, tries = 30) {
  const seen = [];
  for (let i = 0; i < tries; i += 1) {
    const b = busy();
    // sample a few times: the counter is instantaneous
    let peak = Math.max(0, ...b);
    for (let s = 0; s < 4; s += 1) { await sleep(50); peak = Math.max(peak, ...busy()); }
    seen.push(peak);
    if (peak <= limit) return { idle: true, samples: seen };
    await sleep(2000);
  }
  return { idle: false, samples: seen };
}

const pw = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const chromium = pw.chromium ?? pw.default.chromium;
const launchArgs = ["--headless=new", "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=vulkan", "--no-sandbox", "--enable-webgpu-developer-features"];
if (flags.has("--swiftshader")) launchArgs.push("--use-webgpu-adapter=swiftshader", "--enable-unsafe-swiftshader");
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, args: launchArgs });
const page = await browser.newPage();
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.error(`[page ${m.type()}] ${m.text()}`); });
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
await page.route("https://bp.test/**", async (route) => {
  const url = new URL(route.request().url());
  const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  try {
    const body = readFileSync(join(dist, rel));
    await route.fulfill({ body, contentType: MIME[extname(rel)] ?? "application/octet-stream" });
  } catch {
    await route.fulfill({ status: 404, body: "" });
  }
});
await page.goto("https://bp.test/");
await page.waitForFunction(() => window.__poissonReady === true, null, { timeout: 60000 });
const info = await page.evaluate(() => window.__poisson.info());
console.log(JSON.stringify(info));
writeFileSync(join(outDir, `adapter${flags.has("--swiftshader") ? ".swiftshader" : ""}.json`), JSON.stringify(info, null, 1));

const quick = flags.has("--quick");
const cfg = {
  traceIters: 40,
  keep: flags.has("--no-keep") ? [] : quick ? [10] : [6, 8, 10, 12, 15, 20],
  timeIters: quick ? [10] : [6, 8, 10, 12, 15, 20],
  reps: quick ? 5 : 15,
  timingOnly: flags.has("--timing-only"),
  jacobiSweeps: [20, 200, 1000],
  sorSweeps: [40, 200, 1000],
  sorOmega: 1.9,
  fusedDown: flags.has("--fused-down"),
  noBaselines: flags.has("--no-baselines"),
  fusedCoarse: flags.has("--fused-coarse"),
};

for (const name of cases) {
  const before = await waitIdle();
  const t0 = Date.now();
  const res = await page.evaluate(([n, c]) => window.__poisson.run(n, c), [name, cfg]);
  const after = busy();
  res.gpuBusyBefore = before;
  res.gpuBusyAfter = after;
  res.adapter = info.adapter;
  res.ua = info.ua;
  res.wallSeconds = (Date.now() - t0) / 1000;
  const tag = flags.has("--swiftshader") ? ".swiftshader" : "";
  writeFileSync(join(outDir, `${name}${tag}.gpu.json`), JSON.stringify(res, null, 1));
  if (!cfg.timingOnly) {
    for (const K of cfg.keep) {
      const key = `${name}.x${K}`;
      const size = await page.evaluate((k) => window.__poisson.size(k), key);
      const chunks = [];
      const CH = 8 << 20;
      for (let o = 0; o < size; o += CH) {
        const b64 = await page.evaluate(([k, off, n]) => window.__poisson.readX(k, off, n), [key, o, CH]);
        chunks.push(Buffer.from(b64, "base64"));
      }
      writeFileSync(join(outDir, `${key}${tag}.gpu.f32`), Buffer.concat(chunks));
    }
    await page.evaluate(() => window.__poisson.drop());
  }
  const t = res.timing;
  const solves = Object.entries(t.solve).map(([K, v]) => `K${K} ${v.solve.gpuMedianMs?.toFixed(3)}ms`).join(" ");
  console.log(`${name}: busy before ${JSON.stringify(before.samples)} after ${after}; vcycle ${t.vcycle.gpuMedianMs?.toFixed(3)} ms, build ${t.build.gpuMedianMs?.toFixed(3)} ms; ${solves}; errors ${res.errors.length}`);
  if (res.errors.length) console.log(res.errors.slice(0, 5));
}
await browser.close();
