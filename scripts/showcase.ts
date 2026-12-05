/** Headless run of the showcase script, for debugging timing and deadlocks. */
import { planOffline } from "../src/ai/offlinePlanner";
import { Director, SHOWCASE, type DirectorApi } from "../src/director";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";

const seed = Number(process.argv[2] ?? 7);
const opDelay = process.argv[3] === "noop" ? null : 80;
const sim = new Simulation({ seed });
const director = new Director(SHOWCASE);
let n = 0;
const api: DirectorApi = {
  plan: (prompt) => {
    const { plan } = planOffline(prompt, sim);
    sim.enqueue({ type: "applyPlan", missionId: `M${++n}`, prompt, plan, source: "offline" });
  },
  person: (x, y) => sim.enqueue({ type: "spawnPerson", cell: { x, y } }),
  debris: (x, y) => sim.enqueue({ type: "placeDebris", cell: { x, y } }),
  breakMachine: (id) => sim.enqueue({ type: "breakMachine", machineId: id }),
  repair: (id) => sim.enqueue({ type: "repairMachine", machineId: id }),
  select: () => {},
  lookFrom: () => {},
  layer: () => {},
  tab: () => {},
};
director.start();
const until = Number(process.argv[4] ?? 600);
let lastPrint = -1;
while (sim.seconds < until) {
  director.update(sim.seconds, api);
  runHeadless(sim, 1, { operatorDelayTicks: opDelay });
  const s = Math.floor(sim.seconds / 20);
  if (s !== lastPrint) {
    lastPrint = s;
    console.log(`t=${sim.seconds.toFixed(0)} delivered=${sim.metrics.tonnesDelivered} ` + sim.machines.map((m) => `${m.id}:${m.state}@${m.pos.x.toFixed(0)},${m.pos.y.toFixed(0)}`).join(" "));
  }
  if (sim.mission?.doneTick != null) break;
}
console.log("Metrics:", sim.metrics, "done:", sim.mission?.doneTick);
for (const t of sim.tasks) console.log(`  ${t.spec.id}: ${t.status} ${t.note}`);
const kinds = (process.argv[5] ?? "safety,decision,operator,warning,task,perception").split(",");
for (const e of sim.events.filter((e) => kinds.includes(e.kind)).slice(-60)) console.log(`  [${(e.tick / 10).toFixed(1)}] ${e.kind}: ${e.text}`);
