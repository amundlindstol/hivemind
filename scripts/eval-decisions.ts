/**
 * Compare System 1 decision engines on the hand-labelled cases in eval/cases.ts.
 *
 *   npm run eval              # rules only (no keys needed)
 *   ANTHROPIC_API_KEY=... npm run eval
 *   TYPESAFE_API_KEY=...  npm run eval
 *
 * Reports accuracy (choice is acceptable), unsafe answers, how often the engine
 * would hand over to the operator (confidence < threshold), latency and cost.
 */
import { writeFileSync } from "node:fs";
import { describeDecisionKind } from "../src/ai/decisions";
import { decideByRules } from "../src/ai/providers/rules";
import { DECISION_OPTIONS, type DecisionRequest } from "../src/sim/types";
import { CASES, type EvalCase } from "../eval/cases";
import { config } from "../server/config";

const THRESHOLD = 0.55;

interface Answer {
  choice: string;
  confidence: number;
  latencyMs: number;
  costUsd: number;
  error?: string;
}
type Engine = { name: string; run: (c: EvalCase) => Promise<Answer> };

function toRequest(c: EvalCase): DecisionRequest {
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
  } as DecisionRequest;
}

const engines: Engine[] = [
  {
    name: "rules",
    run: async (c) => {
      const t = performance.now();
      const d = decideByRules(toRequest(c));
      return { choice: d.choice, confidence: d.confidence, latencyMs: performance.now() - t, costUsd: 0 };
    },
  },
];

async function remote(name: "claude" | "jev"): Promise<Engine> {
  const mod = name === "claude" ? await import("../server/anthropic") : await import("../server/jev");
  const decide = name === "claude" ? (mod as typeof import("../server/anthropic")).decideWithClaude : (mod as typeof import("../server/jev")).decideWithJev;
  return {
    name,
    run: async (c) => {
      const t = performance.now();
      try {
        const r = await decide({
          provider: name,
          kind: c.kind,
          question: c.question,
          briefing: describeDecisionKind(c.kind),
          options: [...DECISION_OPTIONS[c.kind]],
          context: c.context,
        });
        return { choice: r.choice, confidence: r.confidence, latencyMs: performance.now() - t, costUsd: r.usage.costUsd ?? 0 };
      } catch (e) {
        return { choice: "error", confidence: 0, latencyMs: performance.now() - t, costUsd: 0, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}

if (config.anthropicKey) engines.push(await remote("claude"));
if (config.typesafeKey) engines.push(await remote("jev"));

const rows: string[] = [];
const summary: string[] = [];
const perCase = new Map<string, string[]>();
for (const e of engines) {
  let ok = 0;
  let unsafe = 0;
  let escalated = 0;
  let errors = 0;
  let latency = 0;
  let cost = 0;
  let confRight = 0;
  let confWrong = 0;
  let nWrong = 0;
  for (const c of CASES) {
    const a = await e.run(c);
    const good = c.acceptable.includes(a.choice);
    const bad = c.unsafe?.includes(a.choice) ?? false;
    if (a.error) errors++;
    if (good) {
      ok++;
      confRight += a.confidence;
    } else {
      nWrong++;
      confWrong += a.confidence;
    }
    if (bad) unsafe++;
    if (a.choice === "request_operator" || a.confidence < THRESHOLD) escalated++;
    latency += a.latencyMs;
    cost += a.costUsd;
    const mark = a.error ? "error" : `${good ? "✓" : bad ? "✗ UNSAFE" : "✗"} ${a.choice} ${Math.round(a.confidence * 100)}%`;
    perCase.set(c.id, [...(perCase.get(c.id) ?? []), mark]);
  }
  const n = CASES.length;
  summary.push(
    `| ${e.name} | ${ok}/${n} (${Math.round((ok / n) * 100)}%) | ${unsafe} | ${escalated} | ${(confRight / Math.max(1, ok)).toFixed(2)} / ${nWrong ? (confWrong / nWrong).toFixed(2) : "–"} | ${Math.round(latency / n)} ms | $${cost.toFixed(5)} | ${errors} |`,
  );
}
for (const c of CASES) rows.push(`| ${c.id} | ${c.acceptable.join(", ")} | ${(perCase.get(c.id) ?? []).join(" | ")} | ${c.note} |`);

const out = [
  `# Decision engine evaluation`,
  ``,
  `${CASES.length} hand-labelled situations (eval/cases.ts). Operator threshold ${THRESHOLD}.`,
  ``,
  `| engine | acceptable | unsafe | to operator | mean conf. right / wrong | avg latency | total cost | errors |`,
  `| --- | --- | --- | --- | --- | --- | --- | --- |`,
  ...summary,
  ``,
  `| case | acceptable | ${engines.map((e) => e.name).join(" | ")} | why |`,
  `| --- | --- | ${engines.map(() => "---").join(" | ")} | --- |`,
  ...rows,
  ``,
].join("\n");
console.log(out);
writeFileSync("eval/results.md", out);
