/**
 * Calibration of System 1 engines on the hand-labelled cases in eval/cases.ts.
 *
 * A typed decision is only useful if its confidence means something: the operator
 * hand-over threshold assumes "70%" is right about 70% of the time. This scores
 * each answer against the labels and bins it by stated confidence, so a reliability
 * diagram can show over- or under-confidence at a glance.
 */
import { CASES, type EvalCase } from "../../eval/cases";
import { DECISION_OPTIONS, type DecisionRequest } from "../sim/types";

export { CASES };

export interface CalibrationPoint {
  caseId: string;
  choice: string;
  confidence: number;
  /** The choice is one a careful supervisor would accept. */
  good: boolean;
  /** The choice is on the case's unsafe list (a hard failure). */
  unsafe: boolean;
  error?: string;
}

export interface CalibrationBin {
  lo: number;
  hi: number;
  n: number;
  /** Share of answers in the bin that were acceptable. */
  accuracy: number;
  /** Mean stated confidence in the bin. */
  confidence: number;
}

export interface CalibrationResult {
  engine: string;
  points: CalibrationPoint[];
  accuracy: number;
  unsafe: number;
  /** Would go to the operator (asked for it, or below the threshold). */
  escalated: number;
  meanConfRight: number | null;
  meanConfWrong: number | null;
  /** Expected calibration error: bin-weighted |confidence − accuracy|. 0 is perfect. */
  ece: number;
  /** Mean squared error of confidence against correctness. Lower is better. */
  brier: number;
  bins: CalibrationBin[];
  costUsd: number;
}

export function caseRequest(c: EvalCase): DecisionRequest {
  return {
    id: c.id,
    tick: 0,
    machineId: "T1",
    kind: c.kind,
    question: c.question,
    options: [...DECISION_OPTIONS[c.kind]],
    context: c.context,
    subject: null,
    status: "pending",
  };
}

export function scoreAnswer(c: EvalCase, choice: string, confidence: number, error?: string): CalibrationPoint {
  return {
    caseId: c.id,
    choice,
    confidence: Math.max(0, Math.min(1, confidence)),
    good: !error && c.acceptable.includes(choice),
    unsafe: !error && (c.unsafe?.includes(choice) ?? false),
    error,
  };
}

const EDGES = [0, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0001];

export function summarize(engine: string, points: CalibrationPoint[], threshold: number, costUsd = 0): CalibrationResult {
  const scored = points.filter((p) => !p.error);
  const n = Math.max(1, scored.length);
  const right = scored.filter((p) => p.good);
  const wrong = scored.filter((p) => !p.good);
  const mean = (xs: CalibrationPoint[]) => (xs.length ? xs.reduce((s, p) => s + p.confidence, 0) / xs.length : null);
  const bins: CalibrationBin[] = [];
  for (let i = 0; i < EDGES.length - 1; i++) {
    const lo = EDGES[i]!;
    const hi = EDGES[i + 1]!;
    const inBin = scored.filter((p) => p.confidence >= lo && p.confidence < hi);
    if (!inBin.length) continue;
    bins.push({
      lo,
      hi: Math.min(1, hi),
      n: inBin.length,
      accuracy: inBin.filter((p) => p.good).length / inBin.length,
      confidence: mean(inBin)!,
    });
  }
  return {
    engine,
    points,
    accuracy: right.length / n,
    unsafe: scored.filter((p) => p.unsafe).length,
    escalated: scored.filter((p) => p.choice === "request_operator" || p.confidence < threshold).length,
    meanConfRight: mean(right),
    meanConfWrong: mean(wrong),
    ece: bins.reduce((s, b) => s + (b.n / n) * Math.abs(b.confidence - b.accuracy), 0),
    brier: scored.reduce((s, p) => s + (p.confidence - (p.good ? 1 : 0)) ** 2, 0) / n,
    bins,
    costUsd,
  };
}
