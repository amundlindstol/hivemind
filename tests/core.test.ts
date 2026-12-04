import { describe, expect, it } from "vitest";
import { Grid, Terrain } from "../src/sim/grid";
import { findPath } from "../src/sim/pathfinding";
import { Rng } from "../src/sim/rng";
import { buildQuarrySite } from "../src/sim/site";
import { TrafficController } from "../src/sim/traffic";

describe("Rng", () => {
  it("is deterministic per seed", () => {
    const a = new Rng(5);
    const b = new Rng(5);
    const c = new Rng(6);
    const sa = Array.from({ length: 5 }, () => a.next());
    expect(Array.from({ length: 5 }, () => b.next())).toEqual(sa);
    expect(Array.from({ length: 5 }, () => c.next())).not.toEqual(sa);
  });
});

describe("findPath", () => {
  it("routes around walls and refuses diagonal corner cutting", () => {
    const g = new Grid(5, 5, Terrain.Road);
    g.rect(2, 0, 2, 3, Terrain.Rock);
    const p = findPath(g, { x: 0, y: 0 }, { x: 4, y: 0 })!;
    expect(p).not.toBeNull();
    expect(p.cells.some((c) => c.y === 4)).toBe(true);
    for (let i = 1; i < p.cells.length; i++) {
      const a = p.cells[i - 1]!;
      const b = p.cells[i]!;
      if (a.x !== b.x && a.y !== b.y) {
        expect(g.passable(b.x, a.y) && g.passable(a.x, b.y)).toBe(true);
      }
    }
  });

  it("returns null when the goal is unreachable", () => {
    const g = new Grid(5, 5, Terrain.Road);
    g.rect(2, 0, 2, 4, Terrain.Rock);
    expect(findPath(g, { x: 0, y: 0 }, { x: 4, y: 4 })).toBeNull();
  });

  it("prefers roads over rough ground", () => {
    const g = new Grid(9, 3, Terrain.Ground);
    g.rect(0, 2, 8, 2, Terrain.Road);
    const p = findPath(g, { x: 0, y: 0 }, { x: 8, y: 0 })!;
    expect(p.cells.filter((c) => g.get(c.x, c.y) === Terrain.Road).length).toBeGreaterThan(4);
  });
});

describe("site", () => {
  const site = buildQuarrySite();
  it("has passable work spots", () => {
    for (const p of site.piles) {
      expect(site.grid.passable(p.loaderSpot.x, p.loaderSpot.y)).toBe(true);
      expect(site.grid.passable(p.truckSpot.x, p.truckSpot.y)).toBe(true);
    }
    for (const d of site.dumps) expect(site.grid.passable(d.dumpSpot.x, d.dumpSpot.y)).toBe(true);
    for (const c of site.parking) expect(site.grid.passable(c.x, c.y)).toBe(true);
  });

  it("only connects the pit to the crusher via the ramp while the rockfall stands", () => {
    const a = site.piles[0]!.truckSpot;
    const b = site.dumps[0]!.dumpSpot;
    expect(findPath(site.grid, a, b)).not.toBeNull();
    const rampBlocked = findPath(site.grid, a, b, { isBlocked: (x, y) => x === 9 && y >= 11 && y <= 18 });
    expect(rampBlocked).toBeNull();
  });
});

describe("TrafficController", () => {
  it("gives a one-lane corridor to one direction at a time", () => {
    const site = buildQuarrySite();
    const t = new TrafficController(site.corridors);
    const down = [{ x: 9, y: 10 }, { x: 9, y: 11 }, { x: 9, y: 12 }];
    const up = [{ x: 9, y: 19 }, { x: 9, y: 18 }, { x: 9, y: 17 }];
    expect(t.corridorAllows("A", down[0]!, down[1]!, down, 0, 0)).toBe(true);
    t.tryReserve("A", down[1]!);
    expect(t.corridorAllows("B", up[0]!, up[1]!, up, 0, 1)).toBe(false);
    // Same direction may follow.
    expect(t.corridorAllows("C", down[0]!, down[1]!, down, 0, 2)).toBe(true);
    t.release("A", down[1]!);
    t.updateCorridorOccupancy("A");
    t.clearMachine("C");
    expect(t.corridorAllows("B", up[0]!, up[1]!, up, 0, 3)).toBe(true);
  });

  it("never double-books a cell", () => {
    const t = new TrafficController([]);
    expect(t.tryReserve("A", { x: 1, y: 1 })).toBe(true);
    expect(t.tryReserve("B", { x: 1, y: 1 })).toBe(false);
    t.release("A", { x: 1, y: 1 });
    expect(t.tryReserve("B", { x: 1, y: 1 })).toBe(true);
  });
});
