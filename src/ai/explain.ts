/**
 * "Why?" for one machine: facts read straight from the simulation's typed state,
 * then an explanation built only from those facts. Offline, a template picks the
 * deciding facts; with an API key, Claude may phrase it, but must cite the facts
 * it used (by number), so every sentence can be traced to state.
 */
import { CELL_METERS, type Cell } from "../sim/grid";
import type { Simulation } from "../sim/simulation";
import { type Machine, TICK_HZ } from "../sim/types";

export interface Fact {
  /** What kind of fact, for picking the deciding one. */
  kind: "state" | "job" | "task" | "wait" | "safety" | "link" | "weather" | "decision" | "event" | "load";
  text: string;
}

export interface Explanation {
  machineId: string;
  tick: number;
  facts: Fact[];
  /** Plain-language answer. */
  answer: string;
  /** Indexes into `facts` the answer rests on. */
  cites: number[];
  source: "template" | "llm";
}

const at = (c: Cell) => `(${c.x},${c.y})`;
const secs = (ticks: number) => `${Math.max(0, Math.round(ticks / TICK_HZ))} s`;

function describeJob(sim: Simulation, m: Machine): string | null {
  const j = m.job;
  if (!j) return null;
  switch (j.type) {
    case "haul": {
      const pile = sim.pile(j.pileId)?.def.name ?? j.pileId;
      const dump = sim.dump(j.dumpId)?.def.name ?? j.dumpId;
      const phase = { to_pile: `driving to ${pile} to load`, loading: `at ${pile}, being loaded`, to_dump: `carrying a load to ${dump}`, dumping: `tipping at ${dump}` }[j.phase];
      return `Job: haul trip for task ${j.taskId}, ${phase} (loading spot ${at(j.spot)}).`;
    }
    case "serve":
      return `Job: loading trucks at ${sim.pile(j.pileId)?.def.name ?? j.pileId}, ${j.phase === "to_spot" ? `driving to its spot ${at(j.spot)}` : "working"}.`;
    case "clear":
      return `Job: clearing ${j.targetId} for task ${j.taskId}, ${j.phase === "to_spot" ? "driving to the work spot" : `digging (${Math.round(j.progress * 100)}%)`}.`;
    case "muck": {
      const dump = sim.dump(j.dumpId)?.def.name ?? j.dumpId;
      const phase = { to_exc: `driving to the excavator at ${at(j.spot)}`, loading: "beside the excavator, being loaded with rock", to_dump: `carrying the rock to ${dump}`, dumping: `tipping the rock at ${dump}` }[j.phase];
      return `Job: carrying rock from ${j.targetId} for task ${j.taskId}, ${phase}.`;
    }
    case "dispose":
      return `Job: tipping a leftover load at ${sim.dump(j.dumpId)?.def.name ?? j.dumpId} (${j.phase === "to_dump" ? "on the way" : "tipping"}).`;
    case "survey":
      return `Job: survey flight for task ${j.taskId}, waypoint ${j.index + 1} of ${j.waypoints.length}.`;
    case "patrol":
      return "Job: patrolling the active haul routes to keep the shared map fresh.";
    case "park":
      return `Job: park at ${at(j.spot)}${j.taskId ? ` (task ${j.taskId})` : " (nothing else to do)"}.`;
    case "refuel":
      return `Job: refuelling at the fuel bay ${at(j.spot)} (${j.phase === "to_bay" ? "on the way" : "filling"}); it had ${Math.round(j.from * 100)}% when it left.`;
    case "service":
      return `Job: workshop service (${j.reason}), ${j.phase === "to_bay" ? "on the way" : `${secs(j.timer)} left`}.`;
  }
}

/** The job as a verb phrase: "T1 is <phrase>." */
function jobPhrase(sim: Simulation, m: Machine): string {
  const j = m.job!;
  switch (j.type) {
    case "haul": {
      const pile = sim.pile(j.pileId)?.def.name ?? j.pileId;
      const dump = sim.dump(j.dumpId)?.def.name ?? j.dumpId;
      return {
        to_pile: `driving to ${pile} for its next load (task ${j.taskId}); it won this trip in the auction`,
        loading: `at ${pile} being loaded (task ${j.taskId})`,
        to_dump: `carrying its load to ${dump} (task ${j.taskId})`,
        dumping: `tipping its load at ${dump} (task ${j.taskId})`,
      }[j.phase];
    }
    case "serve":
      return j.phase === "to_spot" ? `driving to ${sim.pile(j.pileId)?.def.name ?? j.pileId} to load trucks there` : `loading trucks at ${sim.pile(j.pileId)?.def.name ?? j.pileId}`;
    case "clear":
      return j.phase === "to_spot" ? `on its way to clear ${j.targetId}` : `digging out ${j.targetId} (${Math.round(j.progress * 100)}% done)`;
    case "muck":
      return {
        to_exc: `driving to the excavator to carry rock away from ${j.targetId} (task ${j.taskId})`,
        loading: `beside the excavator, being loaded with rock from ${j.targetId}`,
        to_dump: `carrying rock from ${j.targetId} to ${sim.dump(j.dumpId)?.def.name ?? j.dumpId}`,
        dumping: `tipping rock from ${j.targetId} at ${sim.dump(j.dumpId)?.def.name ?? j.dumpId}`,
      }[j.phase];
    case "dispose":
      return "getting rid of a leftover load from a cancelled trip";
    case "survey":
      return `flying a survey, waypoint ${j.index + 1} of ${j.waypoints.length}`;
    case "patrol":
      return "patrolling the haul routes so the shared map stays fresh";
    case "park":
      return j.taskId ? `parking at ${at(j.spot)} as the mission asks` : `heading to its parking spot ${at(j.spot)}: nothing else to do`;
    case "refuel":
      return j.phase === "to_bay" ? `going to refuel: it had ${Math.round(j.from * 100)}%, too little for another full job` : "filling up at the fuel bay";
    case "service":
      return j.phase === "to_bay" ? `going to the workshop: ${j.reason}` : `in the workshop: ${j.reason}`;
  }
}

/** Everything the explanation may use, as short sentences. Order matters only for display. */
export function machineFacts(sim: Simulation, id: string): Fact[] {
  const m = sim.machine(id);
  if (!m) return [];
  const facts: Fact[] = [];
  facts.push({ kind: "state", text: `${m.id} (${m.name}) is ${m.state.replace("_", " ")} at ${at(m.cell)}, ${(m.speed * CELL_METERS * 3.6).toFixed(0)} km/h. Its own words: "${m.thought}"` });
  if (m.broken) facts.push({ kind: "state", text: `${m.id} is broken down (hydraulic failure) and out of service until repaired.` });
  if (m.commsLost) facts.push({ kind: "link", text: `${m.id} has no radio link to the site controller for another ${secs(m.commsLost.until - sim.tick)}. Without it, it gets no reservations or jobs, so it holds still; its scans don't reach the shared map.` });

  if (!m.spec.flies && m.kind !== "water")
    facts.push({
      kind: "state",
      text: `${m.id} has ${Math.round(m.fuel * 100)}% fuel; hydraulic oil at ${m.hydTemp.toFixed(0)} °C (normal up to 75, no new work from 85, sent to the workshop at 95, fails at 110).`,
    });
  const job = describeJob(sim, m);
  if (job) facts.push({ kind: "job", text: job });
  else if (!m.broken && !m.commsLost) facts.push({ kind: "job", text: `${m.id} has no job.` });
  if (m.load) facts.push({ kind: "load", text: `Carrying ${m.load.tonnes.toFixed(0)} t of ${m.load.material}.` });

  const taskId = m.job && "taskId" in m.job ? m.job.taskId : null;
  const task = taskId ? sim.tasks.find((t) => t.spec.id === taskId) : null;
  if (task) {
    const progress = task.spec.kind === "haul" ? `, ${task.delivered.toFixed(0)}/${task.spec.tonnes} t delivered` : "";
    facts.push({ kind: "task", text: `Task ${task.spec.id} is ${task.status}${progress}${task.note ? `; note: "${task.note}"` : ""}.` });
  }

  // What it is waiting for: the next cell of its path and who holds it.
  const next = m.path[m.pathIndex + 1];
  if (next && !m.broken && !m.commsLost) {
    const owner = sim.traffic.ownerOf(next.x, next.y);
    if (owner && owner !== m.id) {
      const o = sim.machine(owner);
      facts.push({ kind: "wait", text: `The next cell on its route, ${at(next)}, is reserved by ${owner}${o ? ` (${o.state.replace("_", " ")}: "${o.thought}")` : ""}. Cells are exclusive, so it can't move until ${owner} leaves.` });
    } else if (!sim.truth.passable(next.x, next.y) && m.speed < 0.01) {
      facts.push({ kind: "wait", text: `Something physically blocks the next cell ${at(next)} that the shared map doesn't know about yet.` });
    }
    const corridor = sim.traffic.corridorOf(next);
    const inside = sim.traffic.corridorOf(m.cell);
    if (corridor && corridor !== inside && corridor.occupants.size > 0) {
      const others = [...corridor.occupants].filter((x) => x !== m.id);
      if (others.length) facts.push({ kind: "wait", text: `The one-lane ramp ahead is in use by ${others.join(", ")}; traffic there runs one direction at a time.` });
    }
    if (m.path.length) facts.push({ kind: "job", text: `Route: ${m.path.length - m.pathIndex - 1} cells to ${at(m.path[m.path.length - 1]!)}.` });
  }

  // Safety: what its sensors and the shared map say is close.
  if (!m.spec.flies && !m.broken) {
    let nearest: { id: string; d: number; cls: string; conf: number } | null = null;
    for (const t of sim.world.tracks) {
      if (t.cls === "debris") continue;
      const d = Math.hypot(t.pos.x - m.pos.x, t.pos.y - m.pos.y);
      if (d < 6 && (!nearest || d < nearest.d)) nearest = { id: t.id, d, cls: t.cls, conf: t.confidence };
    }
    if (nearest) facts.push({ kind: "safety", text: `Shared map: ${nearest.cls} track ${nearest.id} ${(nearest.d * CELL_METERS).toFixed(0)} m away (confidence ${Math.round(nearest.conf * 100)}%). It stops for a person within ${(2.2 * CELL_METERS).toFixed(0)} m ahead.` });
    if (Number.isFinite(m.proximity)) facts.push({ kind: "safety", text: `Its 360° proximity sensor has a return ${(m.proximity * CELL_METERS).toFixed(0)} m away.` });
  }
  if (m.sensorFault) {
    facts.push({
      kind: "weather",
      text: `Its ${m.sensorFault} has failed: ${m.sensorFault === "lidar" ? "cameras only, at half the reach" : "it sees shapes but can't classify them, so unknown objects count as people"}. It runs at ${Math.round(sim.sightSpeedFactor(m) * 100)}% speed${sim.escorted(m) ? ", with the drone overhead watching the road ahead" : ""} until the workshop replaces it.`,
    });
  }
  if (sim.dust > 0 || sim.rain > 0 || sim.night) {
    const what = [sim.dust > 0 && `dust ${Math.round(sim.dust * 100)}%`, sim.rain > 0 && `rain ${Math.round(sim.rain * 100)}%`, sim.night && "night"].filter(Boolean).join(", ");
    const wet = sim.rain > 0 ? ` On wet roads it needs ${Math.round(sim.stopDistance() * CELL_METERS)} m to stop.` : "";
    const speed = m.spec.flies ? 1 : sim.sightSpeedFactor(m) * sim.tractionFactor();
    facts.push({ kind: "weather", text: `${what[0]!.toUpperCase()}${what.slice(1)}: its sensors reach ${Math.round(m.spec.sensorRange * sim.sensorFactor(m) * CELL_METERS)} of ${m.spec.sensorRange * CELL_METERS} m.${wet} It runs at ${Math.round(speed * 100)}% speed to stop within what it sees.` });
  }

  // Its last decision (System 1) and recent events about it.
  const last = [...sim.decisionLog].reverse().find((d) => d.request.machineId === m.id);
  if (last) {
    facts.push({
      kind: "decision",
      text: `Last decision, ${secs(sim.tick - last.request.tick)} ago (${last.request.kind.replace("_", " ")}): "${last.request.question}" → ${last.result.choice} by ${last.result.provider}${last.escalated ? " (escalated)" : ""}, because: ${last.result.rationale}`,
    });
  }
  const recent = sim.events.filter((e) => e.machineId === m.id || e.text.startsWith(`${m.id} `)).slice(-3);
  for (const e of recent) facts.push({ kind: "event", text: `${secs(sim.tick - e.tick)} ago: ${e.text}` });
  return facts;
}

/** Template explanation: the deciding fact first, then what follows from it. */
export function explainOffline(sim: Simulation, id: string): Explanation {
  const m = sim.machine(id)!;
  const facts = machineFacts(sim, id);
  const find = (k: Fact["kind"], re?: RegExp) => facts.findIndex((f) => f.kind === k && (!re || re.test(f.text)));
  const cites: number[] = [];
  const say: string[] = [];
  const use = (i: number, text: string) => {
    if (i >= 0) cites.push(i);
    say.push(text);
  };
  const jobI = find("job");
  const taskI = find("task");
  const waitI = find("wait");
  const linkI = find("link");
  const weatherI = find("weather");
  const decisionI = find("decision");

  if (m.broken) {
    use(find("state", /broken/), `${m.id} is broken down. Its work went back to the auction and the rest of the fleet routes around it until someone repairs it.`);
  } else if (m.commsLost) {
    use(linkI, `${m.id} lost its radio link, so it did the safe thing: stopped in the one cell it already held. It can't get new reservations or jobs until the link returns, in ${secs(m.commsLost.until - sim.tick)}.`);
  } else if (m.state === "estop") {
    const s = find("safety");
    use(s, `${m.id} is in an emergency stop: ${m.thought.replace(/\.$/, "")}. It resumes on its own once the area has been clear for 1.5 s.`);
  } else if (m.state === "awaiting_decision" || m.state === "awaiting_operator") {
    use(decisionI, m.state === "awaiting_operator" ? `${m.id} handed a decision to the remote operator because the engine wasn't confident enough. It holds until someone answers.` : `${m.id} is waiting for its decision engine to answer.`);
  } else if (m.state === "queued" && waitI >= 0) {
    const w = facts[waitI]!.text;
    use(waitI, `${m.id} is waiting, not stuck: ${w[0]!.toLowerCase()}${w.slice(1)}`);
    if (m.job) use(jobI, `It is ${jobPhrase(sim, m)}.`);
  } else if (m.job) {
    use(jobI, `${m.id} is ${jobPhrase(sim, m)}.`);
  } else {
    use(jobI, `${m.id} has nothing to do right now, so it parks rather than block a road. The auction will give it the next trip it can do cheapest.`);
  }
  if (taskI >= 0 && /note: "(stalled|waiting)/.test(facts[taskI]!.text)) use(taskI, `Its task reports: ${facts[taskI]!.text.split('note: "')[1]!.replace(/"\.$/, "")}.`);
  const moving = m.speed > 0.01 || m.state === "driving" || m.state === "queued";
  if (weatherI >= 0 && moving && sim.sightSpeedFactor(m) < 1 && !m.broken && !m.commsLost) use(weatherI, `It is slower than usual: ${facts[weatherI]!.text}`);
  const lastTick = [...sim.decisionLog].reverse().find((d) => d.request.machineId === m.id)?.request.tick ?? -1e9;
  if (decisionI >= 0 && sim.tick - lastTick < 600 && !say.some((s) => s.includes("decision"))) {
    use(decisionI, `Recently: ${facts[decisionI]!.text}`);
  }
  return { machineId: id, tick: sim.tick, facts, answer: say.join(" "), cites: [...new Set(cites)], source: "template" };
}
