import { describe, expect, it } from "vitest";
import { cellKey } from "../src/sim/grid";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

const PROMPT = "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.";

function runUntil(sim: Simulation, pred: () => boolean, max = 6000): boolean {
  for (let i = 0; i < max; i++) {
    if (pred()) return true;
    runHeadless(sim, 1);
  }
  return pred();
}

describe("blasting", () => {
  it("clears the zone, fires only when it is empty, then gives the all-clear", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    runHeadless(sim, 600);
    const tonnesA = sim.pile("A")!.tonnes;
    sim.enqueue({ type: "scheduleBlast", cell: { x: 5, y: 7 }, radius: 3, seconds: 30 });
    runHeadless(sim, 1);
    expect(sim.blast?.phase).toBe("clearing");
    // Nobody is sent into the zone while it is active.
    let entered = false;
    const before = new Map(sim.machines.map((m) => [m.id, sim.blastCells.has(cellKey(m.cell.x, m.cell.y))]));
    const fired = runUntil(sim, () => {
      for (const m of sim.machines) {
        if (m.spec.flies) continue;
        const inside = sim.blastCells.has(cellKey(m.cell.x, m.cell.y));
        if (inside && !before.get(m.id)) entered = true;
        if (!inside) before.set(m.id, false);
      }
      return sim.blast?.phase === "fired";
    });
    expect(fired).toBe(true);
    expect(entered).toBe(false);
    expect(sim.tick).toBeGreaterThanOrEqual(sim.blast!.fireTick);
    // At the shot: nothing in the zone.
    for (const m of sim.machines) if (!m.spec.flies) expect(sim.blastCells.has(cellKey(m.cell.x, m.cell.y))).toBe(false);
    expect(sim.pile("A")!.tonnes).toBeGreaterThan(tonnesA);
    expect(sim.tasks.find((t) => t.spec.kind === "haul")!.note).toMatch(/^waiting: blast/);
    expect(runUntil(sim, () => sim.blast === null, 400)).toBe(true);
    expect(sim.blastCells.size).toBe(0);
    let done = false;
    for (let t = 0; t < 20000 && !done; t += 50) {
      runHeadless(sim, 50);
      done = sim.mission?.doneTick != null;
    }
    expect(done).toBe(true);
    expect(sim.metrics.incidents).toBe(0);
  });

  it("holds the shot while a person is inside, and postpones it if the zone can't be cleared", () => {
    const sim = new Simulation({ seed: 2 });
    sim.enqueue({ type: "scheduleBlast", cell: { x: 24, y: 8 }, radius: 2, seconds: 5 });
    runHeadless(sim, 1);
    // Walks in after the zone was cleared.
    sim.enqueue({ type: "spawnPerson", cell: { x: 24, y: 8 } });
    runHeadless(sim, 80);
    expect(sim.blast?.phase).toBe("clearing");
    expect(sim.blast?.heldBy).toMatch(/person/);
    runUntil(sim, () => sim.blast === null || sim.blast.phase === "fired", 2500);
    if (sim.blast?.phase === "fired") {
      // The person wandered out on their own: then it fires with nobody inside.
      const b = sim.blast;
      for (const p of sim.people) expect(Math.hypot(p.pos.x - b.center.x - 0.5, p.pos.y - b.center.y - 0.5)).toBeGreaterThan(b.radius);
    } else {
      expect(sim.events.some((e) => e.text.includes("postponed"))).toBe(true);
    }
  });

  it("can be called off", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    runHeadless(sim, 300);
    sim.enqueue({ type: "scheduleBlast", cell: { x: 9, y: 14 }, radius: 3, seconds: 30 });
    runHeadless(sim, 50);
    expect(sim.blastCells.size).toBeGreaterThan(0);
    sim.enqueue({ type: "cancelBlast" });
    runHeadless(sim, 1);
    expect(sim.blast).toBeNull();
    expect(sim.blastCells.size).toBe(0);
    expect(sim.machines.some((m) => m.hold?.why.startsWith("Blast"))).toBe(false);
  });
});
