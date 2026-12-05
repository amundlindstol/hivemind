/** Run a mission headless and print what happened. Usage: npm run headless -- "prompt" [seconds] */
import { planOffline } from "../src/ai/offlinePlanner";
import { validatePlan } from "../src/ai/validator";
import { runUntilMissionDone } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";

const prompt = process.argv[2] ?? "Haul 150 t of gravel from pile A to the crusher, then park.";
const seconds = Number(process.argv[3] ?? 900);
const sim = new Simulation({ seed: 7, site: process.env.SITE === "mine" ? "mine" : "quarry" });
const { plan, understood } = planOffline(prompt, sim);
console.log("Understood:", understood.join(" | "));
console.log(JSON.stringify(plan, null, 2));
const v = validatePlan(plan, sim);
console.log("Validation:", v);
if (!v.ok) process.exit(1);
sim.enqueue({ type: "applyPlan", missionId: "m1", prompt, plan, source: "offline" });
let lastLog = 0;
const used = runUntilMissionDone(sim, seconds * 10, {
  onTick: (s) => {
    if (s.tick - lastLog >= 300) {
      lastLog = s.tick;
      const ms = s.machines.map((m) => `${m.id}:${m.state}@${m.cell.x},${m.cell.y}${m.load ? `(${m.load.tonnes.toFixed(0)}t)` : ""}`).join(" ");
      console.log(`[t=${s.seconds.toFixed(0)}s] delivered=${s.metrics.tonnesDelivered.toFixed(0)} ${ms}`);
    }
  },
});
console.log(`\nFinished in ${(used / 10).toFixed(0)} s sim time.`);
console.log("Metrics:", sim.metrics);
for (const t of sim.tasks) console.log(`  ${t.spec.id}: ${t.status} ${t.note} delivered=${t.delivered.toFixed(0)}`);
console.log("\nLast events:");
for (const e of sim.events.slice(-25)) console.log(`  [${(e.tick / 10).toFixed(1)}] ${e.kind}: ${e.text}`);
