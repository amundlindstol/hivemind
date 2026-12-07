/**
 * Browser-side orchestration between the simulation and the AI engines.
 *
 *  - System 2 (planner): prompt -> LLM (or offline parser) -> strict schema ->
 *    semantic validator -> on errors, feed them back and retry (max 3) ->
 *    apply as a command. Falls back to the offline planner if the LLM is
 *    unavailable.
 *  - System 1 (decisions): each pending DecisionRequest goes to the selected
 *    engine. Remote engines time out to the rule engine. The rule engine also
 *    runs in "shadow" on every request, so engines can be compared live.
 *
 * All AI output enters the simulation as commands, so runs stay replayable.
 */
import type { Simulation } from "../sim/simulation";
import type { DecisionRequest, ProviderName } from "../sim/types";
import { buildBrief } from "./brief";
import { type Decision, describeDecisionKind } from "./decisions";
import { type Explanation, explainOffline } from "./explain";
import { type AskAnswer, askFacts, checkAnswer, searchAnswer } from "./ask";
import { type ReportSection, type ReportSentence, type ShiftReport, checkReport, templateReport } from "./report";
import { planOffline } from "./offlinePlanner";
import { decideByRules } from "./providers/rules";
import { type MissionPlan, makePlanSchema } from "./schema";
import { validatePlan } from "./validator";

export type PlannerMode = "auto" | "llm" | "offline";
export type DecisionEngine = "rules" | "claude" | "jev";

export interface Health {
  claude: boolean;
  jev: boolean;
  plannerModel: string;
  decisionModel: string;
  /** The server accepts keys sent by the browser. */
  ownKeys?: boolean;
}

/**
 * API keys pasted into this browser tab for a demo. They live in sessionStorage (this tab
 * only, gone when it closes) and are forgotten at `expiresAt`. They go to this site's own
 * server with each AI call, which uses them for that call and keeps nothing.
 */
export interface OwnKeys {
  anthropic: string;
  typesafe: string;
  expiresAt: number;
}

const OWN_KEYS = "hivemind.ownKeys";

function loadOwnKeys(): OwnKeys | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const k = JSON.parse(sessionStorage.getItem(OWN_KEYS) ?? "null") as OwnKeys | null;
    if (k && k.expiresAt > Date.now() && (k.anthropic || k.typesafe)) return k;
  } catch {
    /* ignore */
  }
  sessionStorage.removeItem(OWN_KEYS);
  return null;
}

export interface UsageInfo {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  latencyMs: number;
}

export interface PlanAttempt {
  source: "llm" | "offline";
  plan: unknown;
  errors: string[];
  warnings: string[];
  usage: UsageInfo | null;
  httpError: string | null;
}

export interface PlannerTrace {
  prompt: string;
  attempts: PlanAttempt[];
  final: MissionPlan | null;
  source: "llm" | "offline" | "none";
  costUsd: number;
  latencyMs: number;
  missionId: string | null;
}

export interface DecisionRecord {
  request: DecisionRequest;
  engine: ProviderName;
  decision: Decision;
  shadow: Decision;
  latencyMs: number;
  costUsd: number;
  fallback: string | null;
}

export interface EngineStats {
  count: number;
  totalLatency: number;
  totalCost: number;
  agreeWithRules: number;
  escalated: number;
}

const MAX_ATTEMPTS = 3;

export class AiHost {
  /** What the server has configured itself. */
  serverHealth: Health | null = null;
  ownKeys: OwnKeys | null = loadOwnKeys();
  private forgetTimer: ReturnType<typeof setTimeout> | null = null;
  engine: DecisionEngine = "rules";
  plannerMode: PlannerMode = "auto";
  replaying = false;
  readonly traces: PlannerTrace[] = [];
  readonly decisions: DecisionRecord[] = [];
  readonly stats: Record<string, EngineStats> = {};
  private inflight = new Set<string>();
  private missionCounter = 1;
  listeners: Array<() => void> = [];

  constructor(
    private sim: Simulation,
    private readonly apiBase = "/api",
  ) {
    this.scheduleForget();
  }

  /** What can run: the server's own keys, or keys pasted in this tab. */
  get health(): Health | null {
    const h = this.serverHealth;
    if (!h) return null;
    const k = this.ownKeys;
    return { ...h, claude: h.claude || !!k?.anthropic, jev: h.jev || !!k?.typesafe };
  }

  set health(h: Health | null) {
    this.serverHealth = h;
  }

  /**
   * Use keys pasted in the page for `minutes`. The Anthropic key is checked first (a free
   * call); throws with the server's message if it's refused.
   */
  async useOwnKeys(anthropic: string, typesafe: string, minutes: number): Promise<void> {
    anthropic = anthropic.trim();
    typesafe = typesafe.trim();
    if (!anthropic && !typesafe) throw new Error("Paste a key first.");
    if (anthropic) {
      const r = await fetch(`${this.apiBase}/check-key`, { method: "POST", headers: { "content-type": "application/json", "x-anthropic-key": anthropic }, body: "{}", signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
    }
    this.ownKeys = { anthropic, typesafe, expiresAt: Date.now() + minutes * 60_000 };
    sessionStorage.setItem(OWN_KEYS, JSON.stringify(this.ownKeys));
    this.scheduleForget();
    this.emit();
  }

  forgetOwnKeys(): void {
    this.ownKeys = null;
    if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(OWN_KEYS);
    if (this.forgetTimer) clearTimeout(this.forgetTimer);
    this.forgetTimer = null;
    this.emit();
  }

  private scheduleForget(): void {
    if (this.forgetTimer) clearTimeout(this.forgetTimer);
    this.forgetTimer = null;
    if (!this.ownKeys) return;
    // setTimeout caps at about 24 days; keys live hours at most.
    this.forgetTimer = setTimeout(() => this.forgetOwnKeys(), Math.max(0, this.ownKeys.expiresAt - Date.now()));
  }

  /** Request headers: JSON, plus any keys pasted in this tab. */
  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.ownKeys?.anthropic) h["x-anthropic-key"] = this.ownKeys.anthropic;
    if (this.ownKeys?.typesafe) h["x-typesafe-key"] = this.ownKeys.typesafe;
    return h;
  }

  /** Swap the simulation (reset / replay) and drop in-flight work. */
  attach(sim: Simulation): void {
    this.sim = sim;
    this.inflight.clear();
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }

  async refreshHealth(): Promise<Health | null> {
    try {
      const r = await fetch(`${this.apiBase}/health`, { signal: AbortSignal.timeout(3000) });
      this.serverHealth = r.ok ? ((await r.json()) as Health) : null;
    } catch {
      this.serverHealth = null;
    }
    this.emit();
    return this.health;
  }

  // ------------------------------------------------------------- decisions

  /** Call once per frame: dispatch new decision requests. */
  pump(): void {
    if (this.replaying) return;
    for (const req of this.sim.pendingDecisionRequests()) {
      if (this.inflight.has(req.id)) continue;
      this.inflight.add(req.id);
      void this.dispatch(req, this.sim);
    }
  }

  private async dispatch(req: DecisionRequest, sim: Simulation): Promise<void> {
    const shadow = decideByRules(req);
    const started = performance.now();
    let decision: Decision = shadow;
    let engine: ProviderName = "rules";
    let costUsd = 0;
    let fallback: string | null = null;
    let latencyMs = 0;

    if (this.engine !== "rules") {
      try {
        const r = await this.askRemote(this.engine, req, 6000);
        decision = r.decision;
        engine = this.engine;
        costUsd = r.costUsd;
      } catch (e) {
        fallback = e instanceof Error ? e.message : String(e);
        decision = { ...shadow, rationale: `${shadow.rationale} (fallback: ${fallback})` };
      }
    }
    latencyMs = Math.round(performance.now() - started);
    this.inflight.delete(req.id);
    if (sim !== this.sim) return; // simulation was reset meanwhile

    sim.enqueue({ type: "resolveDecision", result: { requestId: req.id, ...decision, provider: engine, latencyMs } });
    this.decisions.push({ request: req, engine, decision, shadow, latencyMs, costUsd, fallback });
    if (this.decisions.length > 200) this.decisions.shift();
    const s = (this.stats[engine] ??= { count: 0, totalLatency: 0, totalCost: 0, agreeWithRules: 0, escalated: 0 });
    s.count++;
    s.totalLatency += latencyMs;
    s.totalCost += costUsd;
    if (decision.choice === shadow.choice) s.agreeWithRules++;
    if (decision.choice === "request_operator" || decision.confidence < sim.thresholdFor(req.kind)) s.escalated++;
    this.emit();
  }

  /** One typed decision from a remote engine (Claude or Jev). Throws on any failure. */
  async askRemote(engine: "claude" | "jev", req: DecisionRequest, timeoutMs = 15_000): Promise<{ decision: Decision; costUsd: number }> {
    const r = await fetch(`${this.apiBase}/decide`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        provider: engine,
        kind: req.kind,
        question: req.question,
        briefing: describeDecisionKind(req.kind),
        options: req.options,
        context: req.context,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await r.json()) as { choice?: string; confidence?: number; rationale?: string; usage?: UsageInfo; error?: string };
    if (!r.ok || !body.choice) throw new Error(body.error ?? `HTTP ${r.status}`);
    return { decision: { choice: body.choice, confidence: body.confidence ?? 0.5, rationale: body.rationale ?? "" }, costUsd: body.usage?.costUsd ?? 0 };
  }

  /** The remote operator (the user) answers a hand-over. */
  operatorAnswer(req: DecisionRequest, choice: string): void {
    this.sim.enqueue({
      type: "resolveDecision",
      result: { requestId: req.id, choice, confidence: 1, rationale: "Remote operator decision.", provider: "operator", latencyMs: 0 },
    });
  }

  // ------------------------------------------------------------------- why

  /**
   * "Why is this machine doing that?" The template answer is immediate; if Claude is
   * available it rephrases from the same facts (citing them), else the template stands.
   * `onUpdate` gets the template first, then the LLM answer if one arrives.
   */
  async explain(machineId: string, onUpdate: (e: Explanation & { note?: string; costUsd?: number }) => void): Promise<void> {
    const base = explainOffline(this.sim, machineId);
    onUpdate(base);
    if (!this.health?.claude) return;
    try {
      const r = await fetch(`${this.apiBase}/explain`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ machineId, facts: base.facts.map((f) => f.text.slice(0, 500)).slice(0, 24) }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await r.json()) as { answer?: string; cites?: number[]; usage?: UsageInfo; error?: string };
      if (!r.ok || !body.answer) throw new Error(body.error ?? `HTTP ${r.status}`);
      onUpdate({ ...base, answer: body.answer, cites: body.cites ?? [], source: "llm", costUsd: body.usage?.costUsd ?? 0 });
    } catch (e) {
      onUpdate({ ...base, note: `Claude unavailable (${e instanceof Error ? e.message : String(e)}); template answer.` });
    }
  }

  /**
   * Shift report. The template (built from logged facts) is immediate. With Claude, it
   * writes one from the same facts; `checkReport` drops any sentence that cites nothing
   * or states a number its cited facts don't contain, and the rest replaces the template.
   */
  async report(onUpdate: (r: ShiftReport & { note?: string; costUsd?: number; pending?: boolean }) => void): Promise<void> {
    const base = templateReport(this.sim);
    const useLlm = !!this.health?.claude;
    onUpdate({ ...base, pending: useLlm });
    if (!useLlm) return;
    try {
      const r = await fetch(`${this.apiBase}/report`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ facts: base.facts.map((f) => f.slice(0, 600)).slice(0, 80) }),
        signal: AbortSignal.timeout(45_000),
      });
      const body = (await r.json()) as { sections?: ReportSection[]; usage?: UsageInfo; error?: string };
      if (!r.ok || !body.sections) throw new Error(body.error ?? `HTTP ${r.status}`);
      const checked = checkReport(body.sections, base.facts);
      if (!checked.sections.length) throw new Error("no sentence passed the fact check");
      onUpdate({ facts: base.facts, sections: checked.sections, dropped: checked.dropped, source: "llm", costUsd: body.usage?.costUsd ?? 0 });
    } catch (e) {
      onUpdate({ ...base, note: `Claude unavailable (${e instanceof Error ? e.message : String(e)}); showing the template report.` });
    }
  }

  // ------------------------------------------------------------------- ask

  /**
   * A question about the run. The search answer (matching log entries) is immediate;
   * with Claude, an answer from the same facts replaces it once it passes the fact check.
   */
  async ask(question: string, onUpdate: (a: AskAnswer) => void): Promise<void> {
    const facts = askFacts(this.sim);
    const base = searchAnswer(question, facts);
    const useLlm = !!this.health?.claude;
    onUpdate({ ...base, pending: useLlm });
    if (!useLlm) return;
    try {
      const r = await fetch(`${this.apiBase}/ask`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ question: question.slice(0, 300), facts: facts.map((f) => f.text) }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await r.json()) as { answerable?: boolean; sentences?: ReportSentence[]; usage?: UsageInfo; error?: string };
      if (!r.ok || !body.sentences) throw new Error(body.error ?? `HTTP ${r.status}`);
      const checked = checkAnswer(question, body.sentences, facts, body.answerable === false);
      if (!checked.unanswered || body.answerable === false) onUpdate({ ...checked, costUsd: body.usage?.costUsd ?? 0 });
      else onUpdate({ ...base, dropped: checked.dropped, note: "No sentence of Claude's answer passed the fact check; showing the matching log entries." });
    } catch (e) {
      onUpdate({ ...base, note: `Claude unavailable (${e instanceof Error ? e.message : String(e)}); showing the matching log entries.` });
    }
  }

  // --------------------------------------------------------------- planner

  /**
   * Plan a mission. With `apply: false` the validated plan is only returned (for the
   * forecast to compare options); `applyPlan` then sends the chosen one to the fleet.
   */
  async plan(prompt: string, opts: { apply?: boolean } = {}): Promise<PlannerTrace> {
    const started = performance.now();
    const trace: PlannerTrace = { prompt, attempts: [], final: null, source: "none", costUsd: 0, latencyMs: 0, missionId: null };
    this.traces.unshift(trace);
    this.emit();
    const sim = this.sim;
    const useLlm = this.plannerMode === "llm" || (this.plannerMode === "auto" && !!this.health?.claude);

    if (useLlm) {
      let feedback: { previousPlan: string; errors: string[] } | null = null;
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const attempt: PlanAttempt = { source: "llm", plan: null, errors: [], warnings: [], usage: null, httpError: null };
        trace.attempts.push(attempt);
        this.emit();
        try {
          const r = await fetch(`${this.apiBase}/plan`, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify({ prompt, brief: buildBrief(sim), feedback }),
            signal: AbortSignal.timeout(45_000),
          });
          const body = (await r.json()) as { plan?: unknown; usage?: UsageInfo; error?: string };
          if (!r.ok || !body.plan) throw new Error(body.error ?? `HTTP ${r.status}`);
          attempt.plan = body.plan;
          attempt.usage = body.usage ?? null;
          trace.costUsd += body.usage?.costUsd ?? 0;
        } catch (e) {
          attempt.httpError = e instanceof Error ? e.message : String(e);
          break;
        }
        const checked = this.check(attempt.plan, sim);
        attempt.errors = checked.errors;
        attempt.warnings = checked.warnings;
        this.emit();
        if (checked.plan) {
          trace.final = checked.plan;
          trace.source = "llm";
          break;
        }
        feedback = { previousPlan: JSON.stringify(attempt.plan).slice(0, 6000), errors: checked.errors.slice(0, 12) };
      }
    }

    if (!trace.final) {
      const offline = planOffline(prompt, sim);
      const attempt: PlanAttempt = { source: "offline", plan: offline.plan, errors: [], warnings: [], usage: null, httpError: null };
      trace.attempts.push(attempt);
      const checked = offline.plan.tasks.length
        ? this.check(offline.plan, sim)
        : { plan: null, errors: [offline.plan.notes], warnings: [] };
      attempt.errors = checked.errors;
      attempt.warnings = checked.warnings;
      if (checked.plan) {
        trace.final = checked.plan;
        trace.source = "offline";
      }
    }

    trace.latencyMs = Math.round(performance.now() - started);
    if (trace.final && sim === this.sim && opts.apply !== false) this.applyPlan(trace, trace.final);
    this.emit();
    return trace;
  }

  /** Send a validated plan (the trace's own, or a variant of it) to the fleet. */
  applyPlan(trace: PlannerTrace, plan: MissionPlan, note = ""): string {
    const missionId = `M${this.missionCounter++}`;
    trace.missionId = missionId;
    const source = trace.source === "llm" ? `LLM ${this.health?.plannerModel ?? ""}`.trim() : "offline parser";
    this.sim.enqueue({ type: "applyPlan", missionId, prompt: trace.prompt, plan, source: note ? `${source}, ${note}` : source });
    this.emit();
    return missionId;
  }

  /** Strict schema + semantic validation. Returns the typed plan if valid. */
  private check(raw: unknown, sim: Simulation): { plan: MissionPlan | null; errors: string[]; warnings: string[] } {
    const schema = makePlanSchema(sim.site, sim.openClearTargetIds()).Plan;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const errors = parsed.error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "plan"}: ${i.message}`);
      return { plan: null, errors, warnings: [] };
    }
    const plan = parsed.data as MissionPlan;
    const v = validatePlan(plan, sim);
    return { plan: v.ok ? plan : null, errors: v.errors, warnings: v.warnings };
  }
}
