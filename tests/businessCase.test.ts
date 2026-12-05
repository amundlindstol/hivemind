import { describe, expect, it } from "vitest";
import { DEFAULT_ASSUMPTIONS, businessCase } from "../src/sim/businessCase";
import { runUntilMissionDone } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

describe("business case", () => {
  const sim = new Simulation({ seed: 7 });
  startMission(sim, "Haul 150 t of gravel from pile A to the crusher, then park.");
  runUntilMissionDone(sim, 20 * 60 * 10);

  it("needs a delivered run", () => {
    expect(businessCase(new Simulation({ seed: 1 }))).toBeNull();
  });

  it("adds up, and labour is where the manned shift costs more", () => {
    const bc = businessCase(sim)!;
    expect(bc.tonnes).toBeCloseTo(150);
    for (const c of [bc.autonomous, bc.manned]) {
      expect(c.total).toBeCloseTo(c.labour + c.fuel + c.autonomy);
      expect(c.perTonne).toBeCloseTo(c.total / bc.tonnes);
      expect(c.co2kg).toBeCloseTo(c.litres * DEFAULT_ASSUMPTIONS.co2PerLitre);
    }
    expect(bc.manned.litres).toBe(bc.autonomous.litres);
    expect(bc.manned.hours).toBeCloseTo(bc.autonomous.hours / (1 - DEFAULT_ASSUMPTIONS.mannedLostShare));
    expect(bc.manned.labour).toBeGreaterThan(bc.autonomous.labour);
    expect(bc.autonomous.litres).toBeGreaterThan(0);
  });

  it("follows the assumptions", () => {
    const cheapDrivers = businessCase(sim, { ...DEFAULT_ASSUMPTIONS, driverPerHour: 1, autonomyPerMachineHour: 200 })!;
    expect(cheapDrivers.manned.perTonne).toBeLessThan(cheapDrivers.autonomous.perTonne);
    expect(cheapDrivers.yearly.savingPerYear).toBeLessThan(0);
  });
});
