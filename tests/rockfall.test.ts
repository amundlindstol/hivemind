import { describe, expect, it } from "vitest";
import { runHeadless, runUntilMissionDone } from "../src/sim/headless";
import { DEBRIS_TONNES_PER_CELL, Simulation } from "../src/sim/simulation";
import { Terrain } from "../src/sim/grid";
import { startMission } from "./helpers";

describe("clearing a rockfall moves the rock", () => {
  it("the excavator loads it into a truck, which tips it at the spoil dump", () => {
    const sim = new Simulation({ seed: 7, site: "mine" });
    startMission(sim, "Clear the rockfall on the main road and haul 60 t of gravel from pile A to the crusher, then park.");
    const target = sim.clearTarget("rockfall-main")!;
    const total = target.def.cells.length * DEBRIS_TONNES_PER_CELL;
    let truckLoadedRock = false;
    let partlyOpen = false;
    for (let i = 0; i < 6000 && sim.mission?.doneTick == null; i++) {
      runHeadless(sim, 1);
      truckLoadedRock ||= sim.machines.some((m) => m.kind === "truck" && m.load?.debris && m.load.material === "rock");
      const open = target.def.cells.filter((c) => sim.truth.get(c.x, c.y) !== Terrain.Rock).length;
      partlyOpen ||= open > 0 && open < target.def.cells.length;
    }
    expect(sim.mission?.doneTick).not.toBeNull();
    expect(truckLoadedRock).toBe(true);
    expect(partlyOpen).toBe(true); // the road opens cell by cell, not all at once
    expect(sim.dump("spoil")!.received.rock).toBeCloseTo(total);
    expect(sim.dump("crusher")!.received.rock).toBe(0);
    expect(sim.spoilHeaps.size).toBe(0);
    expect(target.def.cells.every((c) => sim.truth.get(c.x, c.y) === Terrain.Road)).toBe(true);
  });

  it("with no truck able to come, the excavator piles it beside the road instead of waiting forever", () => {
    const sim = new Simulation({ seed: 3 });
    for (const id of ["T1", "T2", "T3", "T4"]) sim.enqueue({ type: "breakMachine", machineId: id });
    runHeadless(sim, 5);
    startMission(sim, "Clear the rockfall on the north road.");
    const used = runUntilMissionDone(sim, 6000);
    expect(used).toBeLessThan(6000);
    const target = sim.clearTarget("rockfall-north")!;
    expect(target.cleared).toBe(true);
    expect(sim.spoilHeaps.size).toBe(target.def.cells.length);
    for (const k of sim.spoilHeaps) {
      const x = k % 4096;
      const y = Math.floor(k / 4096);
      expect(sim.truth.get(x, y)).toBe(Terrain.Rock);
    }
    expect(sim.dump("spoil")!.received.rock).toBe(0);
  });
});
