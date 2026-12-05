/**
 * Browser smoke test: build is served by `vite preview`, a real Chromium loads it,
 * runs a mission with sabotage, and fails on any page error, a stalled clock or a
 * blank canvas. `PW_CHROMIUM` points at a preinstalled browser if needed.
 */
import { spawn } from "node:child_process";
import { chromium } from "playwright";

const PORT = 4179;
const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort"], { stdio: "ignore" });
const fail = (msg: string): never => {
  console.error(`SMOKE FAIL: ${msg}`);
  server.kill();
  process.exit(1);
};

async function waitForServer(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://localhost:${PORT}/`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  fail("preview server did not start (run `npm run build` first)");
}

await waitForServer();
const browser = await chromium.launch({
  executablePath: process.env.PW_CHROMIUM || undefined,
  args: ["--use-gl=angle", "--use-angle=swiftshader"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(e.message));
// Without an API server, /api calls fail by design (the app falls back offline); anything else must load.
page.on("response", (r) => !r.ok() && !r.url().includes("/api/") && errors.push(`${r.status()} ${r.url()}`));
page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
await page.addInitScript(() => localStorage.setItem("hivemind.introSeen", "1"));
await page.goto(`http://localhost:${PORT}/`);
await page.waitForFunction(() => "hivemind" in window, null, { timeout: 15000 });

const result = await page.evaluate(async () => {
  // biome-ignore lint: test hook
  const h = (window as any).hivemind;
  await h.submitPrompt("Haul 120 t of gravel from pile A to the crusher, then park");
  h.sim.enqueue({ type: "spawnPerson", cell: { x: 12, y: 20 } });
  h.sim.enqueue({ type: "setDust", level: 0.4 });
  for (let i = 0; i < 9000 && h.sim.mission?.doneTick == null; i++) h.tickOnce();
  return { tick: h.sim.tick, done: h.sim.mission?.doneTick != null, incidents: h.sim.metrics.incidents, delivered: h.sim.metrics.tonnesDelivered };
});
await page.waitForTimeout(500);
// The 3D view must draw something: sample the canvas for more than one colour.
const colours = await page.evaluate(
  () =>
    new Promise<number>((resolve) =>
      // Read the WebGL canvas inside a frame, right after the app drew it (before it is presented and cleared).
      requestAnimationFrame(() => {
  const c = document.querySelector("canvas") as HTMLCanvasElement;
  const g = document.createElement("canvas");
  g.width = 32;
  g.height = 32;
  const ctx = g.getContext("2d")!;
  ctx.drawImage(c, 0, 0, 32, 32);
  const d = ctx.getImageData(0, 0, 32, 32).data;
  const set = new Set<number>();
  for (let i = 0; i < d.length; i += 4) set.add((d[i]! >> 4) * 256 + (d[i + 1]! >> 4) * 16 + (d[i + 2]! >> 4));
  resolve(set.size);
      }),
    ),
);
await browser.close();
server.kill();

console.log(`smoke: tick ${result.tick}, done ${result.done}, ${result.delivered} t, incidents ${result.incidents}, ${colours} colours on canvas, ${errors.length} errors`);
if (errors.length) fail(errors.slice(0, 5).join("\n"));
if (!result.done) fail("mission did not finish");
if (result.incidents > 0) fail("safety incident");
if (colours < 8) fail("canvas looks blank");
console.log("SMOKE OK");
