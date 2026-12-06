/**
 * Replay a downloaded run (Export, or a bug report) headlessly and print the fleet's state
 * every N ticks: what each machine is doing and why, tasks, known debris, operator questions.
 *   npm run inspect -- run.json [every=600] [endTick]
 */
import { readFileSync } from "node:fs";
import { fingerprint } from "../src/sim/fingerprint";
import { Simulation } from "../src/sim/simulation";
import type { TimedCommand } from "../src/sim/types";

const [file, everyArg, endArg] = process.argv.slice(2);
if (!file) throw new Error("usage: npm run inspect -- run.json [every] [endTick]");
const rec = JSON.parse(readFileSync(file, "utf8")) as { seed: number; site?: string; endTick: number; endHash?: string; commands: TimedCommand[] };
const sim = new Simulation({ seed: rec.seed, site: rec.site as never });
const every = Number(everyArg ?? 600);
const end = Number(endArg ?? rec.endTick);
let i = 0;
while (sim.tick < end) {
  while (i < rec.commands.length && rec.commands[i]!.tick === sim.tick) sim.enqueue(rec.commands[i++]!.command);
  sim.step();
  if (sim.tick % every !== 0) continue;
  const people = sim.people.map((p) => `${p.id}@${p.pos.x.toFixed(1)},${p.pos.y.toFixed(1)}${p.leaving ? " leaving" : ""}`).join(" ");
  console.log(`--- tick ${sim.tick}  delivered ${sim.metrics.tonnesDelivered} t  ${people}`);
  for (const m of sim.machines) {
    const job = m.job ? `${m.job.type}${"phase" in m.job ? ":" + m.job.phase : ""}` : "-";
    console.log(`  ${m.id.padEnd(3)} ${m.state.padEnd(10)} @${m.cell.x},${m.cell.y}  job=${job} path=${m.pathIndex}/${m.path.length} wait=${m.waitTicks}${m.hold ? " hold" : ""}${m.pendingDecision ? " asks " + m.pendingDecision : ""}  "${m.thought}"`);
  }
  console.log("  tasks:", sim.tasks.map((t) => `${t.spec.id}:${t.status}${t.note ? ` (${t.note})` : ""}`).join(", "));
  const debris = [...sim.world.debrisCells.keys()].map((k) => `${k % 4096},${Math.floor(k / 4096)}`).join(" ");
  const ops = sim.operatorRequests().map((d) => `${d.id}:${d.kind}:${d.machineId}`).join(" ");
  console.log(`  debris: ${debris || "-"}  operator: ${ops || "-"}`);
}
console.log(`end tick ${sim.tick}  state ${fingerprint(sim)}${rec.endHash ? `  (recorded ${rec.endHash}${rec.endHash === fingerprint(sim) ? ", same" : ", differs"})` : ""}`);
