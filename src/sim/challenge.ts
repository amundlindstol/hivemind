/**
 * "Break the fleet" challenge: a fixed site and mission, a sabotage budget, and a
 * score for how much disruption you cause compared with the undisturbed run.
 * Budget use is counted from the command log, so it stays right across rewinds.
 */
import type { Command, Metrics, TimedCommand } from "./types";
import { DT } from "./types";

export const CHALLENGE_SEED = 11;
export const CHALLENGE_PROMPT = "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.";
/** The challenge ends at the latest this long after it starts. */
export const CHALLENGE_LIMIT_TICKS = 15 * 60 * 10;
/** Maintenance fixes a sabotaged machine after this long. */
export const REPAIR_AFTER_TICKS = 60 * 10;

export type SabotageKind = "spawnPerson" | "placeDebris" | "breakMachine";
export const BUDGET: Record<SabotageKind, number> = { spawnPerson: 5, placeDebris: 3, breakMachine: 2 };
export const SABOTAGE_ICON: Record<SabotageKind, string> = { spawnPerson: "👷", placeDebris: "🪨", breakMachine: "🔧" };

export function budgetUsed(commands: Iterable<TimedCommand | Command>): Record<SabotageKind, number> {
  const used: Record<SabotageKind, number> = { spawnPerson: 0, placeDebris: 0, breakMachine: 0 };
  for (const c of commands) {
    const type = "command" in c ? c.command.type : c.type;
    if (type in used) used[type as SabotageKind]++;
  }
  return used;
}

/** Machines broken by sabotage that maintenance should fix now. */
export function dueRepairs(recorded: readonly TimedCommand[], broken: ReadonlySet<string>, tick: number): string[] {
  const lastBreak = new Map<string, number>();
  for (const c of recorded) if (c.command.type === "breakMachine") lastBreak.set(c.command.machineId, c.tick);
  return [...broken].filter((id) => (lastBreak.get(id) ?? Infinity) + REPAIR_AFTER_TICKS <= tick);
}

export interface ChallengeScore {
  score: number;
  /** Seconds later than the undisturbed run (or the time limit, if unfinished). */
  delaySeconds: number;
  finished: boolean;
  lines: Array<[string, number]>;
}

/**
 * Points: one per second of delay, 10 per e-stop, 5 per AI decision, 20 per operator
 * hand-over. A safety incident is worth 1000: it means you found a real bug.
 */
export function scoreChallenge(m: Metrics, finishTick: number | null, startTick: number, baselineSeconds: number): ChallengeScore {
  const finished = finishTick !== null;
  const ran = ((finished ? finishTick : startTick + CHALLENGE_LIMIT_TICKS) - startTick) * DT;
  const delaySeconds = Math.max(0, Math.round(ran - baselineSeconds));
  const lines: Array<[string, number]> = [
    [`${delaySeconds} s of delay`, delaySeconds],
    [`${m.estops} e-stops`, m.estops * 10],
    [`${m.decisions} AI decisions`, m.decisions * 5],
    [`${m.operatorCalls} operator hand-overs`, m.operatorCalls * 20],
    [`${m.incidents} safety incidents`, m.incidents * 1000],
  ];
  return { score: lines.reduce((a, [, p]) => a + p, 0), delaySeconds, finished, lines };
}
