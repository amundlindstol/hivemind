/**
 * Adapter for TypeSafe AI's Jev ("System One" decision model).
 *
 * UNVERIFIED: the request/response shape below is inferred from public
 * write-ups (typed queries against a state, structured values with a
 * confidence). It is isolated here so it can be corrected against the real
 * docs without touching anything else. See QUESTIONS.md.
 */
import { config } from "./config";
import { UpstreamError, type Usage } from "./anthropic";
import type { DecideRequest } from "./schemas";

export async function decideWithJev(req: DecideRequest, apiKey = config.typesafeKey): Promise<{ choice: string; confidence: number; rationale: string; usage: Usage }> {
  if (!apiKey) throw new UpstreamError("No TYPESAFE_API_KEY configured on the server.", 503);
  const started = Date.now();
  const body = {
    model: config.jevModel,
    state: { situation: req.kind, briefing: req.briefing, ...req.context },
    queries: [
      {
        name: "choice",
        question: req.question,
        type: { enum: req.options },
      },
    ],
  };
  let res: Response;
  try {
    res = await fetch(config.typesafeUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new UpstreamError("Could not reach the Jev API.", 504);
  }
  if (!res.ok) throw new UpstreamError(`Jev API error ${res.status}: ${(await res.text()).slice(0, 200)}`, 502);
  const json = (await res.json()) as unknown;
  const parsed = extractDecision(json, req.options);
  if (!parsed) throw new UpstreamError("Unrecognised Jev response shape (see server/jev.ts).", 502);
  const inputTokens = Math.ceil(JSON.stringify(body).length / 4);
  return {
    ...parsed,
    rationale: "Jev decision (typed output, model-reported confidence).",
    usage: { model: config.jevModel, inputTokens, outputTokens: 0, costUsd: (inputTokens * 42) / 1e9, latencyMs: Date.now() - started },
  };
}

/** Accept a few plausible response shapes; return null if none match. */
export function extractDecision(json: unknown, options: string[]): { choice: string; confidence: number } | null {
  const candidates: unknown[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 4 || v === null || typeof v !== "object") return;
    candidates.push(v);
    for (const child of Object.values(v as Record<string, unknown>)) walk(child, depth + 1);
  };
  walk(json, 0);
  for (const c of candidates) {
    const o = c as Record<string, unknown>;
    const value = o.value ?? o.answer ?? o.result ?? o.choice;
    const conf = o.confidence ?? o.probability ?? o.p;
    if (typeof value === "string" && options.includes(value)) {
      return { choice: value, confidence: typeof conf === "number" ? Math.max(0, Math.min(1, conf)) : 0.5 };
    }
  }
  return null;
}
