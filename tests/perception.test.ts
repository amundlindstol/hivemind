import { describe, expect, it } from "vitest";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

describe("machine's-eye scan records", () => {
  it("labels each detection against ground truth and lists people missed or hidden", () => {
    const sim = new Simulation({ seed: 4 });
    startMission(sim, "Haul 180 t of gravel from pile A to the crusher with 4 trucks");
    runHeadless(sim, 400);
    sim.enqueue({ type: "spawnPerson", cell: { x: 12, y: 20 } });
    sim.enqueue({ type: "spawnPerson", cell: { x: 30, y: 21 } });
    const ids = new Set<string>();
    let correct = 0;
    let unsure = 0;
    let seenPerson = 0;
    const checked = new Map<string, number>();
    for (let i = 0; i < 1500; i++) {
      runHeadless(sim, 1);
      for (const p of sim.people) ids.add(p.id);
      for (const m of sim.machines) {
        const rec = sim.world.lastScans.get(m.id);
        if (!rec || checked.get(m.id) === rec.tick) continue;
        checked.set(m.id, rec.tick);
        expect(rec.visible.length).toBeGreaterThan(0);
        for (const { det, truth } of rec.detections) {
          expect(det.machineId).toBe(m.id);
          if (truth === "ghost" || truth === "debris") continue;
          // A person detection points at a real person, near where they are.
          expect(ids.has(truth)).toBe(true);
          seenPerson++;
          if (det.cls === "person") correct++;
          else unsure++;
        }
        for (const id of [...rec.missed, ...rec.occluded]) expect(ids.has(id)).toBe(true);
      }
    }
    expect(seenPerson).toBeGreaterThan(0);
    expect(correct).toBeGreaterThan(unsure);
  });

  it("does not change the simulation (records are for the view only)", () => {
    const a = new Simulation({ seed: 9 });
    const b = new Simulation({ seed: 9 });
    startMission(a, "Haul 120 t of gravel from pile A to the crusher");
    startMission(b, "Haul 120 t of gravel from pile A to the crusher");
    runHeadless(a, 300);
    runHeadless(b, 300);
    b.world.lastScans.clear();
    runHeadless(a, 300);
    runHeadless(b, 300);
    expect(a.world.tracks.map((t) => t.id)).toEqual(b.world.tracks.map((t) => t.id));
    expect(a.metrics).toEqual(b.metrics);
  });
});
