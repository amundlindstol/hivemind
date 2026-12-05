import { describe, expect, it } from "vitest";
import { runHeadless } from "../src/sim/headless";
import { HYD_FAIL, HYD_WATCH, Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

const PROMPT = "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.";

function finish(sim: Simulation, each?: () => void): boolean {
  for (let t = 0; t < 20000; t += 10) {
    runHeadless(sim, 10);
    each?.();
    if (sim.mission?.doneTick != null) return true;
  }
  return false;
}

describe("fuel", () => {
  it("a truck low on fuel takes no new trip, refuels, and nobody runs dry", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    let minFuel = 1;
    let t3Refuelled = false;
    const done = finish(sim, () => {
      for (const m of sim.machines) if (!m.spec.flies && m.kind !== "water") minFuel = Math.min(minFuel, m.fuel);
      const t3 = sim.machine("T3")!;
      if (t3.job?.type === "refuel") t3Refuelled = true;
      // Never on a new trip below the reserve.
      if (t3.job?.type === "haul" && t3.job.phase === "to_pile" && !t3.load) expect(t3.fuel).toBeGreaterThan(0.2);
    });
    expect(done).toBe(true);
    expect(t3Refuelled).toBe(true);
    expect(minFuel).toBeGreaterThan(0.1);
    expect(sim.metrics.incidents).toBe(0);
    expect(sim.events.some((e) => e.text.startsWith("T3 refuelled"))).toBe(true);
  });
});

describe("hydraulic faults", () => {
  it("the oil temperature gives the fault away; the machine is serviced before it fails", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    runHeadless(sim, 1500);
    sim.enqueue({ type: "injectFault", machineId: "L1" });
    let maxTemp = 0;
    let serviced = false;
    const done = finish(sim, () => {
      const l1 = sim.machine("L1")!;
      maxTemp = Math.max(maxTemp, l1.hydTemp);
      if (l1.state === "servicing") serviced = true;
    });
    expect(done).toBe(true);
    expect(serviced).toBe(true);
    expect(maxTemp).toBeGreaterThanOrEqual(HYD_WATCH);
    expect(maxTemp).toBeLessThan(HYD_FAIL);
    const l1 = sim.machine("L1")!;
    expect(l1.broken).toBe(false);
    expect(l1.fault).toBe(false);
    expect(sim.events.some((e) => e.text.includes("failure predicted"))).toBe(true);
  });

  it("a fault nobody acts on ends in a breakdown (a remote-driven machine is the operator's to watch)", () => {
    const sim = new Simulation({ seed: 6 });
    sim.enqueue({ type: "takeControl", machineId: "L2", on: true });
    sim.enqueue({ type: "injectFault", machineId: "L2" });
    runHeadless(sim, 1);
    sim.enqueue({ type: "drive", machineId: "L2", throttle: 1, steer: 1 });
    const l2 = sim.machine("L2")!;
    for (let i = 0; i < 6000 && !l2.broken; i++) runHeadless(sim, 1);
    expect(l2.broken).toBe(true);
    expect(l2.manual).toBeNull();
    expect(sim.events.some((e) => e.text.includes("hydraulic failure"))).toBe(true);
  });
});
