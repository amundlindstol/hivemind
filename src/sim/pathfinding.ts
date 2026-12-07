/** A* over the 8-connected grid with terrain costs and pluggable blockers. */
import { type Cell, Grid, NEIGHBORS8, TERRAIN_COST, cellKey } from "./grid";

export interface PathOptions {
  /** Extra hard blockers (dynamic obstacles, no-go zones, other machines...). */
  isBlocked?: (x: number, y: number) => boolean;
  /** Extra additive cost for entering a cell (soft avoidance). */
  extraCost?: (x: number, y: number) => number;
  /** Extra cost for the step from one cell to the next (direction-aware: lanes). */
  stepCost?: (fx: number, fy: number, tx: number, ty: number) => number;
  /**
   * Cost per 45° of change in direction. Set, the search tracks which way it is heading,
   * so a path that weaves left and right costs more than a straight one of the same length.
   */
  turnCost?: number;
  /** Heading at the start (radians), for the turn cost: carrying on straight is cheapest. */
  startHeading?: number;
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

/** Which of 8 directions a step points (0 = east, counting toward +y). */
const dirOf = (dx: number, dy: number): number => (Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) + 8) % 8;
/** 45° steps between two directions (0..4). */
const turnSteps = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 8;
  return Math.min(d, 8 - d);
};

export function findPath(grid: Grid, start: Cell, goal: Cell, opts: PathOptions = {}): PathResult | null {
  if (opts.turnCost) return findPathTurning(grid, start, goal, opts);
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

/**
 * A* with the heading in the state (cell × 8 directions), so turns can cost something.
 * Same blockers and costs as `findPath`, plus `turnCost` per 45° of turn.
 */
function findPathTurning(grid: Grid, start: Cell, goal: Cell, opts: PathOptions): PathResult | null {
  const { isBlocked, extraCost, stepCost, allowBlockedGoal = false, maxExpansions = 120000, turnCost = 0, startHeading } = opts;
  const W = grid.width;
  const H = grid.height;
  if (start.x === goal.x && start.y === goal.y) return { cells: [start], cost: 0 };
  const isGoalCell = (x: number, y: number) => x === goal.x && y === goal.y;
  // Blocked cells, worked out once per call (the callbacks are the expensive part).
  const BLOCK_UNKNOWN = 0;
  const BLOCK_YES = 1;
  const BLOCK_NO = 2;
  const blockMemo = new Uint8Array(W * H);
  const blocked = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= W || y >= H) return true;
    const i = y * W + x;
    const v = blockMemo[i]!;
    if (v !== BLOCK_UNKNOWN) return v === BLOCK_YES;
    let b: boolean;
    if (isGoalCell(x, y) && allowBlockedGoal) b = false;
    else b = !grid.passable(x, y) || (isBlocked?.(x, y) ?? false);
    blockMemo[i] = b ? BLOCK_YES : BLOCK_NO;
    return b;
  };
  const extraMemo = new Float64Array(W * H).fill(NaN);
  const extra = (x: number, y: number): number => {
    if (!extraCost) return 0;
    const i = y * W + x;
    let v = extraMemo[i]!;
    if (Number.isNaN(v)) extraMemo[i] = v = extraCost(x, y);
    return v;
  };
  if (blocked(goal.x, goal.y)) return null;
  // Can the goal be reached at all? A cheap flood fill first: a failed search over every
  // heading costs nine times a plain one, and machines with no route ask often.
  {
    const seen = new Uint8Array(W * H);
    const stack = [start.y * W + start.x];
    seen[stack[0]!] = 1;
    let found = false;
    while (stack.length && !found) {
      const i = stack.pop()!;
      const x = i % W;
      const y = Math.floor(i / W);
      for (const [dx, dy] of NEIGHBORS8) {
        const nx = x + dx;
        const ny = y + dy;
        if (blocked(nx, ny)) continue;
        if (dx !== 0 && dy !== 0 && (blocked(x + dx, y) || blocked(x, y + dy))) continue;
        const ni = ny * W + nx;
        if (seen[ni]) continue;
        if (isGoalCell(nx, ny)) {
          found = true;
          break;
        }
        seen[ni] = 1;
        stack.push(ni);
      }
    }
    if (!found) return null;
  }

  // State: (y * W + x) * 9 + direction arrived in (8: none yet, at the start).
  const N = W * H * 9;
  const g = new Float64Array(N).fill(Infinity);
  const came = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const startDir = startHeading === undefined ? 8 : ((Math.round(startHeading / (Math.PI / 4)) % 8) + 8) % 8;
  const startS = (start.y * W + start.x) * 9 + startDir;
  g[startS] = 0;
  const open = new MinHeap();
  open.push(startS, octile(start.x, start.y, goal.x, goal.y));
  let expansions = 0;
  let end = -1;

  while (open.size > 0) {
    const cur = open.pop();
    if (closed[cur]) continue;
    const ci = Math.floor(cur / 9);
    const cx = ci % W;
    const cy = Math.floor(ci / W);
    if (isGoalCell(cx, cy)) {
      end = cur;
      break;
    }
    closed[cur] = 1;
    if (++expansions > maxExpansions) return null;
    const dir = cur % 9;
    const gCur = g[cur]!;
    for (const [dx, dy, len] of NEIGHBORS8) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (blocked(nx, ny)) continue;
      if (dx !== 0 && dy !== 0 && (blocked(cx + dx, cy) || blocked(cx, cy + dy))) continue;
      const terrain = isGoalCell(nx, ny) && allowBlockedGoal && !grid.passable(nx, ny) ? 1 : TERRAIN_COST[grid.get(nx, ny)];
      const nd = dirOf(dx, dy);
      const turn = dir === 8 ? 0 : turnSteps(dir, nd) * turnCost;
      const ng = gCur + len * terrain + extra(nx, ny) + (stepCost?.(cx, cy, nx, ny) ?? 0) + turn;
      const ns = (ny * W + nx) * 9 + nd;
      if (ng < g[ns]!) {
        g[ns] = ng;
        came[ns] = cur;
        open.push(ns, ng + octile(nx, ny, goal.x, goal.y));
      }
    }
  }

  if (end < 0) return null;
  const cells: Cell[] = [];
  for (let k = end; k >= 0; k = came[k]!) {
    const ci = Math.floor(k / 9);
    cells.push({ x: ci % W, y: Math.floor(ci / W) });
  }
  cells.reverse();
  return { cells, cost: g[end]! };
}
