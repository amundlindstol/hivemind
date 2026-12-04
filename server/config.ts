import { existsSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 8787),
  anthropicKey: process.env.ANTHROPIC_API_KEY || "",
  typesafeKey: process.env.TYPESAFE_API_KEY || "",
  typesafeUrl: process.env.TYPESAFE_API_URL || "https://api.typesafe.ai/v1/systemone",
  jevModel: process.env.JEV_MODEL || "jev-latest",
  plannerModel: process.env.PLANNER_MODEL || "claude-haiku-5-5",
  decisionModel: process.env.DECISION_MODEL || "claude-haiku-5-5",
  rateLimitPerHour: num(process.env.RATE_LIMIT_PER_HOUR, 60),
  /** Hard daily cap on AI calls for the whole server (protects the bill). */
  dailyCap: num(process.env.DAILY_CALL_CAP, 1500),
  /** Trust X-Forwarded-For for the client IP. Only set this behind a reverse proxy that sets it. */
  trustProxy: process.env.TRUST_PROXY === "1",
};

/** USD per million tokens (input, output). Used only for the cost read-out in the UI. */
export const PRICES: Record<string, [number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-opus-5-5": [4, 20],
};

export function costUsd(model: string, input: number, output: number): number | null {
  const p = PRICES[model];
  if (!p) return null;
  return (input * p[0] + output * p[1]) / 1e6;
}
