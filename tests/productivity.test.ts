import { describe, expect, it } from "vitest";
import { runUntilMissionDone } from "../src/sim/headless";
import { productivity } from "../src/sim/productivity";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

function run(trucks: number) {
  const sim = new Simulation({ seed: 1 });
  startMission(sim, `Haul 120 t of gravel from pile A to the crusher with ${trucks} trucks`);
  runUntilMissionDone(sim, 20_000);
  return productivity(sim)!;
}

describe("productivity", () => {
  it("has nothing to say before a mission runs", () => {
    expect(productivity(new Simulation({ seed: 1 }))).toBeNull();
  });

  it("calls one truck truck-bound, and more trucks raise throughput", () => {
    const one = run(1);
    const four = run(4);
    expect(one.bottleneck).toBe("trucks");
    expect(four.bottleneck).not.toBe("trucks");
    expect(four.tonnesPerHour).toBeGreaterThan(one.tonnesPerHour * 1.5);
  }, 20_000);

  it("accounts for every tick of mission time", () => {
    const r = run(2);
    for (const { machine, shares } of r.machines) {
      const sum = shares.reduce((a, b) => a + b, 0);
      expect(sum, machine.id).toBeCloseTo(1, 2);
    }
  }, 20_000);
});
