/**
 * Traffic smoothness benchmark: runs the preset missions on both sites over a few seeds
 * and reports how long they take, how often machines met head-on, how long machines
 * stood waiting on the way, how soon the loaders and excavator got to work, and how much
 * energy the machines threw away braking (MJ: speed the engine had to build up again).
 *
 *   npx tsx scripts/traffic.ts [seeds=6]
 */
import { planOffline } from "../src/ai/offlinePlanner";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import type { SiteId } from "../src/sim/site";

const SEEDS = Number(process.argv[2] ?? 6);
const MISSIONS: Record<SiteId, string[]> = {
  quarry: [
    "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.",
    "Clear the rockfall on the north road and haul 180 t of gravel from pile A to the crusher, then park.",
    "Move 120 t of sand from pile B to the spoil dump and 90 t of rock from pile C to the crusher.",
  ],
  mine: [
    "Haul 120 t of gravel from pile A to the crusher and 120 t of sand from pile B to the spoil dump, then park.",
    "Clear the rockfall on the main road and haul 180 t of gravel from pile A to the crusher, then park.",
    "Haul 150 t of rock from pile C to the crusher with 4 trucks. Avoid the east ramp.",
  ],
};

interface Row {
  done: number;
  headOn: number;
  waits: number;
  stoppedTicks: number;
  firstLoad: number;
  digStart: number;
  brakeMj: number;
}

function run(site: SiteId, prompt: string, seed: number): Row {
  const sim = new Simulation({ seed, site });
  const { plan } = planOffline(prompt, sim);
  sim.enqueue({ type: "applyPlan", missionId: "m1", prompt, plan, source: "offline" });
  let stoppedTicks = 0;
  let firstLoad = -1;
  let digStart = -1;
  const seen = new Set<string>();
  let headOn = 0;
  let waits = 0;
  while (sim.tick < 20000 && !(sim.mission?.doneTick != null)) {
    runHeadless(sim, 1);
    for (const m of sim.machines) {
      if (m.spec.flies || m.kind === "water" || m.broken) continue;
      // Stood still on the way somewhere (not loading, dumping or parked).
      if (m.path.length > 0 && m.speed < 0.01 && (m.state === "queued" || m.state === "driving")) stoppedTicks++;
      if (firstLoad < 0 && m.job?.type === "serve" && m.job.phase === "working") firstLoad = sim.tick;
      if (digStart < 0 && m.state === "digging") digStart = sim.tick;
    }
    for (const e of sim.events) {
      const k = `${e.tick}:${e.text}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (/Head-on/.test(e.text)) headOn++;
      if (/yield|pulling aside|backing|Making room/i.test(e.text)) waits++;
    }
  }
  const brakeMj = sim.machines.reduce((a, m) => a + m.stats.brakeMj, 0);
  return { done: sim.mission?.doneTick ?? -1, headOn, waits, stoppedTicks, firstLoad, digStart, brakeMj };
}

const fmt = (n: number) => (n < 0 ? "  –" : String(Math.round(n)).padStart(5));
let total = { done: 0, headOn: 0, waits: 0, stoppedTicks: 0, brakeMj: 0 };
for (const site of ["quarry", "mine"] as const) {
  for (const prompt of MISSIONS[site]) {
    const rows = Array.from({ length: SEEDS }, (_, i) => run(site, prompt, i + 1));
    const avg = (f: (r: Row) => number) => rows.reduce((a, r) => a + f(r), 0) / rows.length;
    const done = avg((r) => (r.done < 0 ? 20000 : r.done));
    const unfinished = rows.filter((r) => r.done < 0).length;
    console.log(
      `${site.padEnd(6)} ${prompt.slice(0, 44).padEnd(44)} done ${fmt(done / 10)} s${unfinished ? ` (${unfinished} unfinished)` : ""}  head-on ${avg((r) => r.headOn).toFixed(1).padStart(4)}  yields ${avg((r) => r.waits).toFixed(1).padStart(4)}  stopped ${fmt(avg((r) => r.stoppedTicks) / 10)} s  1st load ${fmt(avg((r) => r.firstLoad) / 10)} s  dig ${fmt(avg((r) => r.digStart) / 10)} s  braking ${fmt(avg((r) => r.brakeMj))} MJ`,
    );
    total = { done: total.done + done, headOn: total.headOn + avg((r) => r.headOn), waits: total.waits + avg((r) => r.waits), stoppedTicks: total.stoppedTicks + avg((r) => r.stoppedTicks), brakeMj: total.brakeMj + avg((r) => r.brakeMj) };
  }
}
console.log(`TOTAL  done ${(total.done / 10).toFixed(0)} s  head-on ${total.headOn.toFixed(1)}  yields ${total.waits.toFixed(1)}  stopped ${(total.stoppedTicks / 10).toFixed(0)} machine-s  braking ${total.brakeMj.toFixed(0)} MJ`);
