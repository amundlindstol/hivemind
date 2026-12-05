import { describe, expect, it } from "vitest";
import { CORNER_RADIUS, roundedLine, roundedPose } from "../src/render/smoothing";

// East along y=5, then a right-angle turn south at (5,5).
const path = [
  { x: 3, y: 5 },
  { x: 4, y: 5 },
  { x: 5, y: 5 },
  { x: 5, y: 6 },
  { x: 5, y: 7 },
];

/** A machine driven along the cell-centre line, as the simulation does. */
function* drive(step = 0.01) {
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i]!;
    const b = path[i + 1]!;
    for (let f = 0; f < 1; f += step) {
      const pos = { x: a.x + 0.5 + (b.x - a.x) * f, y: a.y + 0.5 + (b.y - a.y) * f };
      yield { index: i, pos };
    }
  }
}

describe("rounded corners (display only)", () => {
  it("leaves straight stretches alone", () => {
    expect(roundedPose(path, 0, { x: 3.8, y: 5.5 })).toBeNull();
    expect(roundedPose(path, 3, { x: 5.5, y: 7.2 })).toBeNull();
  });

  it("sweeps through the corner continuously, close to the path, turning smoothly", () => {
    let prev: { x: number; y: number; heading: number } | null = null;
    let rounded = 0;
    for (const { index, pos } of drive()) {
      const p: { x: number; y: number; heading: number } = roundedPose(path, index, pos) ?? { ...pos, heading: Math.atan2(pos.y - (prev?.y ?? pos.y), pos.x - (prev?.x ?? pos.x - 1)) };
      if (roundedPose(path, index, pos)) rounded++;
      // Never far from where the simulation has it.
      expect(Math.hypot(p.x - pos.x, p.y - pos.y)).toBeLessThan(0.2);
      if (prev) {
        // No jumps, and heading changes a little at a time.
        expect(Math.hypot(p.x - prev.x, p.y - prev.y)).toBeLessThan(0.03);
        expect(Math.abs(Math.atan2(Math.sin(p.heading - prev.heading), Math.cos(p.heading - prev.heading)))).toBeLessThan(0.2);
      }
      prev = p;
    }
    // About 2 × radius of the 4-cell drive is on the curve.
    expect(rounded).toBeGreaterThan(70);
    // Entering heads east, leaving heads south.
    expect(roundedPose(path, 1, { x: 5.5 - CORNER_RADIUS + 0.01, y: 5.5 })!.heading).toBeCloseTo(0, 1);
    expect(roundedPose(path, 2, { x: 5.5, y: 5.5 + CORNER_RADIUS - 0.01 })!.heading).toBeCloseTo(Math.PI / 2, 1);
  });

  it("draws machines off the line as they are (e.g. backing off sideways)", () => {
    expect(roundedPose(path, 2, { x: 5.2, y: 5.8 })).toBeNull();
  });

  it("rounds the corners of a drawn route and keeps its ends", () => {
    const pts = path.map((c) => ({ x: c.x + 0.5, y: c.y + 0.5 }));
    const line = roundedLine(pts);
    expect(line[0]).toEqual(pts[0]);
    expect(line[line.length - 1]).toEqual(pts[pts.length - 1]);
    expect(line.some((p) => p.x === 5.5 && p.y === 5.5)).toBe(false);
    expect(line.length).toBeGreaterThan(pts.length);
  });
});
