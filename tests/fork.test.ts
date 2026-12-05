import { describe, expect, it } from "vitest";
import { planOffline } from "../src/ai/offlinePlanner";
import { forecast, planVariants, playForward, rebuild } from "../src/sim/fork";
import { Simulation } from "../src/sim/simulation";
import { DT } from "../src/sim/types";
import { startMission, stateHash } from "./helpers";

describe("fork", () => {
  it("rebuilds any earlier moment exactly from the command log", () => {
    const sim = new Simulation({ seed: 5 });
    startMission(sim, "Haul 120 t of gravel from pile A to the crusher with 3 trucks");
    playForward(sim, 300);
    sim.enqueue({ type: "spawnPerson", cell: { x: 12, y: 20 } });
    sim.enqueue({ type: "placeDebris", cell: { x: 30, y: 8 } });
    playForward(sim, 400);
    const midTick = sim.tick;
    const midHash = stateHash(sim);
    sim.enqueue({ type: "breakMachine", machineId: "T2" });
    playForward(sim, 500);

    const back = rebuild(sim.seed, sim.history(), midTick);
    expect(back.tick).toBe(midTick);
    expect(stateHash(back)).toBe(midHash);
    // And forward again to the end, with the same commands.
    const all = sim.history();
    const again = rebuild(sim.seed, all, sim.tick);
    expect(stateHash(again)).toBe(stateHash(sim));
  });

  it("forecasts the finish time exactly when the rule engine decides and nobody intervenes", () => {
    const sim = new Simulation({ seed: 3 });
    playForward(sim, 120);
    const prompt = "Haul 150 t of gravel from pile A to the crusher with 3 trucks, then park.";
    const { plan } = planOffline(prompt, sim);
    const f = forecast(sim.seed, sim.history(), sim.tick, { label: "As planned", plan }, 12000);
    expect(f.finishSeconds).not.toBeNull();
    expect(f.tonnes).toBe(150);

    const start = sim.tick;
    sim.enqueue({ type: "applyPlan", missionId: "M1", prompt, plan, source: "offline" });
    while (sim.mission?.doneTick == null) playForward(sim, 10);
    expect((sim.mission!.doneTick! - start) * DT).toBeCloseTo(f.finishSeconds!, 6);
  });

  it("offers truck-count variants and finds that more trucks help up to a point", () => {
    const sim = new Simulation({ seed: 3 });
    const { plan } = planOffline("Haul 150 t of gravel from pile A to the crusher with 2 trucks", sim);
    const variants = planVariants(plan, 4);
    expect(variants[0]!.label).toBe("As planned");
    expect(variants.map((v) => v.label)).toContain("4 trucks");
    const results = variants.map((v) => forecast(sim.seed, sim.history(), sim.tick, v, 12000));
    const two = results[0]!;
    const four = results.find((r) => r.label === "4 trucks")!;
    expect(four.finishSeconds!).toBeLessThan(two.finishSeconds!);
  });
});
