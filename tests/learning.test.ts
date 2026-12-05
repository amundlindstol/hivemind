import { describe, expect, it } from "vitest";
import { learnFromOperator } from "../src/ai/learning";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { DECISION_OPTIONS, type DecisionKind, type DecisionRequest, type DecisionResult } from "../src/sim/types";

type Entry = { request: DecisionRequest; result: DecisionResult; escalated: boolean };

let n = 0;
/** One hand-over: the engine's answer (escalated), then the operator's. */
function handover(kind: DecisionKind, engineChoice: string, confidence: number, operatorChoice: string): Entry[] {
  const request: DecisionRequest = { id: `d${++n}`, tick: n, machineId: "T1", kind, question: "?", options: DECISION_OPTIONS[kind], context: {}, subject: null, status: "resolved" };
  return [
    { request, escalated: true, result: { requestId: request.id, choice: engineChoice, confidence, rationale: "", provider: "rules", latencyMs: 0 } },
    { request, escalated: false, result: { requestId: request.id, choice: operatorChoice, confidence: 1, rationale: "", provider: "operator", latencyMs: 0 } },
  ];
}

const at = (_: DecisionKind) => 0.55;

describe("learning from operator answers", () => {
  it("suggests a lower threshold where the operator always agreed, and counts the calls it saves", () => {
    const log = [0.5, 0.5, 0.52, 0.5, 0.51].flatMap((c) => handover("blocked_route", "reroute", c, "reroute"));
    const row = learnFromOperator(log, at).find((r) => r.kind === "blocked_route")!;
    expect(row.agreed).toBe(5);
    expect(row.suggestion?.value).toBe(0.5);
    expect(row.suggestion?.saves).toBe(5);
  });

  it("keeps hand-overs where the operator overrides, and never relaxes decisions about people", () => {
    const log = [
      ...handover("unknown_object", "proceed_slowly", 0.5, "treat_as_obstacle"),
      ...handover("unknown_object", "proceed_slowly", 0.52, "treat_as_obstacle"),
      ...handover("unknown_object", "treat_as_obstacle", 0.5, "treat_as_obstacle"),
      ...[0.5, 0.5, 0.5, 0.5, 0.5].flatMap((c) => handover("hazard_response", "wait", c, "wait")),
    ];
    const rows = learnFromOperator(log, at);
    const obj = rows.find((r) => r.kind === "unknown_object")!;
    expect(obj.suggestion).toBeNull();
    expect(obj.note).toMatch(/overrode 2 of 3/);
    const hazard = rows.find((r) => r.kind === "hazard_response")!;
    expect(hazard.agreed).toBe(5);
    expect(hazard.suggestion).toBeNull();
    expect(hazard.note).toMatch(/People are involved/);
  });

  it("only suggests a value no override would have passed", () => {
    const log = [
      ...[0.5, 0.45, 0.45, 0.48, 0.5].flatMap((c) => handover("blocked_route", "reroute", c, "reroute")),
      ...handover("blocked_route", "reroute", 0.46, "wait"),
    ];
    const row = learnFromOperator(log, at).find((r) => r.kind === "blocked_route")!;
    // 0.45 would also auto-decide the 0.46 override, so it must be above it.
    expect(row.suggestion?.value).toBe(0.48);
    expect(row.suggestion?.saves).toBe(3);
    expect(row.overrides).toHaveLength(1);
  });

  it("an applied threshold is a recorded command and changes who decides", () => {
    const sim = new Simulation({ seed: 1 });
    sim.enqueue({ type: "setThreshold", kind: "blocked_route", value: 0.45, reason: "test" });
    runHeadless(sim, 1);
    expect(sim.thresholdFor("blocked_route")).toBe(0.45);
    expect(sim.thresholdFor("hazard_response")).toBe(sim.operatorThreshold);
    expect(sim.recorded.some((c) => c.command.type === "setThreshold")).toBe(true);
  });
});
