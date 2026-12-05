/**
 * Learning from the remote operator.
 *
 * Every hand-over is a labelled example: the engine's (low-confidence) answer and
 * what the operator chose instead. Per kind of decision, this counts how often the
 * operator simply agreed. Where the engine was right every time at some confidence,
 * the hand-over threshold for that kind could come down to it, and those calls would
 * not have reached the operator. It only suggests; a person applies it (a recorded
 * command, so replays stay exact). Decisions about people are never relaxed this way.
 */
import type { DecisionKind, DecisionRequest, DecisionResult } from "../sim/types";

export interface Override {
  requestId: string;
  engine: string;
  engineChoice: string;
  operatorChoice: string;
  confidence: number;
}

export interface KindLearning {
  kind: DecisionKind;
  current: number;
  /** Hand-overs with an operator answer. */
  answered: number;
  /** Of those, where the engine had a real answer and the operator chose the same. */
  agreed: number;
  /** The engine had an answer and the operator chose something else. */
  overrides: Override[];
  /** The engine itself asked for the operator (no answer to compare). */
  engineAsked: number;
  suggestion: { value: number; saves: number; text: string } | null;
  note: string;
}

type LogEntry = { request: DecisionRequest; result: DecisionResult; escalated: boolean };

/** Minimum answered hand-overs with a real engine answer before suggesting anything. */
export const MIN_EXAMPLES = 4;
/** Decision kinds whose threshold is never lowered from operator answers. */
export const PROTECTED_KINDS: readonly DecisionKind[] = ["hazard_response"];
const KINDS: DecisionKind[] = ["hazard_response", "unknown_object", "blocked_route"];
const FLOOR = 0.3;

export function learnFromOperator(log: readonly LogEntry[], thresholdFor: (k: DecisionKind) => number): KindLearning[] {
  const engineAnswer = new Map<string, DecisionResult>();
  for (const e of log) if (e.escalated && e.result.provider !== "operator") engineAnswer.set(e.request.id, e.result);
  const out: KindLearning[] = [];
  for (const kind of KINDS) {
    const current = thresholdFor(kind);
    const row: KindLearning = { kind, current, answered: 0, agreed: 0, overrides: [], engineAsked: 0, suggestion: null, note: "" };
    const agreedConf: number[] = [];
    for (const e of log) {
      if (e.request.kind !== kind || e.result.provider !== "operator" || e.escalated) continue;
      const eng = engineAnswer.get(e.request.id);
      if (!eng) continue;
      row.answered++;
      const real = eng.choice !== "request_operator" && (e.request.options as readonly string[]).includes(eng.choice);
      if (!real) {
        row.engineAsked++;
        continue;
      }
      if (eng.choice === e.result.choice) {
        row.agreed++;
        agreedConf.push(eng.confidence);
      } else {
        row.overrides.push({ requestId: e.request.id, engine: eng.provider, engineChoice: eng.choice, operatorChoice: e.result.choice, confidence: eng.confidence });
      }
    }
    const compared = row.agreed + row.overrides.length;
    if (compared === 0) {
      row.note = row.engineAsked ? "The engine asked for help each time; nothing to compare." : "No hand-overs yet.";
    } else if (PROTECTED_KINDS.includes(kind)) {
      row.note = `People are involved: this threshold is not lowered from operator answers (${row.agreed} of ${compared} agreed).`;
    } else if (row.overrides.length >= 2 && row.overrides.length * 3 >= compared) {
      const common = mostCommon(row.overrides.map((o) => `${o.engineChoice} → ${o.operatorChoice}`));
      row.note = `The operator overrode ${row.overrides.length} of ${compared} (mostly ${common}). Keep handing these over: the engine's answers here need work.`;
    } else if (compared < MIN_EXAMPLES) {
      row.note = `${row.agreed} of ${compared} agreed so far; ${MIN_EXAMPLES} answers are needed before suggesting anything.`;
    } else {
      // The lowest threshold that would have auto-decided only answers the operator agreed with.
      const maxOverride = Math.max(-Infinity, ...row.overrides.map((o) => o.confidence));
      const candidates = agreedConf.filter((c) => c > maxOverride);
      const lowest = candidates.length ? Math.min(...candidates) : null;
      const value = lowest === null ? null : Math.max(FLOOR, Math.floor(lowest * 100) / 100);
      const saves = value === null ? 0 : agreedConf.filter((c) => c >= value).length;
      if (value !== null && value < current && saves >= MIN_EXAMPLES - 1 && !row.overrides.some((o) => o.confidence >= value)) {
        row.suggestion = {
          value,
          saves,
          text: `The operator agreed with the engine ${row.agreed} of ${compared} times${row.overrides.length ? `; every override was below ${value.toFixed(2)}` : ""}. A threshold of ${value.toFixed(2)} would have decided ${saves} of these without a call.`,
        };
      } else {
        row.note = `${row.agreed} of ${compared} agreed; no lower threshold would have avoided calls without also auto-deciding an override.`;
      }
    }
    out.push(row);
  }
  return out;
}

function mostCommon(xs: string[]): string {
  const counts = new Map<string, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
}
