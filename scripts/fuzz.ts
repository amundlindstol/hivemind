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
// FUZZ_SITE=mine fuzzes the open-cut mine; the prompts differ only where the layouts do.
const SITE = process.env.FUZZ_SITE === "mine" ? "mine" : "quarry";
// Ticks a mission may take. The mine's detours (a no-go ramp, the rockfall) make its runs longer;
// a real stall is caught sooner by the silent-stall check below.
// Rain, night and dust compound (a downpour in heavy dust runs at ~22% speed), so allow slow runs time to finish.
// Generous: with breakdowns, weather and operator drawings piled up, a seed can need nearly an hour of site time.
const LIMIT = Number(process.env.FUZZ_LIMIT ?? 40000);
if (SITE === "mine") prompts[3] = "Haul 150 t from pile B to spoil and 150 t from pile A to the crusher, avoid the west ramp, then park";
const setTimeoutTick: [number, string][] = [];
/** Undo of operator drawings (zones removed, machines released), by tick. */
const undoAt: [number, () => void][] = [];
const n = Number(process.argv[2] ?? 20);
// `npm run fuzz -- 100 71` runs only seed 71 (of the first 100), for debugging.
const only = process.argv[3] ? Number(process.argv[3]) : null;
let fails = 0;
let totalIncidents = 0;
for (let seed = 1; seed <= n; seed++) {
  if (only !== null && seed !== only) continue;
  const r = new Rng(seed * 977);
  // Drawing events draw from their own stream, so the other events of a seed stay as they were.
  const rd = new Rng(seed * 7919 + 13);
  const sim = new Simulation({ seed, site: SITE });
  const prompt = prompts[seed % prompts.length]!;
  sim.enqueue({ type: "applyPlan", missionId: "m", prompt, plan: planOffline(prompt, sim).plan, source: "offline" });
  const events: string[] = [];
  // Every third seed, the operator changes their mind mid-run: cancel and start another mission.
  const switchAt = seed % 3 === 0 ? r.int(10, 60) * 50 : -1;
  let done = false;
  // Invariant: an open haul task never goes long without a delivery unless its note says why.
  const lastProgress = new Map<string, { tick: number; delivered: number }>();
  let silentStall = "";
  for (let t = 0; t < LIMIT && !done; t += 50) {
    for (const task of sim.tasks) {
      if (task.spec.kind !== "haul" || (task.status !== "open" && task.status !== "active")) continue;
      const k = `${sim.mission?.id}:${task.spec.id}`;
      const lp = lastProgress.get(k);
      if (!lp || task.delivered > lp.delivered || task.note.startsWith("stalled") || task.note.startsWith("slowed") || task.note.startsWith("waiting:")) lastProgress.set(k, { tick: sim.tick, delivered: task.delivered });
      else if (sim.tick - lp.tick > 3600 && !silentStall) silentStall = `${task.spec.id} no delivery for 6 min at t=${sim.seconds.toFixed(0)}s, no explanation`;
    }
    if (t === switchAt) {
      // Half of them cancel first; the others replace the running mission directly.
      if (seed % 6 !== 0) sim.enqueue({ type: "cancelMission" });
      const next = prompts[(seed + 1) % prompts.length]!;
      sim.enqueue({ type: "applyPlan", missionId: "m2", prompt: next, plan: planOffline(next, sim).plan, source: "offline" });
      events.push(`switch@${t}`);
    }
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
      setTimeoutTick.push([t + 50 * r.int(12, 60), id]);
    }
    // FUZZ_NO_DUST=1 reproduces the scenarios of builds before dust existed.
    if (!process.env.FUZZ_NO_DUST && r.chance(0.006)) {
      const level = r.pick([0, 0.4, 0.8, 1]);
      sim.enqueue({ type: "setDust", level });
      events.push(`dust ${level}@${t}`);
    }
    // FUZZ_NO_WEATHER=1 likewise for rain and night.
    if (!process.env.FUZZ_NO_WEATHER && r.chance(0.006)) {
      if (r.chance(0.5)) {
        const rain = r.pick([0, 0.4, 0.8, 1]);
        sim.enqueue({ type: "setWeather", rain });
        events.push(`rain ${rain}@${t}`);
      } else {
        const night = r.chance(0.5);
        sim.enqueue({ type: "setWeather", night });
        events.push(`${night ? "night" : "day"}@${t}`);
      }
    }
    // FUZZ_NO_SENSORS=1 likewise for lidar and camera failures.
    if (!process.env.FUZZ_NO_SENSORS && r.chance(0.004)) {
      const m = r.pick(sim.machines.filter((m) => !m.spec.flies && m.kind !== "water"));
      const sensor = r.pick(["lidar", "camera"] as const);
      sim.enqueue({ type: "sensorFault", machineId: m.id, sensor });
      events.push(`${sensor} ${m.id}@${t}`);
    }
    // FUZZ_NO_ELECTRIC=1 likewise for battery-electric trucks.
    if (!process.env.FUZZ_NO_ELECTRIC && r.chance(0.003)) {
      const on = !sim.machines.some((m) => m.electric);
      sim.enqueue({ type: "setElectric", on });
      events.push(`${on ? "electric" : "diesel"}@${t}`);
    }
    // FUZZ_NO_DRAW=1 likewise for zones, roads and machines sent somewhere by the operator.
    if (!process.env.FUZZ_NO_DRAW) {
      if (rd.chance(0.004)) {
        const x0 = rd.int(1, 44);
        const y0 = rd.int(4, 28);
        const kind = rd.pick(["nogo", "slow"] as const);
        const id = `z${t}`;
        sim.enqueue({ type: "addZone", zone: { id, kind, rect: { x0, y0, x1: x0 + rd.int(0, 5), y1: y0 + rd.int(0, 5) }, speed: 0.5 } });
        events.push(`${kind} ${x0},${y0}@${t}`);
        undoAt.push([t + 50 * rd.int(6, 30), () => sim.enqueue({ type: "removeZone", id })]);
      }
      if (rd.chance(0.003)) {
        const a = { x: rd.int(2, 45), y: rd.int(4, 28) };
        const horizontal = rd.chance(0.5);
        const n = rd.int(3, 10);
        const cells = Array.from({ length: n }, (_, i) => (horizontal ? { x: a.x + i, y: a.y } : { x: a.x, y: a.y + i }));
        sim.enqueue({ type: "buildRoad", cells });
        events.push(`road ${a.x},${a.y}${horizontal ? "→" : "↓"}${n}@${t}`);
      }
      if (rd.chance(0.003)) {
        const m = rd.pick(sim.machines.filter((m) => m.kind !== "water"));
        const open: { x: number; y: number }[] = [];
        for (let y = 0; y < sim.truth.height; y++) for (let x = 0; x < sim.truth.width; x++) if (sim.world.believedPassable(x, y)) open.push({ x, y });
        const cell = rd.pick(open);
        sim.enqueue({ type: "sendMachine", machineId: m.id, cell });
        events.push(`send ${m.id} ${cell.x},${cell.y}@${t}`);
        undoAt.push([t + 50 * rd.int(6, 30), () => sim.enqueue({ type: "sendMachine", machineId: m.id, cell: null })]);
      }
    }
    // FUZZ_NO_COMMS=1 likewise for radio loss.
    if (!process.env.FUZZ_NO_COMMS && r.chance(0.008)) {
      const m = r.pick(sim.machines);
      const secs = r.int(5, 90);
      sim.enqueue({ type: "setComms", machineId: m.id, seconds: secs });
      events.push(`radio ${m.id} ${secs}s@${t}`);
    }
    // FUZZ_NO_MANUAL=1: no manned water truck and no operator takeovers.
    if (!process.env.FUZZ_NO_MANUAL) {
      if (r.chance(0.01)) {
        const on = !sim.machine("W1");
        sim.enqueue({ type: "setManned", on });
        events.push(`water ${on ? "on" : "off"}@${t}`);
      }
      const driven = sim.machines.find((m) => m.manual?.by === "operator");
      if (driven) {
        // A clumsy operator: random throttle and steering, handing back after a while.
        if (r.chance(0.08)) sim.enqueue({ type: "takeControl", machineId: driven.id, on: false });
        else sim.enqueue({ type: "drive", machineId: driven.id, throttle: r.pick([-1, 0, 1, 1]), steer: r.pick([-1, 0, 0, 1]) });
      } else if (r.chance(0.006)) {
        const m = r.pick(sim.machines.filter((m) => !m.spec.flies && m.kind !== "water" && !m.broken));
        sim.enqueue({ type: "takeControl", machineId: m.id, on: true });
        events.push(`takeover ${m.id}@${t}`);
      }
    }
    // FUZZ_NO_BLAST=1: no blasts.
    if (!process.env.FUZZ_NO_BLAST && !sim.blast && r.chance(0.004)) {
      const cell = { x: r.int(2, 46), y: r.int(1, 30) };
      const radius = r.int(1, 5);
      sim.enqueue({ type: "scheduleBlast", cell, radius, seconds: r.int(5, 40) });
      events.push(`blast ${cell.x},${cell.y} r${radius}@${t}`);
    }
    // FUZZ_NO_FAULT=1: no hydraulic faults.
    if (!process.env.FUZZ_NO_FAULT && r.chance(0.005)) {
      const m = r.pick(sim.machines.filter((m) => !m.spec.flies && m.kind !== "water"));
      sim.enqueue({ type: "injectFault", machineId: m.id });
      events.push(`fault ${m.id}@${t}`);
    }
    for (const [tt, id] of setTimeoutTick) if (tt === t) sim.enqueue({ type: "repairMachine", machineId: id });
    for (const [tt, undo] of undoAt) if (tt === t) undo();
    if (t === 9000) sim.enqueue({ type: "removePeople" });
    runHeadless(sim, 50, { operatorDelayTicks: 60 });
    if (only !== null && process.env.FUZZ_WATCH && t % 250 === 0) {
      const ids = process.env.FUZZ_WATCH.split(",");
      console.log(`t=${t} ` + sim.machines.filter((m) => ids.includes(m.id)).map((m) => `${m.id} ${m.state} @${m.cell.x},${m.cell.y} wait=${m.waitTicks} goal=${m.goal?.x},${m.goal?.y} path=${m.path.slice(m.pathIndex, m.pathIndex + 4).map((c) => `${c.x},${c.y}`).join(" ")} hold=${m.hold ? `${m.hold.cell.x},${m.hold.cell.y}` : "-"} rc=${m.replanCooldown} | ${m.thought}`).join("\n     "));
    }
    if (only !== null && process.env.FUZZ_DUMP && t === Number(process.env.FUZZ_DUMP)) {
      // Fleet's map (k), truth (t) and no-go (n) around the watched machine.
      const m = sim.machine((process.env.FUZZ_WATCH ?? "T1").split(",")[0]!)!;
      for (let y = m.cell.y - 4; y <= m.cell.y + 4; y++) {
        let row = `   ${String(y).padStart(2)} `;
        for (let x = m.cell.x - 10; x <= m.cell.x + 10; x++) {
          if (!sim.truth.inBounds(x, y)) row += " ";
          else row += x === m.cell.x && y === m.cell.y ? "@" : sim.isNoGo(x, y) ? "n" : sim.world.believedPassable(x, y) ? "." : "#";
        }
        console.log(row);
      }
      console.log(`   cost home ${(sim as unknown as { cost(a: unknown, b: unknown): number }).cost(m.cell, m.home)} berth ${[...m.berth.keys()].length}`);
    }
    if (only !== null && process.env.FUZZ_TRACE && t % Number(process.env.FUZZ_TRACE_EVERY ?? 1000) === 0) {
      console.log(`t=${t} ` + sim.tasks.map((k) => `${k.spec.id}:${k.status}:${k.delivered}:${k.note}`).join(" | "));
      console.log("   " + sim.machines.map((m) => `${m.id}:${m.state}@${m.cell.x},${m.cell.y}:${m.job?.type ?? "-"}/${(m.job as { phase?: string } | null)?.phase ?? ""}`).join(" "));
      const zones = sim.userZones.map((z) => `${z.id}:${z.kind}:${z.rect.x0},${z.rect.y0}-${z.rect.x1},${z.rect.y1}`).join(" ");
      const debris = [...sim.world.debrisCells.keys()].map((k) => `${k % 4096},${Math.floor(k / 4096)}`).join(" ");
      const open = sim.clearTargets
        .filter((c) => !c.cleared)
        .map((c) => `${c.def.id}[${c.def.cells.map((x) => `${x.x},${x.y}`).join(" ")}]:${sim.tasks.filter((k) => k.spec.kind === "clear" && k.spec.target === c.def.id).map((k) => k.status).join("/") || "no task"}`)
        .join(" ");
      console.log(`   zones ${zones || "-"} | known debris ${debris || "-"} | uncleared ${open || "-"} | blast ${sim.blast ? sim.blast.phase : "-"}`);
    }
    done = sim.mission?.doneTick != null && (switchAt < 0 || sim.mission.id === "m2");
  }
  setTimeoutTick.length = 0;
  undoAt.length = 0;
  totalIncidents += sim.metrics.incidents;
  const status = !done ? "STUCK" : silentStall ? "SLOW " : "ok ";
  if (!done || silentStall) fails++;
  if (silentStall) console.log(`   silent stall: ${silentStall}`);
  if (only !== null) for (const e of sim.events) if (e.text.includes("INCIDENT")) console.log(`   ${e.tick} ${e.text}`);
  console.log(`seed ${seed} ${status} t=${sim.seconds.toFixed(0)}s delivered=${sim.metrics.tonnesDelivered} inc=${sim.metrics.incidents} dec=${sim.metrics.decisions} op=${sim.metrics.operatorCalls} ${events.join(" ")}`);
  if (!done && only !== null) {
    console.log("piles", sim.piles.map((p) => `${p.def.id}:${p.tonnes.toFixed(1)}`).join(" "), "dust", sim.dust, "inFlight", sim.tasks.map((t) => `${t.spec.id}:${t.inFlight}`).join(" "), "loads", sim.machines.map((m) => `${m.id}:${m.load?.tonnes ?? 0}`).join(" "));
    console.log(sim.events.slice(-30).map((e) => `   ${e.tick} ${e.kind} ${e.text}`).join("\n"));
    console.log("   X1 job", JSON.stringify(sim.machine("X1")?.job), "goal", JSON.stringify(sim.machine("X1")?.goal), "debris", JSON.stringify(sim.clearTargets.map((c) => [c.def.id, c.cleared, c.def.cells, (c.def as any).workSpot])));
    for (const m of sim.machines) console.log(`   held ${m.id}: ${[...sim.traffic.heldBy(m.id)].map((k) => `${k % 4096},${Math.floor(k / 4096)}`).join(" ")} path=${m.path.slice(m.pathIndex, m.pathIndex + 4).map((c) => `${c.x},${c.y}`).join(" ")}`);
  }
  if (!done) {
    for (const t of sim.tasks) console.log(`   ${t.spec.id} ${t.status} ${t.delivered}/${(t.spec as any).tonnes ?? ""} ${t.note}`);
    for (const m of sim.machines) console.log(`   ${m.id} ${m.state} @${m.cell.x},${m.cell.y} job=${m.job?.type}/${(m.job as any)?.phase} | ${m.thought}`);
  }
}

console.log(`\n${n - fails}/${n} finished, incidents=${totalIncidents}`);
if (fails > 0 || totalIncidents > 0) process.exit(1);
