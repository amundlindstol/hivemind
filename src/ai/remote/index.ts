/**
 * The remote engines as the browser calls them. `AiHost` takes this as a parameter so
 * tests can put a fake in its place.
 */
import type { PlanRequest } from "../brief";
import type { AskRequest, DecideRequest, ExplainRequest, ReportRequest, Usage } from "./requests";

export interface Remote {
  checkAnthropicKey(key: string): Promise<void>;
  plan(req: PlanRequest, key: string): Promise<{ plan: unknown; usage: Usage }>;
  decide(req: DecideRequest, key: string): Promise<{ choice: string; confidence: number; rationale: string; usage: Usage }>;
  explain(req: ExplainRequest, key: string): Promise<{ answer: string; cites: number[]; usage: Usage }>;
  report(req: ReportRequest, key: string): Promise<{ sections: Array<{ title: string; sentences: Array<{ text: string; cites: number[] }> }>; usage: Usage }>;
  ask(req: AskRequest, key: string): Promise<{ answerable: boolean; sentences: Array<{ text: string; cites: number[] }>; usage: Usage }>;
}

/** The Anthropic SDK loads on the first call, so a visit without a key never downloads it. */
const claude = () => import("./claude");

export const browserRemote: Remote = {
  checkAnthropicKey: async (key) => (await claude()).checkAnthropicKey(key),
  plan: async (req, key) => (await claude()).planWithClaude(req, key),
  decide: async (req, key) => (req.provider === "jev" ? (await import("./jev")).decideWithJev(req, key) : (await claude()).decideWithClaude(req, key)),
  explain: async (req, key) => (await claude()).explainWithClaude(req, key),
  report: async (req, key) => (await claude()).reportWithClaude(req, key),
  ask: async (req, key) => (await claude()).askWithClaude(req, key),
};

/** Rejects if `p` takes longer than `ms`. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${Math.round(ms / 1000)} s`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}
