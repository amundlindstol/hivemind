/**
 * Forking: a run is a pure function of (seed, timed commands), so any moment of
 * it can be rebuilt by replaying the command log into a fresh simulation. The
 * forecast, the timeline (rewind) and the challenge baseline all build on this.
 */
import { decideByRules } from "../ai/providers/rules";
import type { MissionPlan } from "../ai/schema";
import { productivity } from "./productivity";
import type { SiteId } from "./site";
import { Simulation } from "./simulation";
import { DT, type TimedCommand } from "./types";

/** Rebuild the state at `tick` from a command log. Commands at or after `tick` are left out. */
export function rebuild(seed: number, commands: readonly TimedCommand[], tick: number, site: SiteId = "quarry"): Simulation {
  const sim = new Simulation({ seed, site });
  let i = 0;
  while (sim.tick < tick) {
    while (i < commands.length && commands[i]!.tick <= sim.tick) sim.enqueue(structuredClone(commands[i++]!.command));
    sim.step();
  }
  // Commands stamped exactly at `tick` were queued but not applied in the original run yet.
  while (i < commands.length && commands[i]!.tick === tick) sim.enqueue(structuredClone(commands[i++]!.command));
  return sim;
}

/**
 * How the forecast plays the future: decisions by the rule engine, operator
 * hand-overs answered after `operatorDelayTicks` (like a person would), no new
 * disruptions. With the rule engine live and nobody intervening, it is exact.
 */
export function playForward(sim: Simulation, ticks: number, operatorDelayTicks = 30): void {
  for (let i = 0; i < ticks; i++) {
    for (const req of sim.pendingDecisionRequests()) {
      const d = decideByRules(req);
      sim.enqueue({ type: "resolveDecision", result: { requestId: req.id, ...d, provider: "rules", latencyMs: 0 } });
    }
    for (const req of sim.operatorRequests()) {
      if (sim.tick - req.tick < operatorDelayTicks) continue;
      const choice = req.options.find((o) => o !== "request_operator" && o !== "wait") ?? req.options[0]!;
      sim.enqueue({
        type: "resolveDecision",
        result: { requestId: req.id, choice, confidence: 1, rationale: "Operator decision (forecast).", provider: "operator", latencyMs: 0 },
      });
    }
    sim.step();
  }
}

// ------------------------------------------------------------------ forecast

export interface PlanVariant {
  label: string;
  plan: MissionPlan;
}

export interface ForecastResult {
  label: string;
  /** Site seconds from now until the mission is done, or null if it doesn't finish in the horizon. */
  finishSeconds: number | null;
  tonnes: number;
  tonnesPerHour: number;
  estops: number;
  decisions: number;
  operatorCalls: number;
  incidents: number;
  /** Productivity bottleneck over the run: loader, traffic, trucks, balanced. */
  bottleneck: string;
  /** Share of working trucks' time spent waiting in traffic (0..1). */
  trafficShare: number;
  /** Tonnes delivered since the fork, sampled every CURVE_STEP ticks (index 0 = the fork). */
  curve: number[];
}

export const CURVE_STEP = 50;

/** Alternatives worth comparing to a plan: other truck counts, and independent hauls in parallel. */
export function planVariants(plan: MissionPlan, workingTrucks: number, max = 4): PlanVariant[] {
  const out: PlanVariant[] = [{ label: "As planned", plan }];
  const hauls = plan.tasks.filter((t) => t.kind === "haul");
  if (hauls.length === 0) return out;
  const planned = Math.min(workingTrucks, Math.max(...hauls.map((t) => t.maxTrucks)));
  const counts = [...new Set([planned - 1, planned + 1, planned - 2, 1, workingTrucks])].filter(
    (k) => k >= 1 && k <= workingTrucks && k !== planned,
  );
  const haulIds = new Set(hauls.map((t) => t.id));
  const chained = hauls.some((t) => t.dependsOn.some((d) => haulIds.has(d)));
  if (chained) {
    const p = structuredClone(plan);
    for (const t of p.tasks) if (t.kind === "haul") t.dependsOn = t.dependsOn.filter((d) => !haulIds.has(d));
    out.push({ label: "Hauls in parallel", plan: p });
  }
  for (const k of counts.sort((a, b) => b - a)) {
    if (out.length >= max) break;
    const p = structuredClone(plan);
    for (const t of p.tasks) if (t.kind === "haul") t.maxTrucks = k;
    out.push({ label: `${k} truck${k === 1 ? "" : "s"}`, plan: p });
  }
  return out;
}

/** Fork the run at `tick`, apply `plan` and play it to the end (or the horizon). */
export function forecast(seed: number, commands: readonly TimedCommand[], tick: number, variant: PlanVariant, horizonTicks: number, site: SiteId = "quarry"): ForecastResult {
  const sim = rebuild(seed, commands, tick, site);
  sim.enqueue({ type: "applyPlan", missionId: "forecast", prompt: variant.label, plan: variant.plan, source: "forecast" });
  const before = { ...sim.metrics };
  const trucks = sim.machines.filter((m) => m.kind === "truck");
  const tally = () =>
    trucks.reduce(
      (a, m) => {
        const st = m.stats.stateTicks;
        a.queued += st.queued ?? 0;
        a.active += Object.entries(st).reduce((x, [k, v]) => (k === "idle" || k === "parked" ? x : x + v), 0);
        return a;
      },
      { queued: 0, active: 0 },
    );
  const t0 = tally();
  const start = sim.tick;
  const curve = [0];
  while (sim.tick - start < horizonTicks) {
    playForward(sim, 10);
    if ((sim.tick - start) % CURVE_STEP === 0) curve.push(sim.metrics.tonnesDelivered - before.tonnesDelivered);
    if (sim.mission?.doneTick != null) break;
  }
  const done = sim.mission?.doneTick ?? null;
  const prod = productivity(sim);
  const t1 = tally();
  const active = t1.active - t0.active;
  const tonnes = sim.metrics.tonnesDelivered - before.tonnesDelivered;
  const seconds = ((done ?? sim.tick) - start) * DT;
  return {
    label: variant.label,
    finishSeconds: done === null ? null : (done - start) * DT,
    tonnes,
    tonnesPerHour: seconds > 0 ? (tonnes / seconds) * 3600 : 0,
    estops: sim.metrics.estops - before.estops,
    decisions: sim.metrics.decisions - before.decisions,
    operatorCalls: sim.metrics.operatorCalls - before.operatorCalls,
    incidents: sim.metrics.incidents - before.incidents,
    bottleneck: prod?.bottleneck ?? "gathering",
    trafficShare: active > 0 ? (t1.queued - t0.queued) / active : 0,
    curve,
  };
}
