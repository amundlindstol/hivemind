import { describe, expect, it } from "vitest";
import type { TimedCommand } from "../src/sim/types";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission, stateHash } from "./helpers";

const PROMPT = "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.";

describe("manned water truck", () => {
  it("joins on the main road, loops it, and leaves again", () => {
    const sim = new Simulation({ seed: 3 });
    sim.enqueue({ type: "setManned", on: true });
    runHeadless(sim, 1);
    const w = sim.machine("W1")!;
    expect(w).toBeDefined();
    expect(w.manual?.by).toBe("driver");
    const start = { ...w.pos };
    runHeadless(sim, 200);
    expect(Math.hypot(w.pos.x - start.x, w.pos.y - start.y)).toBeGreaterThan(3);
    sim.enqueue({ type: "setManned", on: false });
    runHeadless(sim, 1);
    expect(sim.machine("W1")).toBeUndefined();
    expect(sim.traffic.heldBy("W1")).toEqual([]);
  });

  it("a mission with the water truck on the road finishes with no incidents", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    sim.enqueue({ type: "setManned", on: true });
    let done = false;
    for (let t = 0; t < 20000 && !done; t += 50) {
      runHeadless(sim, 50);
      done = sim.mission?.doneTick != null;
    }
    expect(done).toBe(true);
    expect(sim.metrics.incidents).toBe(0);
  });
});

describe("remote operator takeover", () => {
  it("takes the machine out of the fleet's hands and gives it back", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    runHeadless(sim, 300);
    const t = sim.machines.find((m) => m.kind === "truck" && m.job)!;
    sim.enqueue({ type: "takeControl", machineId: t.id, on: true });
    runHeadless(sim, 1);
    expect(t.state).toBe("manual");
    expect(t.job).toBeNull();
    sim.enqueue({ type: "drive", machineId: t.id, throttle: 1, steer: 0 });
    runHeadless(sim, 20);
    expect(t.job).toBeNull(); // no work while driven
    sim.enqueue({ type: "drive", machineId: t.id, throttle: 0, steer: 0 });
    runHeadless(sim, 20);
    sim.enqueue({ type: "takeControl", machineId: t.id, on: false });
    runHeadless(sim, 1);
    expect(t.manual).toBeNull();
    expect(sim.traffic.ownerOf(t.cell.x, t.cell.y)).toBe(t.id);
    let rejoined = false;
    for (let i = 0; i < 100 && !rejoined; i++) {
      runHeadless(sim, 10);
      rejoined = t.job != null;
    }
    expect(rejoined).toBe(true);
  });

  it("drive commands replay to the same state", () => {
    const cmds: TimedCommand[] = [
      { tick: 200, command: { type: "setManned", on: true } },
      { tick: 250, command: { type: "takeControl", machineId: "T2", on: true } },
      { tick: 251, command: { type: "drive", machineId: "T2", throttle: 1, steer: 0 } },
      { tick: 280, command: { type: "drive", machineId: "T2", throttle: 1, steer: -1 } },
      { tick: 300, command: { type: "drive", machineId: "T2", throttle: 0, steer: 0 } },
      { tick: 340, command: { type: "takeControl", machineId: "T2", on: false } },
    ];
    const run = () => {
      const sim = new Simulation({ seed: 11 });
      startMission(sim, PROMPT);
      for (let tick = 0; tick < 800; tick++) {
        for (const c of cmds) if (c.tick === tick) sim.enqueue(c.command);
        runHeadless(sim, 1);
      }
      return stateHash(sim);
    };
    expect(run()).toBe(run());
  });
});
