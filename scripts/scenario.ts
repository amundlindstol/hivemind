/** Ad-hoc scenario runner for debugging: person + debris + breakdown. */
import { planOffline } from "../src/ai/offlinePlanner";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";

const which = process.argv[2] ?? "person";
const sim = new Simulation({ seed: 11 });
const prompt = "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.";
const { plan } = planOffline(prompt, sim);
sim.enqueue({ type: "applyPlan", missionId: "m1", prompt, plan, source: "offline" });
runHeadless(sim, 400);
if (which === "person") sim.enqueue({ type: "spawnPerson", cell: { x: 9, y: 20 } });
if (which === "debris") {
  sim.enqueue({ type: "placeDebris", cell: { x: 9, y: 16 } });
}
if (which === "break") sim.enqueue({ type: "breakMachine", machineId: "T2" });
if (which === "clear") {
  const p2 = planOffline("Clear the rockfall on the north road, then haul 200 t of gravel from pile A to the crusher", sim).plan;
  console.log(JSON.stringify(p2));
  sim.enqueue({ type: "applyPlan", missionId: "m2", prompt: "clear", plan: p2, source: "offline" });
}
runHeadless(sim, 6000, { operatorDelayTicks: 80 });
console.log("Metrics:", sim.metrics, "mission done:", sim.mission?.doneTick);
for (const t of sim.tasks) console.log(`  ${t.spec.id}: ${t.status} ${t.note}`);
for (const e of sim.events.filter((e) => ["safety", "decision", "operator", "warning", "perception", "task"].includes(e.kind)).slice(-40))
  console.log(`  [${(e.tick / 10).toFixed(1)}] ${e.kind}: ${e.text}`);
