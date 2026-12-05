import { describe, expect, it } from "vitest";
import { planOffline } from "../src/ai/offlinePlanner";
import { decideByRules } from "../src/ai/providers/rules";
import { runHeadless, runUntilMissionDone } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import type { DecisionRequest } from "../src/sim/types";
import { startMission, stateHash } from "./helpers";

describe("simulation", () => {
  it("completes a haul mission and parks", () => {
    const sim = new Simulation({ seed: 3 });
    startMission(sim, "Haul 120 t of gravel from pile A to the crusher, then park.");
    runUntilMissionDone(sim, 9000);
    expect(sim.mission!.doneTick).not.toBeNull();
    expect(sim.metrics.tonnesDelivered).toBeCloseTo(120);
    expect(sim.dump("crusher")!.received.gravel).toBeCloseTo(120);
    expect(sim.pile("A")!.tonnes).toBeCloseTo(540 - 120);
    expect(sim.machines.filter((m) => m.kind !== "drone").every((m) => m.state === "parked")).toBe(true);
  });

  it("is deterministic and replays bit-for-bit from recorded commands", () => {
    const run = () => {
      const sim = new Simulation({ seed: 9 });
      startMission(sim, "Haul 90 t of rock from pile C to the crusher");
      runHeadless(sim, 300);
      sim.enqueue({ type: "spawnPerson", cell: { x: 20, y: 20 } });
      runHeadless(sim, 900);
      return sim;
    };
    const a = run();
    const b = run();
    expect(stateHash(a)).toBe(stateHash(b));

    // Replay: a fresh sim fed only the recorded commands (no AI calls).
    const replay = new Simulation({ seed: 9 });
    let i = 0;
    while (replay.tick < a.tick) {
      while (i < a.recorded.length && a.recorded[i]!.tick === replay.tick) replay.enqueue(a.recorded[i++]!.command);
      replay.step();
    }
    expect(stateHash(replay)).toBe(stateHash(a));
  });

  it("stops for a person on the haul road and never hits them", () => {
    const sim = new Simulation({ seed: 4 });
    startMission(sim, "Haul 180 t of gravel from pile A to the crusher with 4 trucks");
    runHeadless(sim, 700); // trucks are on the main road by then
    sim.enqueue({ type: "spawnPerson", cell: { x: 12, y: 20 } });
    sim.enqueue({ type: "spawnPerson", cell: { x: 30, y: 21 } });
    runUntilMissionDone(sim, 12000);
    expect(sim.metrics.estops).toBeGreaterThan(0);
    expect(sim.metrics.incidents).toBe(0);
    expect(sim.mission!.doneTick).not.toBeNull();
  });

  it("detects debris on the ramp, requests clearing and recovers", () => {
    const sim = new Simulation({ seed: 11 });
    startMission(sim, "Haul 150 t of gravel from pile A to the crusher, then park.");
    runHeadless(sim, 400);
    sim.enqueue({ type: "placeDebris", cell: { x: 9, y: 16 } });
    runUntilMissionDone(sim, 15000);
    expect(sim.tasks.some((t) => t.spec.kind === "clear" && t.status === "done")).toBe(true);
    expect(sim.decisionLog.some((d) => d.request.kind === "blocked_route" && d.result.choice === "request_clearing")).toBe(true);
    expect(sim.mission!.doneTick).not.toBeNull();
  });

  it("untangles the one-lane ramp when the only routes are blocked and the excavator is down", () => {
    const sim = new Simulation({ seed: 7 });
    startMission(sim, "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.");
    runHeadless(sim, 230);
    sim.enqueue({ type: "breakMachine", machineId: "X1" });
    // A rock on the ramp: the first ramp cell no machine stands on (debris can't drop on one).
    const ramp = [14, 15, 13, 16, 12, 17].map((y) => ({ x: 9, y })).find((c) => !sim.machines.some((m) => m.cell.x === c.x && m.cell.y === c.y))!;
    for (const cell of [{ x: 30, y: 8 }, { x: 30, y: 9 }, ramp]) sim.enqueue({ type: "placeDebris", cell });
    runHeadless(sim, 1500, { operatorDelayTicks: 100 });
    expect(sim.metrics.tonnesDelivered).toBe(0);
    sim.enqueue({ type: "repairMachine", machineId: "X1" });
    const used = runUntilMissionDone(sim, 8000, { operatorDelayTicks: 100 });
    expect(used).toBeLessThan(8000);
    expect(sim.metrics.tonnesDelivered).toBe(240);
    expect(sim.metrics.incidents).toBe(0);
  });

  it("people leave the work area after a while", () => {
    const sim = new Simulation({ seed: 3 });
    sim.enqueue({ type: "spawnPerson", cell: { x: 20, y: 20 } });
    runHeadless(sim, 50);
    expect(sim.people.length).toBe(1);
    runHeadless(sim, 1200);
    expect(sim.people.length).toBe(0);
  });

  it("reassigns work when a truck breaks down", () => {
    const sim = new Simulation({ seed: 5 });
    startMission(sim, "Haul 150 t of gravel from pile A to the crusher with 4 trucks");
    runHeadless(sim, 300);
    sim.enqueue({ type: "breakMachine", machineId: "T1" });
    runUntilMissionDone(sim, 12000);
    expect(sim.machine("T1")!.stats.trips).toBe(0);
    expect(sim.metrics.tonnesDelivered).toBeCloseTo(150);
  });

  it("hands low-confidence decisions to the operator", () => {
    const sim = new Simulation({ seed: 1 });
    const m = sim.machines.find((x) => x.kind === "truck")!;
    const req: DecisionRequest = {
      id: "dec-x",
      tick: 0,
      machineId: m.id,
      kind: "hazard_response",
      question: "?",
      options: ["wait", "reroute", "request_operator"],
      context: { trackConfidence: 0.3 },
      subject: null,
      status: "pending",
    };
    sim.decisions.set(req.id, req);
    m.pendingDecision = req.id;
    const d = decideByRules(req);
    expect(d.confidence).toBeLessThan(sim.operatorThreshold);
    sim.enqueue({ type: "resolveDecision", result: { requestId: req.id, ...d, provider: "rules", latencyMs: 1 } });
    sim.step();
    expect(req.status).toBe("operator");
    expect(sim.operatorRequests()).toHaveLength(1);
    sim.enqueue({ type: "resolveDecision", result: { requestId: req.id, choice: "wait", confidence: 1, rationale: "", provider: "operator", latencyMs: 0 } });
    sim.step();
    expect(req.status).toBe("resolved");
    expect(m.pendingDecision).toBeNull();
  });
});

describe("stalled tasks", () => {
  it("says so when no capable machine is left, and recovers after a repair", () => {
    const sim = new Simulation({ seed: 3 });
    const { plan } = planOffline("Clear the rockfall on the north road", sim);
    sim.enqueue({ type: "applyPlan", missionId: "M1", prompt: "x", plan, source: "test" });
    for (const m of sim.machines) if (m.kind === "excavator") sim.enqueue({ type: "breakMachine", machineId: m.id });
    for (let i = 0; i < 20; i++) sim.step();
    const t = sim.tasks.find((x) => x.spec.kind === "clear")!;
    expect(t.note).toMatch(/stalled: no working excavator/);
    for (const m of sim.machines) if (m.kind === "excavator") sim.enqueue({ type: "repairMachine", machineId: m.id });
    for (let i = 0; i < 20; i++) sim.step();
    expect(t.note).not.toMatch(/stalled/);
  });

  it("names a broken machine that blocks the only route", () => {
    const sim = new Simulation({ seed: 1 });
    startMission(sim, "Haul 240 t of gravel from pile A to the crusher with 4 trucks");
    // Run until a truck is on the one-lane ramp (x = 9, y 11..18), then break it there.
    let victim: string | undefined;
    for (let i = 0; i < 3000 && !victim; i++) {
      sim.step();
      victim = sim.machines.find((m) => m.kind === "truck" && m.cell.x === 9 && m.cell.y >= 12 && m.cell.y <= 17)?.id;
    }
    expect(victim).toBeDefined();
    sim.enqueue({ type: "breakMachine", machineId: victim! });
    for (let i = 0; i < 20; i++) sim.step();
    const haul = sim.tasks.find((t) => t.spec.kind === "haul")!;
    expect(haul.note).toBe(`stalled: broken ${victim} blocks the only route. Repair or recover it.`);
    sim.enqueue({ type: "repairMachine", machineId: victim! });
    for (let i = 0; i < 20; i++) sim.step();
    expect(haul.note).not.toMatch(/stalled/);
  });
});

describe("operator hand-overs", () => {
  it("withdraws a question about a person once the person is gone", () => {
    const sim = new Simulation({ seed: 2 });
    startMission(sim, "Haul 60 t of gravel from pile A to the crusher.");
    sim.enqueue({ type: "spawnPerson", cell: { x: 9, y: 21 } });
    let req: DecisionRequest | undefined;
    for (let i = 0; i < 3000 && !req; i++) {
      sim.step();
      req = sim.pendingDecisionRequests().find((d) => d.kind === "hazard_response");
    }
    expect(req).toBeDefined();
    sim.enqueue({ type: "resolveDecision", result: { requestId: req!.id, choice: "request_operator", confidence: 1, rationale: "test", provider: "rules", latencyMs: 0 } });
    sim.step();
    expect(sim.operatorRequests().map((d) => d.id)).toContain(req!.id);
    const m = sim.machine(req!.machineId)!;
    // Nobody answers. The person leaves; the question should not hold the machine forever.
    sim.enqueue({ type: "removePeople" });
    for (let i = 0; i < 1200 && m.pendingDecision; i++) sim.step();
    expect(m.pendingDecision).toBeNull();
    expect(sim.operatorRequests()).toHaveLength(0);
    expect(sim.events.some((e) => e.text.includes(`withdraws ${req!.id}`))).toBe(true);
  });
});

describe("cancel and restart", () => {
  it("finishes a new mission after cancelling one mid-trip", () => {
    // Regression: a truck holding the finished path of its previous job counted as
    // "arrived" at the new pile and waited there for a loader forever.
    for (const seed of [4, 7, 12]) {
      const sim = new Simulation({ seed });
      startMission(sim, "Haul 240 t of gravel from pile A to the crusher with 4 trucks", "M1");
      for (let i = 0; i < 300 + seed * 97; i++) sim.step();
      sim.enqueue({ type: "cancelMission" });
      for (let i = 0; i < 50; i++) sim.step();
      startMission(sim, "Move 120 t of sand from pile B to the spoil dump", "M2");
      sim.step();
      for (let i = 0; i < 6000 && sim.mission?.doneTick == null; i++) sim.step();
      expect(sim.mission?.id).toBe("M2");
      expect(sim.tasks.find((t) => t.spec.kind === "haul")?.status).toBe("done");
    }
  });
});

describe("loader breakdown", () => {
  it("another machine takes over the pile when the loader dies mid-load", () => {
    // Regression: the stand-in loader drove to the dead loader's spot and queued behind it forever.
    for (const alsoL2 of [false, true]) {
      const sim = new Simulation({ seed: 1 });
      startMission(sim, "Haul 240 t of gravel from pile A to the crusher with 4 trucks");
      for (let i = 0; i < 3000 && sim.machine("L1")!.state !== "loading"; i++) sim.step();
      sim.enqueue({ type: "breakMachine", machineId: "L1" });
      if (alsoL2) sim.enqueue({ type: "breakMachine", machineId: "L2" });
      runUntilMissionDone(sim, 12000);
      expect(sim.metrics.tonnesDelivered).toBe(240);
    }
  }, 30_000);
});
