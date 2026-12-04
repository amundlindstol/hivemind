/** Grid geometry and terrain. Cells are square, CELL_METERS on a side. */

export const CELL_METERS = 5;

export enum Terrain {
  Ground = 0,
  Road = 1,
  Rock = 2,
  Water = 3,
  Building = 4,
  PitFloor = 5,
}

export interface Cell {
  readonly x: number;
  readonly y: number;
}

export interface Vec2 {
  x: number;
  y: number;
}

export const TERRAIN_COST: Record<Terrain, number> = {
  [Terrain.Ground]: 2.2,
  [Terrain.Road]: 1,
  [Terrain.Rock]: Infinity,
  [Terrain.Water]: Infinity,
  [Terrain.Building]: Infinity,
  [Terrain.PitFloor]: 1.6,
};

/** Does terrain block line of sight for ground sensors? */
export const TERRAIN_BLOCKS_SIGHT: Record<Terrain, boolean> = {
  [Terrain.Ground]: false,
  [Terrain.Road]: false,
  [Terrain.Rock]: true,
  [Terrain.Water]: false,
  [Terrain.Building]: true,
  [Terrain.PitFloor]: false,
};

export class Grid {
  readonly width: number;
  readonly height: number;
  private readonly cells: Uint8Array;

  constructor(width: number, height: number, fill: Terrain = Terrain.Ground) {
    this.width = width;
    this.height = height;
    this.cells = new Uint8Array(width * height).fill(fill);
  }

  inBounds(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.width && y < this.height;
  }

  index(x: number, y: number): number {
    return y * this.width + x;
  }

  get(x: number, y: number): Terrain {
    if (!this.inBounds(x, y)) return Terrain.Rock;
    return this.cells[this.index(x, y)] as Terrain;
  }

  set(x: number, y: number, t: Terrain): void {
    if (this.inBounds(x, y)) this.cells[this.index(x, y)] = t;
  }

  /** Paint an inclusive rectangle. */
  rect(x0: number, y0: number, x1: number, y1: number, t: Terrain): void {
    for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) {
      for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) this.set(x, y, t);
    }
  }

  /** Paint only the border of an inclusive rectangle. */
  border(x0: number, y0: number, x1: number, y1: number, t: Terrain): void {
    for (let x = x0; x <= x1; x++) {
      this.set(x, y0, t);
      this.set(x, y1, t);
    }
    for (let y = y0; y <= y1; y++) {
      this.set(x0, y, t);
      this.set(x1, y, t);
    }
  }

  passable(x: number, y: number): boolean {
    return Number.isFinite(TERRAIN_COST[this.get(x, y)]);
  }

  clone(): Grid {
    const g = new Grid(this.width, this.height);
    g.cells.set(this.cells);
    return g;
  }

  toAscii(overlay?: (x: number, y: number) => string | undefined): string {
    const ch: Record<Terrain, string> = {
      [Terrain.Ground]: ".",
      [Terrain.Road]: "=",
      [Terrain.Rock]: "#",
      [Terrain.Water]: "~",
      [Terrain.Building]: "B",
      [Terrain.PitFloor]: ",",
    };
    const rows: string[] = [];
    for (let y = 0; y < this.height; y++) {
      let row = "";
      for (let x = 0; x < this.width; x++) row += overlay?.(x, y) ?? ch[this.get(x, y)];
      rows.push(row);
    }
    return rows.join("\n");
  }
}

export const cellKey = (x: number, y: number): number => y * 4096 + x;
export const keyToCell = (k: number): Cell => ({ x: k % 4096, y: Math.floor(k / 4096) });
export const sameCell = (a: Cell, b: Cell): boolean => a.x === b.x && a.y === b.y;
export const cellCenter = (c: Cell): Vec2 => ({ x: c.x + 0.5, y: c.y + 0.5 });
export const toCell = (p: Vec2): Cell => ({ x: Math.floor(p.x), y: Math.floor(p.y) });
export const dist = (a: Vec2, b: Vec2): number => Math.hypot(a.x - b.x, a.y - b.y);
export const cellDist = (a: Cell, b: Cell): number => Math.hypot(a.x - b.x, a.y - b.y);

export const NEIGHBORS8: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [-1, -1, Math.SQRT2],
];

/** Normalise an angle to (-PI, PI]. */
export function wrapAngle(a: number): number {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}

/**
 * Cells visited by a straight line between two cell centres (Bresenham).
 * Includes both endpoints.
 */
export function lineCells(a: Cell, b: Cell): Cell[] {
  const out: Cell[] = [];
  let x0 = a.x;
  let y0 = a.y;
  const dx = Math.abs(b.x - x0);
  const dy = -Math.abs(b.y - y0);
  const sx = x0 < b.x ? 1 : -1;
  const sy = y0 < b.y ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    out.push({ x: x0, y: y0 });
    if (x0 === b.x && y0 === b.y) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x0 += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y0 += sy;
    }
  }
  return out;
}
