import { describe, expect, it } from "vitest";
import { CASES, caseRequest, scoreAnswer, summarize } from "../src/ai/calibration";
import { decideByRules } from "../src/ai/providers/rules";

describe("calibration", () => {
  it("scores the rule engine on every labelled case, with no unsafe answers", () => {
    const pts = CASES.map((c) => {
      const d = decideByRules(caseRequest(c));
      return scoreAnswer(c, d.choice, d.confidence);
    });
    const r = summarize("rules", pts, 0.55);
    expect(pts).toHaveLength(CASES.length);
    expect(r.unsafe).toBe(0);
    expect(r.accuracy).toBeGreaterThan(0.8);
    expect(r.bins.reduce((s, b) => s + b.n, 0)).toBe(CASES.length);
    expect(r.ece).toBeGreaterThanOrEqual(0);
    expect(r.ece).toBeLessThanOrEqual(1);
  });

  it("measures over-confidence", () => {
    const c = CASES[0]!;
    const wrong = c.kind === "hazard_response" ? "reroute" : "x";
    // Always 95% sure, right half the time: ECE about 0.45.
    const pts = Array.from({ length: 10 }, (_, i) => scoreAnswer(c, i % 2 ? c.acceptable[0]! : wrong, 0.95));
    const r = summarize("cocky", pts, 0.55);
    expect(r.accuracy).toBeCloseTo(0.5);
    expect(r.ece).toBeCloseTo(0.45, 2);
    expect(r.escalated).toBe(0);
  });

  it("leaves failed calls out of the scores", () => {
    const c = CASES[0]!;
    const r = summarize("flaky", [scoreAnswer(c, "error", 0, "HTTP 503"), scoreAnswer(c, c.acceptable[0]!, 0.8)], 0.55);
    expect(r.accuracy).toBe(1);
    expect(r.points).toHaveLength(2);
  });
});
