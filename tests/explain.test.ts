import { describe, expect, it } from "vitest";
import { explainOffline, machineFacts } from "../src/ai/explain";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

const PROMPT = "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.";

describe("Why? explanations", () => {
  it("cites only facts that exist and leads with the deciding one", () => {
    const sim = new Simulation({ seed: 4 });
    startMission(sim, PROMPT);
    let checked = 0;
    for (let i = 0; i < 30; i++) {
      runHeadless(sim, 40);
      for (const m of sim.machines) {
        const e = explainOffline(sim, m.id);
        expect(e.answer.length).toBeGreaterThan(10);
        expect(e.cites.length).toBeGreaterThan(0);
        for (const c of e.cites) expect(c).toBeLessThan(e.facts.length);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("names who holds the cell a queued machine is waiting for", () => {
    const sim = new Simulation({ seed: 4 });
    startMission(sim, PROMPT);
    let found = false;
    for (let i = 0; i < 3000 && !found; i++) {
      runHeadless(sim, 1);
      for (const m of sim.machines) {
        const next = m.path[m.pathIndex + 1];
        const owner = next ? sim.traffic.ownerOf(next.x, next.y) : undefined;
        if (m.state !== "queued" || !owner || owner === m.id) continue;
        const e = explainOffline(sim, m.id);
        expect(e.answer).toContain(`reserved by ${owner}`);
        expect(e.facts[e.cites[0]!]!.kind).toBe("wait");
        found = true;
        break;
      }
    }
    expect(found).toBe(true);
  });

  it("explains a lost link and a breakdown", () => {
    const sim = new Simulation({ seed: 4 });
    startMission(sim, PROMPT);
    runHeadless(sim, 300);
    sim.enqueue({ type: "setComms", machineId: "T1", seconds: 30 });
    sim.enqueue({ type: "breakMachine", machineId: "T2" });
    runHeadless(sim, 2);
    expect(explainOffline(sim, "T1").answer).toMatch(/radio link/);
    expect(explainOffline(sim, "T2").answer).toMatch(/broken down/);
  });

  it("includes the last decision a machine made", () => {
    const sim = new Simulation({ seed: 4 });
    startMission(sim, PROMPT);
    for (let i = 0; i < 4000 && sim.decisionLog.length === 0; i++) {
      if (i === 200) sim.enqueue({ type: "spawnPerson", cell: { x: 12, y: 20 } });
      runHeadless(sim, 1);
    }
    expect(sim.decisionLog.length).toBeGreaterThan(0);
    const id = sim.decisionLog[0]!.request.machineId;
    expect(machineFacts(sim, id).some((f) => f.kind === "decision")).toBe(true);
  });
});
