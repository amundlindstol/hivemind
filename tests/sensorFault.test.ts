import { describe, expect, it } from "vitest";
import { fingerprint } from "../src/sim/fingerprint";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

const PROMPT = "Haul 120 t of gravel from pile A to the crusher, then park";

describe("sensor faults", () => {
  it("a failed lidar halves reach and slows the machine", () => {
    const sim = new Simulation({ seed: 3 });
    const t = sim.machines.find((m) => m.kind === "truck")!;
    sim.enqueue({ type: "sensorFault", machineId: t.id, sensor: "lidar" });
    runHeadless(sim, 1);
    expect(t.sensorFault).toBe("lidar");
    expect(sim.sensorFactor(t)).toBe(0.5);
    expect(sim.sightSpeedFactor(t)).toBeLessThan(0.4);
    expect(sim.blackbox.at(-1)?.kind).toBe("sensor_fault");
  });

  it("without its camera a machine can't classify people and stays under 60%", () => {
    const sim = new Simulation({ seed: 3 });
    const t = sim.machines.find((m) => m.kind === "truck")!;
    sim.enqueue({ type: "sensorFault", machineId: t.id, sensor: "camera" });
    runHeadless(sim, 1);
    expect(sim.sightSpeedFactor(t)).toBeLessThanOrEqual(0.6);
  });

  it("goes to the workshop with the drone ahead, is fixed, and the mission finishes", () => {
    const sim = new Simulation({ seed: 5 });
    startMission(sim, PROMPT);
    runHeadless(sim, 200);
    const t = sim.machines.find((m) => m.kind === "truck" && m.job?.type === "haul")!;
    expect(t).toBeDefined();
    sim.enqueue({ type: "sensorFault", machineId: t.id, sensor: "lidar" });
    let serviced = false;
    let escorted = false;
    for (let i = 0; i < 6000 && !(sim.mission?.doneTick != null); i++) {
      runHeadless(sim, 1);
      if (t.job?.type === "service") serviced = true;
      if (sim.escorted(t)) escorted = true;
    }
    expect(serviced).toBe(true);
    expect(escorted).toBe(true);
    expect(t.sensorFault).toBeNull();
    expect(sim.escortOf).toBeNull();
    expect(sim.mission?.doneTick).not.toBeNull();
    expect(sim.metrics.incidents).toBe(0);
  });

  it("replays exactly", () => {
    const a = new Simulation({ seed: 8 });
    startMission(a, PROMPT);
    runHeadless(a, 100);
    a.enqueue({ type: "sensorFault", machineId: "T2", sensor: "camera" });
    runHeadless(a, 900);
    const b = new Simulation({ seed: 8 });
    for (const { tick, command } of a.history()) {
      runHeadless(b, tick - b.tick);
      b.enqueue(command);
    }
    runHeadless(b, a.tick - b.tick);
    expect(fingerprint(b)).toBe(fingerprint(a));
  });
});
