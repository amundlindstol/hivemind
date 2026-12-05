import { describe, expect, it } from "vitest";
import { fingerprint } from "../src/sim/fingerprint";
import { CELL_METERS, Terrain } from "../src/sim/grid";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

const HAUL = "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park";

describe("drawn on the map", () => {
  it("a no-go zone across the main road sends routes round it, and goes away again", () => {
    const sim = new Simulation({ seed: 1 });
    const before = sim.cost({ x: 12, y: 21 }, { x: 30, y: 21 });
    sim.enqueue({ type: "addZone", zone: { id: "z1", kind: "nogo", rect: { x0: 20, y0: 19, x1: 22, y1: 22 }, speed: 0 } });
    runHeadless(sim, 1);
    expect(sim.isNoGo(21, 20)).toBe(true);
    const around = sim.cost({ x: 12, y: 21 }, { x: 30, y: 21 });
    expect(around).toBeGreaterThan(before);
    sim.enqueue({ type: "removeZone", id: "z1" });
    runHeadless(sim, 1);
    expect(sim.isNoGo(21, 20)).toBe(false);
    expect(sim.cost({ x: 12, y: 21 }, { x: 30, y: 21 })).toBe(before);
  });

  it("a slow zone caps speed inside it", () => {
    const sim = new Simulation({ seed: 2 });
    sim.enqueue({ type: "addZone", zone: { id: "s1", kind: "slow", rect: { x0: 11, y0: 16, x1: 44, y1: 25 }, speed: 0.4 } });
    startMission(sim, HAUL);
    let fastest = 0;
    for (let i = 0; i < 3000; i++) {
      runHeadless(sim, 1);
      for (const m of sim.machines) {
        if (m.kind !== "truck" || m.manual) continue;
        // Well inside the zone (no braking from outside in progress).
        if (m.pos.x > 14 && m.pos.x < 41 && m.pos.y > 19.5 && m.pos.y < 22) fastest = Math.max(fastest, m.speed / (m.spec.speed / CELL_METERS));
      }
    }
    expect(fastest).toBeGreaterThan(0.1);
    expect(fastest).toBeLessThanOrEqual(0.42);
  });

  it("grades a road on open ground at once and digs one through rock", () => {
    const sim = new Simulation({ seed: 3 });
    const ground = Array.from({ length: 8 }, (_, i) => ({ x: 12 + i, y: 17 }));
    const rock = [{ x: 18, y: 10 }, { x: 19, y: 10 }, { x: 20, y: 10 }];
    sim.enqueue({ type: "buildRoad", cells: [...ground, ...rock] });
    runHeadless(sim, 1);
    for (const c of ground) {
      expect(sim.truth.get(c.x, c.y)).toBe(Terrain.Road);
      expect(sim.world.known.get(c.x, c.y)).toBe(Terrain.Road);
    }
    expect(sim.truth.get(19, 10)).toBe(Terrain.Rock);
    const task = sim.tasks.find((t) => t.spec.kind === "clear");
    expect(task).toBeDefined();
    for (let i = 0; i < 30 && task!.status !== "done"; i++) runHeadless(sim, 200);
    expect(task!.status).toBe("done");
    for (const c of rock) expect(sim.truth.get(c.x, c.y)).toBe(Terrain.Road);
  });

  it("a machine sent somewhere goes, stays out of the auction, and rejoins when released", () => {
    const sim = new Simulation({ seed: 4 });
    sim.enqueue({ type: "sendMachine", machineId: "T1", cell: { x: 30, y: 25 } });
    startMission(sim, HAUL);
    runHeadless(sim, 900);
    const t1 = sim.machine("T1")!;
    expect(t1.cell).toEqual({ x: 30, y: 25 });
    expect(t1.state).toBe("parked");
    expect(t1.job?.type).toBe("park");
    expect(sim.machines.filter((m) => m.kind === "truck" && m.job?.type === "haul").length).toBeGreaterThan(0);
    sim.enqueue({ type: "sendMachine", machineId: "T1", cell: null });
    runHeadless(sim, 100);
    expect(t1.stay).toBeNull();
    expect(t1.job?.type).toBe("haul");
  });

  it("a machine boxed in by a no-go zone crosses it by the shortest way out", () => {
    const sim = new Simulation({ seed: 2 });
    // A ring of no-go around T1's parking spot (6,27).
    const rects = [
      { x0: 5, y0: 26, x1: 7, y1: 26 },
      { x0: 5, y0: 28, x1: 7, y1: 28 },
      { x0: 5, y0: 27, x1: 5, y1: 27 },
      { x0: 7, y0: 27, x1: 7, y1: 27 },
    ];
    rects.forEach((rect, i) => sim.enqueue({ type: "addZone", zone: { id: `ring${i}`, kind: "nogo", rect, speed: 0 } }));
    sim.enqueue({ type: "sendMachine", machineId: "T1", cell: { x: 30, y: 25 } });
    runHeadless(sim, 1200);
    expect(sim.machine("T1")!.cell).toEqual({ x: 30, y: 25 });
    expect(sim.events.some((e) => e.text.includes("boxed in by a no-go zone"))).toBe(true);
  });

  it("all of it replays exactly", () => {
    const a = new Simulation({ seed: 6 });
    startMission(a, HAUL);
    a.enqueue({ type: "addZone", zone: { id: "z", kind: "slow", rect: { x0: 30, y0: 19, x1: 36, y1: 22 }, speed: 0.5 } });
    a.enqueue({ type: "buildRoad", cells: [{ x: 12, y: 17 }, { x: 13, y: 17 }] });
    runHeadless(a, 300);
    a.enqueue({ type: "sendMachine", machineId: "D1", cell: { x: 20, y: 15 } });
    runHeadless(a, 700);
    const b = new Simulation({ seed: 6 });
    for (const { tick, command } of a.history()) {
      runHeadless(b, tick - b.tick);
      b.enqueue(command);
    }
    runHeadless(b, a.tick - b.tick);
    expect(fingerprint(b)).toBe(fingerprint(a));
  });
});
