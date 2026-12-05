/**
 * Ask the log: questions about this run, answered only from what the simulation logged.
 *
 * The facts are the shift report's facts plus the notable events, recent decisions and
 * black-box entries, each numbered and, where it has one, stamped with its time. Claude
 * answers in sentences that cite facts by number, and the report's fact check drops any
 * sentence that cites nothing or states a number its cited facts don't contain. Offline,
 * the answer is the facts that best match the question's machines, times and topics.
 */
import type { Simulation } from "../sim/simulation";
import { TICK_HZ } from "../sim/types";
import { type ReportSentence, checkReport, reportFacts } from "./report";

export interface AskFact {
  text: string;
  /** When it happened, for facts about a moment (events, decisions, black box). */
  tick: number | null;
}

export interface AskAnswer {
  question: string;
  sentences: ReportSentence[];
  facts: AskFact[];
  source: "search" | "llm";
  /** True when nothing in the log answers the question. */
  unanswered: boolean;
  dropped: Array<{ text: string; why: string }>;
  note?: string;
  costUsd?: number;
  pending?: boolean;
}

export const MAX_ASK_FACTS = 260;

const clock = (tick: number) => {
  const s = Math.floor(tick / TICK_HZ);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/** Numbered facts for a question: summary facts first, then the newest moments, oldest first. */
export function askFacts(sim: Simulation): AskFact[] {
  const out: AskFact[] = reportFacts(sim).facts.map((text) => ({ text, tick: null }));
  const moments: AskFact[] = [];
  for (const e of sim.journal) moments.push({ tick: e.tick, text: `[${clock(e.tick)}] ${e.kind}${e.machineId && !new RegExp(`\\b${e.machineId}\\b`).test(e.text) ? ` (${e.machineId})` : ""}: ${e.text}` });
  for (const d of sim.decisionLog.slice(-40)) {
    const r = d.result;
    moments.push({
      tick: d.request.tick,
      text: `[${clock(d.request.tick)}] decision: ${d.request.machineId} asked "${d.request.question}" (${d.request.kind}); ${d.escalated ? "handed to the operator" : `answer ${r.choice} by ${r.provider}, confidence ${Math.round(r.confidence * 100)}%`}.`,
    });
  }
  for (const b of sim.blackbox.slice(-40)) {
    moments.push({
      tick: b.tick,
      text: `[${clock(b.tick)}] black box ${b.kind.replace("_", " ")}: ${b.machineId} ${b.text} It was ${b.machine.state} at ${b.machine.speedKmh} km/h${b.unseen.length ? `; not on any sensor: ${b.unseen.map((u) => `${u.id} at ${u.distanceM} m`).join(", ")}` : ""}.`,
    });
  }
  moments.sort((a, b) => a.tick! - b.tick!);
  const room = MAX_ASK_FACTS - out.length;
  return [...out, ...moments.slice(-room)].map((f) => ({ ...f, text: f.text.slice(0, 400) }));
}

/** Topic words in a question and what they look like in the log. */
const TOPICS: Array<[RegExp, RegExp]> = [
  [/\bstop|e-?stop|halt/i, /STOP|stopped|resuming/i],
  [/incident|accident|hit|collid/i, /INCIDENT/],
  [/near.?miss|close call/i, /near miss|Near miss/i],
  [/person|people|worker|walk/i, /person|people|walked onto|worker/i],
  [/fuel|refuel|diesel/i, /fuel|refuel/i],
  [/break|broke|repair|fail/i, /broke|repaired|failure|failed/i],
  [/hydraulic|oil|temperat|workshop|servic/i, /hydraulic|oil|workshop|serviced/i],
  [/radio|link|comms|signal/i, /radio|link/i],
  [/blast|explos/i, /[Bb]last/],
  [/rock|debris|rockfall/i, /[Dd]ebris|rock/i],
  [/weather|rain|dust|night|dark/i, /[Rr]ain|[Dd]ust|Night|Daylight/],
  [/sensor|lidar|camera|blind/i, /lidar|camera|sensor/i],
  [/operator|hand.?over|takeover|manual/i, /operator|manual control|took/i],
  [/decision|decide|asked|confiden/i, /decision|asked/i],
  [/deliver|tonne|output|throughput|haul/i, /delivered|tonnes|t per hour|haul/i],
  [/slow|late|delay|bottleneck|wait/i, /slow|waiting|Bottleneck|stalled|queued/i],
  [/plan|mission|replan/i, /[Mm]ission|plan/i],
];

/** Times written in the question (mm:ss), as ticks. */
function timesIn(q: string): number[] {
  return [...q.matchAll(/\b(\d{1,2}):(\d{2})\b/g)].map((m) => (Number(m[1]) * 60 + Number(m[2])) * TICK_HZ);
}

/** Offline answer: the facts that share the most with the question, quoted and cited. */
export function searchAnswer(question: string, facts: AskFact[]): AskAnswer {
  const ids = new Set((question.toUpperCase().match(/\b[A-Z]{1,2}\d\b/g) ?? []).map((s) => s.toUpperCase()));
  const times = timesIn(question);
  const topics = TOPICS.filter(([q]) => q.test(question)).map(([, f]) => f);
  const words = (question.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !STOP_WORDS.has(w));
  const scored = facts.map((f, i) => {
    let s = 0;
    for (const id of ids) if (new RegExp(`\\b${id}\\b`).test(f.text)) s += 3;
    for (const t of topics) if (t.test(f.text)) s += 2;
    for (const w of words) if (f.text.toLowerCase().includes(w)) s += 0.5;
    if (times.length && f.tick !== null) {
      const near = Math.min(...times.map((t) => Math.abs(t - f.tick!)));
      if (near <= 30 * TICK_HZ) s += 3 - near / (15 * TICK_HZ);
    }
    // Something must match a machine, topic or time; words alone are too loose.
    const anchored = [...ids].some((id) => new RegExp(`\\b${id}\\b`).test(f.text)) || topics.some((t) => t.test(f.text)) || (times.length > 0 && f.tick !== null && Math.min(...times.map((t) => Math.abs(t - f.tick!))) <= 30 * TICK_HZ);
    return { i, s: anchored ? s : 0 };
  });
  const best = scored.filter((x) => x.s >= 2).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, 6);
  // In the order they happened, so the answer reads as a story.
  best.sort((a, b) => (facts[a.i]!.tick ?? -1) - (facts[b.i]!.tick ?? -1) || a.i - b.i);
  return {
    question,
    sentences: best.map((x) => ({ text: facts[x.i]!.text, cites: [x.i] })),
    facts,
    source: "search",
    unanswered: best.length === 0,
    dropped: [],
  };
}

const STOP_WORDS = new Set(["what", "when", "where", "which", "while", "with", "that", "this", "there", "their", "have", "does", "did", "were", "from", "about", "much", "many", "most", "after", "before", "during", "happen", "happened", "would", "could", "should", "shift", "today", "fleet", "machine", "machines"]);

/** Apply the report's fact check to a model's answer. */
export function checkAnswer(question: string, sentences: ReportSentence[], facts: AskFact[], unanswered: boolean): AskAnswer {
  const checked = checkReport(
    [{ title: "Answer", sentences }],
    facts.map((f) => f.text),
  );
  const kept = checked.sections[0]?.sentences ?? [];
  return { question, sentences: kept, facts, source: "llm", unanswered: unanswered || kept.length === 0, dropped: checked.dropped };
}
