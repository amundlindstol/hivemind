/**
 * Rounded corners for display. The simulation drives machines cell centre to
 * cell centre, turning at each centre; that is what safety, reservations and
 * replays are built on, and it stays exact. On screen, each corner of the path is
 * replaced by a quadratic curve that starts a little before the corner and ends a
 * little after it, so machines sweep through turns instead of pivoting. The
 * curve never strays more than about a quarter cell from the cell-centre line.
 */
import type { Cell, Vec2 } from "../sim/grid";

/** How far before and after a corner the curve starts and ends (cell units). */
export const CORNER_RADIUS = 0.45;

const centre = (c: Cell): Vec2 => ({ x: c.x + 0.5, y: c.y + 0.5 });

interface Corner {
  c: Vec2;
  din: Vec2;
  dout: Vec2;
  r: number;
}

/** The corner at `mid` between `a` and `b`, or null if the path runs straight (or doubles back) there. */
function corner(a: Vec2, mid: Vec2, b: Vec2, radius: number): Corner | null {
  const ix = mid.x - a.x;
  const iy = mid.y - a.y;
  const ox = b.x - mid.x;
  const oy = b.y - mid.y;
  const li = Math.hypot(ix, iy);
  const lo = Math.hypot(ox, oy);
  if (li < 1e-6 || lo < 1e-6) return null;
  const din = { x: ix / li, y: iy / li };
  const dout = { x: ox / lo, y: oy / lo };
  const dot = din.x * dout.x + din.y * dout.y;
  if (dot > 0.999 || dot < -0.99) return null;
  return { c: mid, din, dout, r: Math.min(radius, li / 2, lo / 2) };
}

/** Point and tangent on the corner's curve, t in [0, 1]. */
function curve(k: Corner, t: number): { x: number; y: number; heading: number } {
  const p0 = { x: k.c.x - k.din.x * k.r, y: k.c.y - k.din.y * k.r };
  const p2 = { x: k.c.x + k.dout.x * k.r, y: k.c.y + k.dout.y * k.r };
  const u = 1 - t;
  const x = u * u * p0.x + 2 * u * t * k.c.x + t * t * p2.x;
  const y = u * u * p0.y + 2 * u * t * k.c.y + t * t * p2.y;
  const tx = 2 * u * (k.c.x - p0.x) + 2 * t * (p2.x - k.c.x);
  const ty = 2 * u * (k.c.y - p0.y) + 2 * t * (p2.y - k.c.y);
  return { x, y, heading: Math.atan2(ty, tx) };
}

/**
 * Where to draw a machine at simulated position `pos` on `path`, where `path[index]`
 * is the cell it last reached. Returns null away from corners (draw it where it is).
 */
export function roundedPose(path: readonly Cell[], index: number, pos: Vec2, radius = CORNER_RADIUS): { x: number; y: number; heading: number } | null {
  // The corner it is leaving (its current cell) and the one it is heading into.
  for (const i of [index, index + 1]) {
    const a = path[i - 1];
    const mid = path[i];
    const b = path[i + 1];
    if (!a || !mid || !b) continue;
    const k = corner(centre(a), centre(mid), centre(b), radius);
    if (!k) continue;
    const rx = pos.x - k.c.x;
    const ry = pos.y - k.c.y;
    // Signed distance along the path from the corner: negative before it, positive after.
    const after = rx * k.dout.x + ry * k.dout.y;
    const leg = after > 1e-6 ? k.dout : k.din;
    const s = rx * leg.x + ry * leg.y;
    // Only on the cell-centre line (a machine backing off sideways is drawn as is).
    const off = Math.abs(rx * leg.y - ry * leg.x);
    if (Math.abs(s) >= k.r || off > 0.08) continue;
    return curve(k, (s + k.r) / (2 * k.r));
  }
  return null;
}

/** A polyline with every corner replaced by `samples` points on its curve (for drawing routes). */
export function roundedLine(points: readonly Vec2[], radius = CORNER_RADIUS, samples = 5): Vec2[] {
  if (points.length < 3) return [...points];
  const out: Vec2[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i++) {
    const k = corner(points[i - 1]!, points[i]!, points[i + 1]!, radius);
    if (!k) {
      out.push(points[i]!);
      continue;
    }
    for (let j = 0; j <= samples; j++) {
      const p = curve(k, j / samples);
      out.push({ x: p.x, y: p.y });
    }
  }
  out.push(points[points.length - 1]!);
  return out;
}
