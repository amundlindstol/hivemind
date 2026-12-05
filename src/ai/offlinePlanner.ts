/**
 * Offline "System 2" fallback: a small deterministic parser from natural
 * language to the same typed MissionPlan the LLM produces. It keeps the demo
 * fully functional without an API key, and it is a useful baseline to compare
 * the LLM against. It is intentionally simple: the LLM handles phrasing this
 * cannot.
 */
import { findPath } from "../sim/pathfinding";
import type { Simulation } from "../sim/simulation";
import type { MissionPlan, TaskSpec } from "./schema";

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  a: 1,
  an: 1,
};

const MATERIAL_TO_PILE: Array<[RegExp, string]> = [
  [/\bgravel\b/, "A"],
  [/\bsand\b/, "B"],
  [/\b(blasted\s+)?rock(s)?\b(?!\s*fall)/, "C"],
];

const ZONE_WORDS: Array<[RegExp, string]> = [
  [/\bwest(ern)?\s+ramp\b/, "west-ramp"],
  [/\beast(ern)?\s+ramp\b/, "east-ramp"],
  [/\bramp\b/, "ramp"],
  [/\bpit\s+(haul\s+)?road\b/, "pit-road"],
  [/\bcrusher\s+road\b/, "crusher-road"],
  [/\bnorth(ern)?\s+road\b/, "north-road"],
  [/\beast(ern)?\s+road\b/, "east-road"],
  [/\bmain\s+road\b/, "main-road"],
  [/\bpit\b/, "pit"],
  [/\bcrusher\s+bay\b/, "crusher-bay"],
  [/\bspoil(\s+(dump|area))?\b/, "spoil-area"],
  [/\bdepot\b/, "depot"],
  [/\bwest(ern)?\s+spur\b/, "west-spur"],
];

/** The zone words that name a zone on this site. */
const zoneWords = (sim: Simulation) => ZONE_WORDS.filter(([, z]) => sim.site.zones.some((zz) => zz.id === z));

export interface OfflinePlanResult {
  plan: MissionPlan;
  understood: string[];
}

export function planOffline(prompt: string, sim: Simulation): OfflinePlanResult {
  const text = prompt.toLowerCase().replace(/[’']/g, "'");
  const understood: string[] = [];
  const tasks: TaskSpec[] = [];
  const noGoZones: string[] = [];
  const notes: string[] = [];

  // --- No-go zones are global constraints; extract and strip them first.
  let rest = text;
  const noGoRe = /\b(avoid|stay (?:out of|away from|off)|keep (?:out of|off|away from)|don't (?:use|enter|drive (?:on|through))|do not (?:use|enter)|close|closed|no-go(?: zone)?(?: on| for)?)\s+(?:the\s+)?([a-z\s-]{2,30}?)(?=[,.;]|\band\b|\bthen\b|$)/g;
  for (const m of text.matchAll(noGoRe)) {
    const phrase = m[2] ?? "";
    for (const [re, zone] of zoneWords(sim)) {
      if (re.test(phrase) && !noGoZones.includes(zone)) {
        noGoZones.push(zone);
        understood.push(`no-go: ${zone}`);
      }
    }
    rest = rest.replace(m[0], " ");
  }

  // --- Split into ordered clauses.
  const clauses = rest
    .split(/\bthen\b|\bafter that\b|\bafterwards\b|\bonce (?:that's|that is) done\b|;|\.(?=\s|$)|\n/)
    .flatMap((c) => c.split(/,\s*(?=(?:and\s+)?(?:clear|haul|move|survey|scan|park|load|bring|take|send|dig|open)\b)/))
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  const seq = /\bthen\b|\bafter that\b|\bafterwards\b|\bonce\b|\bbefore\b|\bfirst\b/.test(text);
  let prevIds: string[] = [];
  const counters = new Map<string, number>();
  const nextId = (base: string) => {
    const n = (counters.get(base) ?? 0) + 1;
    counters.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  };

  const committed = new Map<string, number>();

  for (const clause of clauses) {
    const before: TaskSpec[] = [];
    const dependsOn = seq ? [...prevIds] : [];

    // Clearing.
    if (/\b(clear|open( up)?|remove|dig out|unblock)\b/.test(clause)) {
      const targets = clearTargetsIn(clause, sim);
      for (const target of targets) {
        if (tasks.some((t) => t.kind === "clear" && t.target === target)) continue;
        const id = nextId(`clear-${target.replace(/^rockfall-/, "")}`.slice(0, 32));
        before.push({ id, kind: "clear", target, dependsOn });
        understood.push(`clear ${target}`);
      }
    }

    // Survey.
    if (/\b(survey|scan|inspect|map|fly|check)\b/.test(clause)) {
      const zones = zoneWords(sim).filter(([re]) => re.test(clause)).map(([, z]) => z);
      const zone = zones[0] ?? (/\b(whole|entire|site)\b/.test(clause) ? "pit" : "pit");
      before.push({ id: nextId(`survey-${zone}`), kind: "survey", zone, dependsOn });
      understood.push(`survey ${zone}`);
    }

    // Hauling.
    if (/\b(haul|move|load|bring|take|transport|carry|deliver|feed|ship)\b/.test(clause) || /\b\d+\s*(t|tons?|tonnes?)\b/.test(clause)) {
      const piles = pilesIn(clause);
      for (const pileId of piles.length ? piles : []) {
        const pile = sim.pile(pileId);
        if (!pile) continue;
        const available = Math.max(0, pile.tonnes - (committed.get(pileId) ?? 0));
        if (available <= 0.5) {
          notes.push(`Pile ${pileId} has nothing left to haul.`);
          continue;
        }
        let tonnes = tonnesIn(clause) ?? (/\b(everything|whole|entire|empty)\b|\ball\b(?!\s+(?:the\s+|available\s+|of the\s+)?(?:trucks?|haulers?|machines))/.test(clause) ? available : Math.min(120, available));
        if (tonnes > available) {
          notes.push(`Asked for ${tonnes} t from pile ${pileId}, but only ${available.toFixed(0)} t is available; capped.`);
          tonnes = available;
        }
        tonnes = Math.round(tonnes);
        if (tonnes <= 0) {
          notes.push(`Nothing to haul from pile ${pileId}: the request was for 0 t.`);
          continue;
        }
        committed.set(pileId, (committed.get(pileId) ?? 0) + tonnes);
        const to = destinationIn(clause, pile.def.material, sim);
        if (/\bcrusher\b/.test(clause) && !/\b(spoil|dump)\b/.test(clause) && to !== "crusher") notes.push(`The crusher doesn't take ${pile.def.material}; sending it to the spoil dump instead.`);
        const priority = /\b(urgent|asap|immediately|rush|priority|first)\b/.test(clause) ? 5 : 3;
        const working = sim.machines.filter((m) => m.kind === "truck" && !m.broken).length || 1;
        const allTrucks = /\b(all|every|each)\s+(?:the\s+|available\s+|of the\s+)?(?:trucks?|haulers?)\b|\bwhole fleet\b/.test(clause);
        const maxTrucks = allTrucks ? working : (trucksIn(clause) ?? Math.min(3, working));
        before.push({
          id: nextId(`haul-${pileId.toLowerCase()}`),
          kind: "haul",
          from: pileId,
          to,
          tonnes,
          priority,
          maxTrucks: Math.max(1, maxTrucks),
          dependsOn,
        });
        understood.push(`haul ${tonnes} t ${pileId}→${to}`);
      }
    }

    // Parking.
    if (/\b(park|go home|return to (the )?depot|end of (the )?shift|stand down|call it a day|shut down|stop (everything|all|work)|halt)\b/.test(clause)) {
      const all = [...tasks, ...before].map((t) => t.id);
      before.push({ id: "park", kind: "park", dependsOn: all });
      understood.push("park when done");
    }

    // Clauses that describe one step happening in parallel keep the same deps.
    if (before.length) {
      tasks.push(...before);
      prevIds = before.map((t) => t.id);
    }
  }

  // If any haul needs a route only an uncleared target opens, and there is a
  // clear task for it, make the haul wait for the clearing.
  for (const t of tasks) {
    if (t.kind !== "haul") continue;
    if (hasRoute(sim, t.from, t.to)) continue;
    for (const c of tasks) if (c.kind === "clear" && !t.dependsOn.includes(c.id) && tasks.indexOf(c) < tasks.indexOf(t)) t.dependsOn.push(c.id);
  }
  // Drop dependsOn entries that point at later tasks or themselves.
  const ids = new Set<string>();
  for (const t of tasks) {
    t.dependsOn = [...new Set(t.dependsOn.filter((d) => ids.has(d)))];
    ids.add(t.id);
  }

  if (tasks.length === 0) {
    // Never invent work: an unrecognised request starts nothing.
    const material = text.match(/\b\d+\s*(?:t|tons?|tonnes?)\s+of\s+([a-z]+)/)?.[1] ?? text.match(/\b(?:haul|move|bring|take|deliver)\s+(?:the\s+|some\s+)?([a-z]+)\s+(?:from|to)\b/)?.[1];
    const known = sim.piles.some((p) => p.def.material === material);
    if (notes.length) {
      // An earlier note (empty pile, 0 t) already says why nothing was planned.
    } else if (material && !known && !["it", "them", "material", "stuff", "everything"].includes(material)) {
      const have = sim.piles.map((p) => `${p.def.material} (pile ${p.def.id})`);
      notes.push(`There's no ${material} on this site. It has ${have.slice(0, -1).join(", ")} and ${have.at(-1)}.`);
    } else notes.push(
      "The offline parser didn't recognise a task. It understands hauling (\"haul 120 t of gravel from pile A to the crusher\"), clearing (\"clear the rockfall\"), surveys (\"survey the pit\"), parking, no-go zones (\"avoid the main road\") and \"then\" for ordering. Add an API key for free-form requests.",
    );
  }

  const summary = summarise(tasks, noGoZones);
  return { plan: { summary, tasks, noGoZones, notes: notes.join(" ") || "Parsed offline (no LLM)." }, understood };
}

function pilesIn(clause: string): string[] {
  const out: string[] = [];
  for (const m of clause.matchAll(/\bpiles?\s+([abc])(?:\s*(?:and|&|,)\s*([abc]))?\b/g)) {
    for (const g of [m[1], m[2]]) if (g && !out.includes(g.toUpperCase())) out.push(g.toUpperCase());
  }
  for (const [re, id] of MATERIAL_TO_PILE) if (re.test(clause) && !out.includes(id)) out.push(id);
  return out;
}

function tonnesIn(clause: string): number | null {
  const m = clause.match(/(\d+(?:\.\d+)?)\s*(?:t|tons?|tonnes?)\b/);
  if (m) return Number(m[1]);
  const loads = clause.match(/(\d+|one|two|three|four|five|six|seven|eight)\s+(?:truck\s*)?loads?\b/);
  if (loads) return (Number(loads[1]) || NUMBER_WORDS[loads[1]!] || 1) * 30;
  return null;
}

function trucksIn(clause: string): number | null {
  const m = clause.match(/\b(?:with|using|use)?\s*(\d+|one|two|three|four|a|an)\s+(?:trucks?|haulers?)\b/);
  if (!m) return null;
  return Number(m[1]) || NUMBER_WORDS[m[1]!] || null;
}

function destinationIn(clause: string, material: string, sim: Simulation): string {
  if (/\bcrusher\b/.test(clause)) return material === "sand" ? "spoil" : "crusher";
  if (/\b(spoil|waste|tip|dump)\b/.test(clause)) return "spoil";
  const accepting = sim.dumps.filter((d) => d.def.accepts.includes(material as never));
  return (accepting.find((d) => d.def.id === "crusher") ?? accepting[0] ?? sim.dumps[0]!).def.id;
}

function clearTargetsIn(clause: string, sim: Simulation): string[] {
  const open = sim.clearTargets.filter((t) => !t.cleared);
  const out: string[] = [];
  for (const t of open) {
    const id = t.def.id;
    if (clause.includes(id)) out.push(id);
  }
  if (out.length) return out;
  if (/\b(rock\s*fall|rockfall|north(ern)?\s+road|landslide|slide)\b/.test(clause)) {
    const rf = open.find((t) => t.def.id === "rockfall-north");
    if (rf) out.push(rf.def.id);
    else {
      const any = open.find((t) => t.def.id.startsWith("rockfall"));
      if (any && /\b(rock\s*fall|rockfall|landslide|slide)\b/.test(clause)) out.push(any.def.id);
    }
  }
  if (/\bdebris\b/.test(clause)) for (const t of open) if (t.dynamic) out.push(t.def.id);
  if (out.length === 0 && /\b(road|route|blockage|block)\b/.test(clause)) {
    const rf = open[0];
    if (rf) out.push(rf.def.id);
  }
  return out;
}

function summarise(tasks: TaskSpec[], noGo: string[]): string {
  const parts = tasks.map((t) => {
    switch (t.kind) {
      case "haul":
        return `haul ${t.tonnes} t from pile ${t.from} to ${t.to}`;
      case "clear":
        return `clear ${t.target}`;
      case "survey":
        return `survey ${t.zone}`;
      case "park":
        return "park";
    }
  });
  // Join with "then" only where a task waits for the previous one, otherwise "and".
  let s = parts[0] ?? "nothing";
  for (let i = 1; i < parts.length; i++) s += tasks[i]!.dependsOn.length ? `, then ${parts[i]}` : ` and ${parts[i]}`;
  return (s.charAt(0).toUpperCase() + s.slice(1) + (noGo.length ? `, avoiding ${noGo.join(" and ")}` : "") + ".").slice(0, 280);
}

/** Can a truck get from the pile to the dump on the fleet's current map? */
function hasRoute(sim: Simulation, pileId: string, dumpId: string): boolean {
  const pile = sim.pile(pileId);
  const dump = sim.dump(dumpId);
  if (!pile || !dump) return true;
  const known = sim.world.known;
  return !!findPath(known, pile.def.truckSpot, dump.def.dumpSpot, { isBlocked: (x, y) => !sim.world.believedPassable(x, y) });
}
