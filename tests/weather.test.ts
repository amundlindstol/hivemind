import { describe, expect, it } from "vitest";
import { fingerprint } from "../src/sim/fingerprint";
import { runHeadless } from "../src/sim/headless";
import { SAFETY, Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

const PROMPT = "Haul 120 t of gravel from pile A to the crusher, then park";

function finish(sim: Simulation, limit = 20000): number {
  for (let t = 0; t < limit; t += 50) {
    runHeadless(sim, 50);
    if (sim.mission?.doneTick != null) return sim.mission.doneTick;
  }
  return Infinity;
}

describe("rain and night", () => {
  it("rain shortens reach, lengthens the stop zone and costs grip", () => {
    const sim = new Simulation({ seed: 3 });
    const truck = sim.machines.find((m) => m.kind === "truck")!;
    expect(sim.stopDistance()).toBe(SAFETY.stopDistance);
    sim.enqueue({ type: "setWeather", rain: 0.8 });
    runHeadless(sim, 1);
    expect(sim.rain).toBe(0.8);
    expect(sim.sensorFactor(truck)).toBeLessThan(0.95);
    expect(sim.stopDistance()).toBeGreaterThan(SAFETY.stopDistance * 1.2);
    expect(sim.tractionFactor()).toBeLessThan(0.9);
    expect(sim.sightSpeedFactor(truck)).toBeLessThan(1);
    expect(sim.events.some((e) => /Rain 80%/.test(e.text))).toBe(true);
  });

  it("night costs the cameras reach but leaves grip alone", () => {
    const sim = new Simulation({ seed: 3 });
    const truck = sim.machines.find((m) => m.kind === "truck")!;
    sim.enqueue({ type: "setWeather", night: true });
    runHeadless(sim, 1);
    expect(sim.night).toBe(true);
    expect(sim.sensorFactor(truck)).toBeCloseTo(0.8);
    expect(sim.tractionFactor()).toBe(1);
    expect(sim.sightSpeedFactor(truck)).toBeLessThan(1);
  });

  it("everything at once keeps a floor on reach and speed", () => {
    const sim = new Simulation({ seed: 3 });
    const truck = sim.machines.find((m) => m.kind === "truck")!;
    sim.enqueue({ type: "setDust", level: 1 });
    sim.enqueue({ type: "setWeather", rain: 1, night: true });
    runHeadless(sim, 1);
    expect(sim.sensorFactor(truck)).toBe(0.2);
    expect(sim.sightSpeedFactor(truck)).toBe(0.25);
  });

  it("a wet night makes the mission slower but it still finishes", () => {
    const dry = new Simulation({ seed: 5 });
    const wet = new Simulation({ seed: 5 });
    startMission(dry, PROMPT);
    startMission(wet, PROMPT);
    wet.enqueue({ type: "setWeather", rain: 0.8, night: true });
    const a = finish(dry);
    const b = finish(wet);
    expect(a).toBeLessThan(Infinity);
    expect(b).toBeLessThan(Infinity);
    expect(b).toBeGreaterThan(a);
    expect(wet.metrics.incidents).toBe(0);
  });

  it("is part of the replayable state and the fingerprint", () => {
    const a = new Simulation({ seed: 8 });
    startMission(a, PROMPT);
    a.enqueue({ type: "setWeather", rain: 0.4, night: true });
    runHeadless(a, 600);
    const b = new Simulation({ seed: 8 });
    for (const { tick, command } of a.history()) {
      runHeadless(b, tick - b.tick);
      b.enqueue(command);
    }
    runHeadless(b, a.tick - b.tick);
    expect(b.rain).toBe(0.4);
    expect(b.night).toBe(true);
    expect(fingerprint(b)).toBe(fingerprint(a));
    const c = new Simulation({ seed: 8 });
    startMission(c, PROMPT);
    runHeadless(c, 600);
    expect(fingerprint(c)).not.toBe(fingerprint(a));
  });
});
