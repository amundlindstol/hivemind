/** Fuzz: many seeds, random disruptions; report missions that fail to finish. */
import { planOffline } from "../src/ai/offlinePlanner";
import { runHeadless } from "../src/sim/headless";
import { Rng } from "../src/sim/rng";
import { Simulation } from "../src/sim/simulation";

const prompts = [
  "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.",
  "Move 120 t of sand from pile B to the spoil dump and 90 t of rock from pile C to the crusher, then park",
  "Clear the rockfall, then haul 180 t gravel from pile A to the crusher using 3 trucks, then park",
  "Haul 150 t from pile B to spoil and 150 t from pile A to the crusher, avoid the north road, then park",
];
const setTimeoutTick: [number, string][] = [];
const n = Number(process.argv[2] ?? 20);
let fails = 0;
let totalIncidents = 0;
for (let seed = 1; seed <= n; seed++) {
  const r = new Rng(seed * 977);
  const sim = new Simulation({ seed });
  const prompt = prompts[seed % prompts.length]!;
  sim.enqueue({ type: "applyPlan", missionId: "m", prompt, plan: planOffline(prompt, sim).plan, source: "offline" });
  const events: string[] = [];
  let done = false;
  for (let t = 0; t < 20000 && !done; t += 50) {
    if (r.chance(0.02)) {
      const c = { x: r.int(2, 46), y: r.int(6, 28) };
      sim.enqueue({ type: "spawnPerson", cell: c });
      events.push(`person@${t}`);
    }
    if (r.chance(0.015)) {
      const roads: { x: number; y: number }[] = [];
      for (let y = 0; y < 32; y++) for (let x = 0; x < 48; x++) if (sim.truth.get(x, y) === 1) roads.push({ x, y });
      const c = r.pick(roads);
      sim.enqueue({ type: "placeDebris", cell: c });
      events.push(`debris@${t}:${c.x},${c.y}`);
    }
    if (r.chance(0.008)) {
      const m = r.pick(sim.machines.filter((m) => !m.broken && m.kind !== "drone"));
      sim.enqueue({ type: "breakMachine", machineId: m.id });
      events.push(`break ${m.id}@${t}`);
      const id = m.id;
      setTimeoutTick.push([t + 600, id]);
    }
    for (const [tt, id] of setTimeoutTick) if (tt === t) sim.enqueue({ type: "repairMachine", machineId: id });
    if (t === 9000) sim.enqueue({ type: "removePeople" });
    runHeadless(sim, 50, { operatorDelayTicks: 60 });
    done = sim.mission?.doneTick != null;
  }
  setTimeoutTick.length = 0;
  totalIncidents += sim.metrics.incidents;
  const status = done ? "ok " : "STUCK";
  if (!done) fails++;
  console.log(`seed ${seed} ${status} t=${sim.seconds.toFixed(0)}s delivered=${sim.metrics.tonnesDelivered} inc=${sim.metrics.incidents} dec=${sim.metrics.decisions} op=${sim.metrics.operatorCalls} ${events.join(" ")}`);
  if (!done) {
    for (const t of sim.tasks) console.log(`   ${t.spec.id} ${t.status} ${t.delivered}/${(t.spec as any).tonnes ?? ""} ${t.note}`);
    for (const m of sim.machines) console.log(`   ${m.id} ${m.state} @${m.cell.x},${m.cell.y} job=${m.job?.type}/${(m.job as any)?.phase} | ${m.thought}`);
  }
}

console.log(`\n${n - fails}/${n} finished, incidents=${totalIncidents}`);
if (fails > 0 || totalIncidents > 0) process.exit(1);
