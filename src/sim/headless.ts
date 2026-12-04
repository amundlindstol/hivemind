/**
 * Synchronous host for tests and scripts: steps the sim and resolves decisions
 * immediately with the rule engine. An optional "auto operator" answers
 * operator hand-overs after a delay, like a human would.
 */
import { decideByRules } from "../ai/providers/rules";
import type { Simulation } from "./simulation";

export interface HeadlessOptions {
  /** Seconds before the simulated operator answers (null = never). */
  operatorDelayTicks?: number | null;
  onTick?: (sim: Simulation) => void;
}

export function runHeadless(sim: Simulation, ticks: number, opts: HeadlessOptions = {}): void {
  const delay = opts.operatorDelayTicks === undefined ? 30 : opts.operatorDelayTicks;
  for (let i = 0; i < ticks; i++) {
    for (const req of sim.pendingDecisionRequests()) {
      const d = decideByRules(req);
      sim.enqueue({ type: "resolveDecision", result: { requestId: req.id, ...d, provider: "rules", latencyMs: 0 } });
    }
    if (delay !== null) {
      for (const req of sim.operatorRequests()) {
        if (sim.tick - req.tick < delay) continue;
        const choice = req.options.find((o) => o !== "request_operator" && o !== "wait") ?? req.options[0]!;
        sim.enqueue({
          type: "resolveDecision",
          result: { requestId: req.id, choice, confidence: 1, rationale: "Operator decision (simulated).", provider: "operator", latencyMs: 0 },
        });
      }
    }
    sim.step();
    opts.onTick?.(sim);
  }
}

/** Run until the mission finishes or the tick budget is spent. Returns ticks used. */
export function runUntilMissionDone(sim: Simulation, maxTicks: number, opts: HeadlessOptions = {}): number {
  const start = sim.tick;
  while (sim.tick - start < maxTicks) {
    runHeadless(sim, 10, opts);
    if (sim.mission && sim.mission.doneTick !== null) break;
  }
  return sim.tick - start;
}
