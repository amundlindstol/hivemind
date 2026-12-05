import { describe, expect, it } from "vitest";
import { businessCase } from "../src/sim/businessCase";
import { fingerprint } from "../src/sim/fingerprint";
import { runHeadless } from "../src/sim/headless";
import { EV, Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

const LONG = "Haul 900 t of gravel from pile A to the crusher with 4 trucks, then park";

describe("electric haulers", () => {
  it("switches the trucks, and only the trucks", () => {
    const sim = new Simulation({ seed: 1 });
    sim.enqueue({ type: "setElectric", on: true });
    runHeadless(sim, 1);
    expect(sim.machines.filter((m) => m.electric).map((m) => m.kind)).toEqual(["truck", "truck", "truck", "truck"]);
    sim.enqueue({ type: "setElectric", on: false });
    runHeadless(sim, 1);
    expect(sim.machines.some((m) => m.electric)).toBe(false);
  });

  it("knows when the grid peaks", () => {
    const sim = new Simulation({ seed: 1 });
    expect(sim.gridPeak(0)).toBe(false);
    expect(sim.ticksToPeak(0)).toBe(EV.peakStart);
    expect(sim.gridPeak(EV.peakStart)).toBe(true);
    expect(sim.ticksLeftInPeak(EV.peakStart)).toBe(EV.peakTicks);
    expect(sim.gridPeak(EV.peakStart + EV.peakTicks)).toBe(false);
    expect(sim.ticksToPeak(EV.peakStart + EV.peakTicks)).toBe(EV.period - EV.peakTicks);
    expect(sim.gridPeak(EV.period + EV.peakStart + 5)).toBe(true);
  });

  it("charges ahead of the peak, mostly off-peak, and gets the work done", () => {
    const sim = new Simulation({ seed: 7 });
    sim.enqueue({ type: "setElectric", on: true });
    startMission(sim, LONG);
    for (let i = 0; i < 40 && sim.mission?.doneTick == null; i++) runHeadless(sim, 500);
    expect(sim.mission?.doneTick).not.toBeNull();
    expect(sim.metrics.incidents).toBe(0);
    expect(sim.metrics.chargedKwh).toBeGreaterThan(500);
    expect(sim.metrics.chargedPeakKwh / sim.metrics.chargedKwh).toBeLessThan(0.3);
    expect(sim.events.some((e) => /ahead of the grid peak/.test(e.text))).toBe(true);
    // The business case prices kWh for the trucks and burns no diesel in them.
    const bc = businessCase(sim)!;
    expect(bc.autonomous.kwh).toBeGreaterThan(0);
    expect(bc.notes.some((n) => /kWh/.test(n))).toBe(true);
  });

  it("is a recorded command: a replay matches", () => {
    const a = new Simulation({ seed: 9 });
    a.enqueue({ type: "setElectric", on: true });
    startMission(a, LONG);
    runHeadless(a, 4000);
    const b = new Simulation({ seed: 9 });
    for (const { tick, command } of a.history()) {
      runHeadless(b, tick - b.tick);
      b.enqueue(command);
    }
    runHeadless(b, a.tick - b.tick);
    expect(fingerprint(b)).toBe(fingerprint(a));
  });
});
