/**
 * Shift report, built only from what the simulation logged.
 *
 * Facts are short numbered sentences read from metrics, tasks, machines and the
 * journal of notable events. The template report cites them; so must a report written
 * by Claude, and `checkReport` drops any sentence that cites nothing, cites a fact that
 * doesn't exist, or states a number that none of its cited facts contains.
 */
import { productivity } from "../sim/productivity";
import type { Simulation } from "../sim/simulation";
import { TICK_HZ } from "../sim/types";

export interface ReportSentence {
  text: string;
  cites: number[];
}

export interface ReportSection {
  title: string;
  sentences: ReportSentence[];
}

export interface ShiftReport {
  facts: string[];
  sections: ReportSection[];
  source: "template" | "llm";
  /** Sentences removed by the check, with why. */
  dropped: Array<{ text: string; why: string }>;
}

const clock = (tick: number) => {
  const s = Math.floor(tick / TICK_HZ);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/** Journal categories: what to look for in the notable events, and how to name it. */
const CATEGORIES: Array<{ id: string; label: string; re: RegExp; machine?: boolean }> = [
  { id: "incident", label: "Safety incidents", re: /^SAFETY INCIDENT/ },
  { id: "estop", label: "Emergency stops", re: /EMERGENCY STOP/, machine: true },
  { id: "person", label: "People who walked onto the site", re: /walked onto the site/ },
  { id: "debris", label: "Rockfalls (debris)", re: /^Debris fell|^Fly-rock landed/ },
  { id: "breakdown", label: "Breakdowns", re: /broke down/, machine: true },
  { id: "hydfail", label: "Hydraulic failures", re: /hydraulic failure/, machine: true },
  { id: "hydwarn", label: "Machines taken off work for hot hydraulic oil", re: /Taken off work and sent to the workshop/, machine: true },
  { id: "serviced", label: "Workshop services", re: / serviced: /, machine: true },
  { id: "refuel", label: "Refuels", re: / refuelled: /, machine: true },
  { id: "radio", label: "Radio link losses", re: /lost its radio link/, machine: true },
  { id: "takeover", label: "Remote operator takeovers", re: /took manual control/, machine: true },
  { id: "blast", label: "Blasts fired", re: /Blast fired/ },
  { id: "blastoff", label: "Blasts postponed or called off", re: /postponed|called off/ },
  { id: "threshold", label: "Hand-over threshold changes", re: /^Hand-over threshold for/ },
];

/** Every fact, numbered by position. Each one stands on its own. */
export function reportFacts(sim: Simulation): { facts: string[]; index: Record<string, number> } {
  const facts: string[] = [];
  const index: Record<string, number> = {};
  const add = (key: string, text: string) => {
    index[key] = facts.length;
    facts.push(text);
  };
  const m = sim.metrics;
  add("time", `Site time covered: ${clock(sim.tick)} (minutes:seconds) from the start of the run.`);
  if (sim.journalFrom > 0) add("journal", `Events before ${clock(sim.journalFrom)} were not kept; event counts below start there.`);
  add("tonnes", `Tonnes delivered in total: ${m.tonnesDelivered.toFixed(0)} t.`);
  const finished = sim.journal.filter((e) => /^Mission .* finished/.test(e.text));
  add("missions", `Missions finished: ${finished.length}.${finished.length ? ` ${finished.map((e) => `${e.text.replace(/\.$/, "")} (at ${clock(e.tick)})`).join("; ")}.` : ""}`);
  if (sim.mission) {
    const status = sim.mission.doneTick === null ? `still running since ${clock(sim.mission.startedTick)}` : `finished at ${clock(sim.mission.doneTick)}`;
    add("mission", `Current mission ${sim.mission.id} (${sim.mission.source} plan): "${sim.mission.prompt}", ${status}.`);
    sim.tasks.forEach((t, i) => {
      const spec = t.spec;
      const what = spec.kind === "haul" ? `haul ${spec.tonnes} t from pile ${spec.from} to ${spec.to}, ${t.delivered.toFixed(0)} t delivered` : `${spec.kind}${"target" in spec ? ` ${spec.target}` : ""}`;
      add(`task${i}`, `Task ${spec.id} (${what}): ${t.status}${t.note ? `, note: "${t.note}"` : ""}.`);
    });
  }
  add("incidents", `Safety incidents (a moving machine too close to a person or a manual vehicle): ${m.incidents}.`);
  add("estops", `Emergency stops by the safety layer: ${m.estops}.`);
  add("nearmisses", `Near misses (a moving machine within 7 m of a person, ground truth): ${m.nearMisses}.`);
  const p = productivity(sim);
  if (p && p.bottleneck !== "gathering") {
    add("tph", `Throughput while missions ran: ${p.tonnesPerHour.toFixed(0)} t per hour over ${clock(p.missionTicks)} of mission time.`);
    add("verdict", `Bottleneck analysis: ${p.verdict}`);
  }
  const answered = sim.decisionLog.filter((d) => !d.escalated);
  const byOperator = answered.filter((d) => d.result.provider === "operator").length;
  add("decisions", `Typed decisions taken: ${answered.length}, of them ${byOperator} by the remote operator; hand-overs to the operator: ${m.operatorCalls}.`);
  for (const c of CATEGORIES) {
    const hits = sim.journal.filter((e) => c.re.test(e.text));
    if (!hits.length) {
      if (c.id === "breakdown" || c.id === "hydfail") add(c.id, `${c.label}: none logged.`);
      continue;
    }
    const shown = hits.slice(0, 6).map((e) => `${clock(e.tick)}${c.machine && e.machineId ? ` ${e.machineId}` : ""}`);
    add(c.id, `${c.label}: ${hits.length} (${shown.join(", ")}${hits.length > 6 ? ", …" : ""}).`);
  }
  for (const mc of sim.machines) {
    if (mc.spec.flies || mc.kind === "water") continue;
    const parts = [`${(mc.stats.distance / 1000).toFixed(1)} km driven`];
    if (mc.kind === "truck") parts.push(`${mc.stats.trips} trips`, `${mc.stats.tonnes.toFixed(0)} t carried`);
    parts.push(`${mc.stats.estops} e-stops`, `fuel ${Math.round(mc.fuel * 100)}%`);
    if (mc.broken) parts.push("broken down now");
    add(`m:${mc.id}`, `${mc.id} (${mc.name}): ${parts.join(", ")}.`);
  }
  return { facts, index };
}

/** The report without a model: fixed sentences, each citing the facts it reads. */
export function templateReport(sim: Simulation): ShiftReport {
  const { facts, index } = reportFacts(sim);
  const f = (k: string) => index[k];
  const cite = (...keys: string[]) => keys.map(f).filter((i): i is number => i !== undefined);
  const count = (id: string) => {
    const i = f(id);
    if (i === undefined) return 0;
    const n = /: (\d+)/.exec(facts[i]!);
    return n ? Number(n[1]) : 0;
  };
  const m = sim.metrics;
  const sections: ReportSection[] = [];

  const summary: ReportSentence[] = [
    { text: `${m.tonnesDelivered.toFixed(0)} t delivered in ${clock(sim.tick)} of site time.`, cites: cite("tonnes", "time") },
    {
      text: m.incidents === 0 ? "No safety incidents." : `${m.incidents} safety incident${m.incidents > 1 ? "s" : ""}: review the safety section.`,
      cites: cite("incidents"),
    },
  ];
  if (f("tph") !== undefined) summary.push({ text: `Throughput ${facts[f("tph")!]!.match(/(\d+) t per hour/)![1]} t per hour. ${facts[f("verdict")!]!.replace("Bottleneck analysis: ", "")}`, cites: cite("tph", "verdict") });
  sections.push({ title: "Summary", sentences: summary });

  const prod: ReportSentence[] = [];
  if (f("missions") !== undefined) prod.push({ text: facts[f("missions")!]!, cites: cite("missions") });
  if (f("mission") !== undefined) prod.push({ text: facts[f("mission")!]!, cites: cite("mission") });
  sim.tasks.forEach((_, i) => prod.push({ text: facts[f(`task${i}`)!]!, cites: cite(`task${i}`) }));
  sections.push({ title: "Production", sentences: prod });

  const safety: ReportSentence[] = [
    { text: `${m.estops} emergency stops by the safety layer.`, cites: cite("estops") },
    { text: m.nearMisses ? `${m.nearMisses} near miss${m.nearMisses > 1 ? "es" : ""} with people; each is in the black box.` : "No near misses with people.", cites: cite("nearmisses") },
  ];
  for (const id of ["incident", "person", "debris", "blast", "blastoff"]) if (f(id) !== undefined && count(id) > 0) safety.push({ text: facts[f(id)!]!, cites: cite(id) });
  sections.push({ title: "Safety", sentences: safety });

  const equip: ReportSentence[] = [];
  for (const id of ["breakdown", "hydfail", "hydwarn", "serviced", "refuel", "radio", "takeover"]) if (f(id) !== undefined && count(id) > 0) equip.push({ text: facts[f(id)!]!, cites: cite(id) });
  if (!equip.length) equip.push({ text: "No breakdowns or hydraulic failures.", cites: cite("breakdown", "hydfail") });
  sections.push({ title: "Equipment", sentences: equip });

  const dec: ReportSentence[] = [{ text: facts[f("decisions")!]!, cites: cite("decisions") }];
  if (f("threshold") !== undefined) dec.push({ text: facts[f("threshold")!]!, cites: cite("threshold") });
  sections.push({ title: "Decisions", sentences: dec });

  const machines = sim.machines.filter((x) => f(`m:${x.id}`) !== undefined);
  sections.push({ title: "Machines", sentences: machines.map((x) => ({ text: facts[f(`m:${x.id}`)!]!, cites: cite(`m:${x.id}`) })) });

  return { facts, sections, source: "template", dropped: [] };
}

/** Numbers stated in a sentence (times split into their parts). */
const numbersIn = (s: string) => (s.match(/\d+(?:\.\d+)?/g) ?? []).map((n) => n.replace(/^0+(?=\d)/, ""));

/**
 * Keep only sentences that cite real facts and whose numbers all appear in those facts.
 * A model can still word things badly, but it can't add a figure that wasn't logged.
 */
export function checkReport(sections: ReportSection[], facts: string[]): { sections: ReportSection[]; dropped: Array<{ text: string; why: string }> } {
  const dropped: Array<{ text: string; why: string }> = [];
  const out: ReportSection[] = [];
  for (const sec of sections) {
    const kept: ReportSentence[] = [];
    for (const s of sec.sentences) {
      const cites = [...new Set(s.cites)];
      if (!cites.length) {
        dropped.push({ text: s.text, why: "cites no fact" });
        continue;
      }
      if (cites.some((c) => !Number.isInteger(c) || c < 0 || c >= facts.length)) {
        dropped.push({ text: s.text, why: "cites a fact that doesn't exist" });
        continue;
      }
      const source = cites.map((c) => facts[c]!).join(" ");
      const sourceNumbers = new Set(numbersIn(source));
      const unknown = numbersIn(s.text).filter((n) => !sourceNumbers.has(n));
      if (unknown.length) {
        dropped.push({ text: s.text, why: `states ${unknown.join(", ")}, which its cited facts don't contain` });
        continue;
      }
      kept.push({ text: s.text, cites });
    }
    if (kept.length) out.push({ title: sec.title, sentences: kept });
  }
  return { sections: out, dropped };
}

/** Plain Markdown, citations as [n] with the facts listed at the end. */
export function reportMarkdown(r: ShiftReport, title = "Shift report"): string {
  const lines = [`# ${title}`, "", `_${r.source === "llm" ? "Written by Claude from the logged facts and checked" : "Built from the logged facts"}; [n] cites fact n._`, ""];
  for (const s of r.sections) {
    lines.push(`## ${s.title}`, "");
    for (const x of s.sentences) lines.push(`- ${x.text} ${x.cites.map((c) => `[${c + 1}]`).join("")}`);
    lines.push("");
  }
  if (r.dropped.length) {
    lines.push("## Removed by the fact check", "");
    for (const d of r.dropped) lines.push(`- ~~${d.text}~~ (${d.why})`);
    lines.push("");
  }
  lines.push("## Facts", "");
  r.facts.forEach((f, i) => lines.push(`${i + 1}. ${f}`));
  return lines.join("\n");
}

