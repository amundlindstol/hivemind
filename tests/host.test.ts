import { afterEach, describe, expect, it, vi } from "vitest";
import { AiHost } from "../src/ai/host";
import { planOffline } from "../src/ai/offlinePlanner";
import { Simulation } from "../src/sim/simulation";
import { extractDecision } from "../server/jev";

const HEALTH = { claude: true, jev: false, plannerModel: "test-model", decisionModel: "test-model" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => vi.unstubAllGlobals());

describe("AI host: planner repair loop", () => {
  it("feeds validator errors back and applies the repaired plan", async () => {
    const sim = new Simulation({ seed: 1 });
    const good = planOffline("Haul 60 t of gravel from pile A to the crusher, then park.", sim).plan;
    // First answer: gravel to a dump that doesn't exist (schema error). Second: valid.
    const bad = { ...good, tasks: good.tasks.map((t) => (t.kind === "haul" ? { ...t, to: "moon" } : t)) };
    const bodies: Array<{ feedback: { errors: string[] } | null }> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse({ plan: bodies.length === 1 ? bad : good, usage: { model: "m", inputTokens: 1, outputTokens: 1, costUsd: 0.0001, latencyMs: 5 } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const host = new AiHost(sim);
    host.health = HEALTH;
    const trace = await host.plan("haul some gravel");
    expect(trace.attempts.length).toBe(2);
    expect(trace.attempts[0]!.errors.length).toBeGreaterThan(0);
    expect(bodies[0]!.feedback).toBeNull();
    expect(bodies[1]!.feedback?.errors.length).toBeGreaterThan(0);
    expect(trace.source).toBe("llm");
    expect(trace.costUsd).toBeCloseTo(0.0002);
    sim.step();
    expect(sim.mission?.id).toBe(trace.missionId);
  });

  it("falls back to the offline planner when the API fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "no key" }, 503)));
    const sim = new Simulation({ seed: 1 });
    const host = new AiHost(sim);
    host.health = HEALTH;
    const trace = await host.plan("Haul 60 t of gravel from pile A to the crusher.");
    expect(trace.attempts[0]!.httpError).toContain("no key");
    expect(trace.source).toBe("offline");
    expect(trace.final).not.toBeNull();
  });

  it("gives up after three invalid LLM plans and uses the offline parser", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ plan: { summary: "x", tasks: [], noGoZones: [], notes: "" } })));
    const sim = new Simulation({ seed: 1 });
    const host = new AiHost(sim);
    host.health = HEALTH;
    const trace = await host.plan("Haul 60 t of gravel from pile A to the crusher.");
    expect(trace.attempts.filter((a) => a.source === "llm").length).toBe(3);
    expect(trace.source).toBe("offline");
  });
});

describe("AI host: decisions", () => {
  it("uses the remote engine's typed answer and records the rules shadow", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ choice: "wait", confidence: 0.9, rationale: "remote", usage: { costUsd: 0.00001 } })));
    const sim = new Simulation({ seed: 2 });
    const host = new AiHost(sim);
    host.engine = "claude";
    sim.enqueue({ type: "spawnPerson", cell: { x: 9, y: 21 } });
    // Fabricate a request through the public path: run until a machine asks something.
    const prompt = "Haul 60 t of gravel from pile A to the crusher.";
    sim.enqueue({ type: "applyPlan", missionId: "m", prompt, plan: planOffline(prompt, sim).plan, source: "offline" });
    let asked = false;
    for (let i = 0; i < 3000 && !asked; i++) {
      host.pump();
      sim.step();
      asked = host.decisions.length > 0 || sim.pendingDecisionRequests().length > 0;
    }
    expect(asked).toBe(true);
    host.pump();
    await vi.waitFor(() => expect(host.decisions.length).toBeGreaterThan(0));
    const d = host.decisions[0]!;
    expect(d.engine).toBe("claude");
    expect(d.decision.choice).toBe("wait");
    expect(d.shadow.choice).toBeTruthy();
  });

  it("falls back to rules when the remote engine errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "upstream down" }, 502)));
    const sim = new Simulation({ seed: 2 });
    const host = new AiHost(sim);
    host.engine = "jev";
    const prompt = "Haul 60 t of gravel from pile A to the crusher.";
    sim.enqueue({ type: "applyPlan", missionId: "m", prompt, plan: planOffline(prompt, sim).plan, source: "offline" });
    sim.enqueue({ type: "spawnPerson", cell: { x: 9, y: 21 } });
    for (let i = 0; i < 3000 && host.decisions.length === 0; i++) {
      host.pump();
      sim.step();
      await Promise.resolve();
    }
    expect(host.decisions.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(host.decisions.length).toBeGreaterThan(0));
    expect(host.decisions[0]!.engine).toBe("rules");
    expect(host.decisions[0]!.fallback).toContain("upstream down");
  });
});

describe("Jev response parsing (defensive, format unverified)", () => {
  const options = ["wait", "reroute", "request_operator"];
  it("finds an enum answer with confidence in several shapes", () => {
    expect(extractDecision({ results: [{ name: "action", value: "reroute", confidence: 0.83 }] }, options)).toEqual({ choice: "reroute", confidence: 0.83 });
    expect(extractDecision({ output: { action: { answer: "wait", probability: 0.6 } } }, options)).toEqual({ choice: "wait", confidence: 0.6 });
    expect(extractDecision({ choice: "request_operator" }, options)).toEqual({ choice: "request_operator", confidence: 0.5 });
  });
  it("rejects answers outside the allowed options", () => {
    expect(extractDecision({ value: "drive_through", confidence: 0.99 }, options)).toBeNull();
    expect(extractDecision("nonsense", options)).toBeNull();
  });
  it("clamps confidence to [0, 1]", () => {
    expect(extractDecision({ value: "wait", confidence: 7 }, options)?.confidence).toBe(1);
  });
});
