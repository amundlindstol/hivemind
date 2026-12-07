/** What the browser sends to the remote engines (Claude, Jev). */
import type { DecisionKind } from "../../sim/types";

export interface DecideRequest {
  provider: "claude" | "jev";
  kind: DecisionKind;
  question: string;
  briefing: string;
  options: string[];
  context: Record<string, number | string | boolean>;
}

export interface ExplainRequest {
  machineId: string;
  facts: string[];
}

export interface ReportRequest {
  facts: string[];
}

export interface AskRequest {
  question: string;
  facts: string[];
}

export interface Usage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  latencyMs: number;
}

/** A remote engine failed; the message is shown to the visitor as is. */
export class RemoteError extends Error {}
