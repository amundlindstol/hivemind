/** A* over the 8-connected grid with terrain costs and pluggable blockers. */
import { type Cell, Grid, NEIGHBORS8, TERRAIN_COST, cellKey } from "./grid";

export interface PathOptions {
  /** Extra hard blockers (dynamic obstacles, no-go zones, other machines...). */
  isBlocked?: (x: number, y: number) => boolean;
  /** Extra additive cost for entering a cell (soft avoidance). */
  extraCost?: (x: number, y: number) => number;
  /** Extra cost for the step from one cell to the next (direction-aware: lanes). */
  stepCost?: (fx: number, fy: number, tx: number, ty: number) => number;
  /** Allow the goal cell even if blocked (e.g. path *to* an obstacle's edge). */
  allowBlockedGoal?: boolean;
  maxExpansions?: number;
}

export interface PathResult {
  cells: Cell[];
  cost: number;
}

class MinHeap {
  private keys: number[] = [];
  private prios: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, prio: number): void {
    this.keys.push(key);
    this.prios.push(prio);
    let i = this.keys.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.prios[p]! <= this.prios[i]!) break;
      this.swap(i, p);
      i = p;
    }
  }

  pop(): number {
    const top = this.keys[0]!;
    const lastK = this.keys.pop()!;
    const lastP = this.prios.pop()!;
    if (this.keys.length > 0) {
      this.keys[0] = lastK;
      this.prios[0] = lastP;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < this.keys.length && this.prios[l]! < this.prios[m]!) m = l;
        if (r < this.keys.length && this.prios[r]! < this.prios[m]!) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    [this.keys[a], this.keys[b]] = [this.keys[b]!, this.keys[a]!];
    [this.prios[a], this.prios[b]] = [this.prios[b]!, this.prios[a]!];
  }
}

const octile = (ax: number, ay: number, bx: number, by: number): number => {
  const dx = Math.abs(ax - bx);
  const dy = Math.abs(ay - by);
  return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
};

export function findPath(grid: Grid, start: Cell, goal: Cell, opts: PathOptions = {}): PathResult | null {
  const { isBlocked, extraCost, stepCost, allowBlockedGoal = false, maxExpansions = 20000 } = opts;
  const blocked = (x: number, y: number, isGoal: boolean): boolean => {
    if (!grid.inBounds(x, y)) return true;
    if (isGoal && allowBlockedGoal) return false;
    if (!grid.passable(x, y)) return true;
    return isBlocked?.(x, y) ?? false;
  };

  const startK = cellKey(start.x, start.y);
  const goalK = cellKey(goal.x, goal.y);
  if (startK === goalK) return { cells: [start], cost: 0 };
  if (blocked(goal.x, goal.y, true)) return null;

  const minStep = 1; // cheapest terrain cost (road) keeps the heuristic admissible
  const g = new Map<number, number>([[startK, 0]]);
  const came = new Map<number, number>();
  const open = new MinHeap();
  open.push(startK, octile(start.x, start.y, goal.x, goal.y) * minStep);
  const closed = new Set<number>();
  let expansions = 0;

  while (open.size > 0) {
    const cur = open.pop();
    if (cur === goalK) break;
    if (closed.has(cur)) continue;
    closed.add(cur);
    if (++expansions > maxExpansions) return null;
    const cx = cur % 4096;
    const cy = Math.floor(cur / 4096);
    const gCur = g.get(cur)!;
    for (const [dx, dy, len] of NEIGHBORS8) {
      const nx = cx + dx;
      const ny = cy + dy;
      const nk = cellKey(nx, ny);
      const isGoal = nk === goalK;
      if (blocked(nx, ny, isGoal)) continue;
      // No diagonal corner cutting.
      if (dx !== 0 && dy !== 0 && (blocked(cx + dx, cy, false) || blocked(cx, cy + dy, false))) continue;
      const terrain = isGoal && allowBlockedGoal && !grid.passable(nx, ny) ? 1 : TERRAIN_COST[grid.get(nx, ny)];
      const step = len * terrain + (extraCost?.(nx, ny) ?? 0) + (stepCost?.(cx, cy, nx, ny) ?? 0);
      const ng = gCur + step;
      if (ng < (g.get(nk) ?? Infinity)) {
        g.set(nk, ng);
        came.set(nk, cur);
        open.push(nk, ng + octile(nx, ny, goal.x, goal.y) * minStep);
      }
    }
  }

  if (!g.has(goalK)) return null;
  const cells: Cell[] = [];
  let k: number | undefined = goalK;
  while (k !== undefined) {
    cells.push({ x: k % 4096, y: Math.floor(k / 4096) });
    k = came.get(k);
  }
  cells.reverse();
  return { cells, cost: g.get(goalK)! };
}

/** Length of a path in cells (diagonals count sqrt 2). */
export function pathLength(cells: readonly Cell[]): number {
  let len = 0;
  for (let i = 1; i < cells.length; i++) {
    len += Math.hypot(cells[i]!.x - cells[i - 1]!.x, cells[i]!.y - cells[i - 1]!.y);
  }
  return len;
}
