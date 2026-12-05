/**
 * The demo sites, built from paint operations rather than ASCII art so the
 * geometry is exact and easy to tweak:
 *
 * - quarry: a small quarry with a pit, a one-lane ramp, two haul routes, a
 *   crusher, a spoil dump and a depot.
 * - mine: an open-cut mine, a wide pit with two one-lane ramps up to the main
 *   road, the crusher to the east and the spoil dump to the west.
 *
 * The fleet, traffic, safety and AI code is the same for both; everything that
 * differs lives in the SiteDef.
 */
import { Grid, Terrain, type Cell, type Vec2 } from "./grid";

export type SiteId = "quarry" | "mine";
export const SITE_IDS: SiteId[] = ["quarry", "mine"];
export const SITE_NAMES: Record<SiteId, string> = { quarry: "Quarry (one ramp)", mine: "Open-cut mine (two ramps)" };
export const isSiteId = (x: unknown): x is SiteId => x === "quarry" || x === "mine";

export type MaterialKind = "gravel" | "sand" | "rock";

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PileDef {
  id: string;
  name: string;
  material: MaterialKind;
  tonnes: number;
  cells: Cell[];
  /** Where a loader stands to scoop from the pile. */
  loaderSpot: Cell;
  /** Where a truck parks to be loaded (primary). */
  truckSpot: Cell;
  /** Other loading positions in reach of the loader (double-sided loading). */
  altTruckSpots: Cell[];
}

export interface DumpDef {
  id: string;
  name: string;
  accepts: MaterialKind[];
  /** Where a truck stops to tip its load. */
  dumpSpot: Cell;
  /** Cells covered by the structure (rendering + obstacle). */
  cells: Cell[];
}

export interface ZoneDef {
  id: string;
  name: string;
  rect: Rect;
}

/** A one-lane stretch of road; traffic may only use it in one direction at a time. */
export interface CorridorDef {
  id: string;
  name: string;
  cells: Cell[];
}

/** A known blockage that an excavator can clear, e.g. a rockfall over a road. */
export interface ClearTargetDef {
  id: string;
  name: string;
  cells: Cell[];
  restoreTo: Terrain;
  /** Where the excavator stands while digging. */
  workSpot: Cell;
}

/** A sloped stretch from a pit floor up to ground level (continuous cell units). */
export interface RampShape {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** The axis it climbs along; it is deepest at the low end. */
  axis: "x" | "y";
}

/** How the site is drawn: what is sunken, what rises, where the landmarks stand. */
export interface SiteLook {
  /** Sunken pit floors (cell rects). */
  pits: Rect[];
  ramps: RampShape[];
  /** Rock drawn as high hills. */
  hills: Rect[];
  workshop: Rect;
  labels: Array<{ text: string; x: number; z: number; h: number }>;
}

export interface SiteDef {
  id: SiteId;
  name: string;
  grid: Grid;
  piles: PileDef[];
  dumps: DumpDef[];
  zones: ZoneDef[];
  corridors: CorridorDef[];
  clearTargets: ClearTargetDef[];
  parking: Cell[];
  /** Fuel bay positions (diesel pumps). */
  fuelBay: Cell[];
  /** Where the workshop takes a machine in for service. */
  serviceBay: Cell;
  /** Where the drone sits when idle. */
  droneHome: Cell;
  /** The manned water truck's loop (cell-centre coordinates). */
  waterRoute: Vec2[];
  /** Points the drone always looks at on patrol (the ramps). */
  patrolPoints: Cell[];
  look: SiteLook;
}

export function buildSite(id: SiteId = "quarry"): SiteDef {
  return id === "mine" ? buildMineSite() : buildQuarrySite();
}

const rectCells = (r: Rect): Cell[] => {
  const out: Cell[] = [];
  for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) out.push({ x, y });
  return out;
};

export const SITE_WIDTH = 48;
export const SITE_HEIGHT = 32;

export function buildQuarrySite(): SiteDef {
  const g = new Grid(SITE_WIDTH, SITE_HEIGHT, Terrain.Ground);

  // --- The pit: rock walls with two openings (ramp south, haul exit east).
  g.rect(1, 0, 18, 12, Terrain.Rock);
  g.rect(2, 1, 17, 11, Terrain.PitFloor);
  // Pit haul road, two lanes, leading to the east exit.
  g.rect(3, 8, 18, 9, Terrain.Road);

  // --- Ramp: a one-lane road in a cutting from the pit down to the main road.
  g.rect(8, 13, 10, 18, Terrain.Rock);
  g.rect(9, 10, 9, 19, Terrain.Road);

  // --- Main east-west road.
  g.rect(2, 20, 45, 21, Terrain.Road);

  // --- Hills to the north, and a rock cutting the north road runs through.
  g.rect(19, 0, 47, 4, Terrain.Rock);
  g.rect(24, 5, 33, 7, Terrain.Rock);
  g.rect(24, 10, 33, 10, Terrain.Rock);
  // Ridge between the pit and the pond: no shortcut off the north road.
  g.rect(19, 10, 23, 12, Terrain.Rock);
  g.rect(31, 10, 33, 12, Terrain.Rock);

  // --- North road from the pit exit, and the east road down to the main road.
  g.rect(19, 8, 39, 9, Terrain.Road);
  g.rect(38, 8, 39, 21, Terrain.Road);

  // --- Crusher (east) with its tipping bay.
  g.rect(41, 10, 44, 14, Terrain.Building);
  g.rect(40, 11, 40, 13, Terrain.Road);

  // --- Spoil dump (south-east) with access road.
  g.rect(42, 22, 43, 24, Terrain.Road);
  g.rect(40, 25, 46, 29, Terrain.Ground);

  // --- Depot: spur, parking apron and workshop.
  g.rect(6, 22, 7, 25, Terrain.Road);
  g.rect(3, 26, 13, 29, Terrain.Road);
  g.rect(14, 26, 17, 29, Terrain.Building);

  // --- Fuel bay: a short spur off the main road by the depot.
  g.rect(16, 22, 17, 23, Terrain.Road);

  // --- West spur to the blasted-rock pile.
  g.rect(3, 15, 4, 19, Terrain.Road);

  // --- Pond and outcrops (obstacles that shape the routes).
  g.rect(22, 12, 30, 16, Terrain.Water);
  g.rect(23, 11, 28, 11, Terrain.Water);
  g.rect(33, 24, 35, 27, Terrain.Rock);
  g.rect(20, 24, 21, 25, Terrain.Rock);
  g.rect(26, 28, 29, 29, Terrain.Rock);

  // --- Piles (obstacles; their cells become pit floor when depleted).
  const piles: PileDef[] = [
    {
      id: "A",
      name: "Pile A (gravel)",
      material: "gravel",
      tonnes: 540,
      cells: rectCells({ x0: 4, y0: 3, x1: 6, y1: 5 }),
      loaderSpot: { x: 5, y: 6 },
      truckSpot: { x: 5, y: 8 },
      altTruckSpots: [{ x: 7, y: 7 }],
    },
    {
      id: "B",
      name: "Pile B (sand)",
      material: "sand",
      tonnes: 360,
      cells: rectCells({ x0: 12, y0: 3, x1: 14, y1: 5 }),
      loaderSpot: { x: 13, y: 6 },
      truckSpot: { x: 13, y: 8 },
      altTruckSpots: [{ x: 15, y: 7 }],
    },
    {
      id: "C",
      name: "Pile C (blasted rock)",
      material: "rock",
      tonnes: 300,
      cells: rectCells({ x0: 2, y0: 13, x1: 4, y1: 14 }),
      loaderSpot: { x: 5, y: 15 },
      truckSpot: { x: 4, y: 16 },
      altTruckSpots: [{ x: 6, y: 16 }],
    },
  ];
  for (const p of piles) for (const c of p.cells) g.set(c.x, c.y, Terrain.Rock);
  // Loader stands on pit floor between pile and road.
  g.set(5, 15, Terrain.Ground);

  const dumps: DumpDef[] = [
    {
      id: "crusher",
      name: "Crusher",
      accepts: ["gravel", "rock"],
      dumpSpot: { x: 40, y: 12 },
      cells: rectCells({ x0: 41, y0: 10, x1: 44, y1: 14 }),
    },
    {
      id: "spoil",
      name: "Spoil dump",
      accepts: ["gravel", "sand", "rock"],
      dumpSpot: { x: 43, y: 25 },
      cells: rectCells({ x0: 44, y0: 26, x1: 46, y1: 29 }),
    },
  ];
  // The spoil heap itself is an obstacle.
  for (const c of dumps[1]!.cells) g.set(c.x, c.y, Terrain.Rock);

  // --- Initial rockfall blocking the north road (clearable by the excavator).
  const rockfall: ClearTargetDef = {
    id: "rockfall-north",
    name: "Rockfall on the north road",
    cells: rectCells({ x0: 28, y0: 8, x1: 29, y1: 9 }),
    restoreTo: Terrain.Road,
    workSpot: { x: 27, y: 9 },
  };
  for (const c of rockfall.cells) g.set(c.x, c.y, Terrain.Rock);

  const zones: ZoneDef[] = [
    { id: "pit", name: "The pit", rect: { x0: 2, y0: 1, x1: 17, y1: 11 } },
    { id: "ramp", name: "The ramp", rect: { x0: 9, y0: 10, x1: 9, y1: 19 } },
    { id: "north-road", name: "North road", rect: { x0: 19, y0: 8, x1: 39, y1: 9 } },
    { id: "east-road", name: "East road", rect: { x0: 38, y0: 8, x1: 39, y1: 21 } },
    { id: "main-road", name: "Main road", rect: { x0: 2, y0: 20, x1: 45, y1: 21 } },
    { id: "crusher-bay", name: "Crusher bay", rect: { x0: 40, y0: 10, x1: 44, y1: 14 } },
    { id: "spoil-area", name: "Spoil dump area", rect: { x0: 40, y0: 22, x1: 46, y1: 29 } },
    { id: "depot", name: "Depot", rect: { x0: 3, y0: 22, x1: 17, y1: 29 } },
    { id: "west-spur", name: "West spur (pile C)", rect: { x0: 2, y0: 13, x1: 5, y1: 19 } },
  ];

  const corridors: CorridorDef[] = [
    { id: "ramp", name: "One-lane ramp", cells: rectCells({ x0: 9, y0: 11, x1: 9, y1: 18 }) },
  ];

  const parking: Cell[] = [];
  for (let x = 4; x <= 12; x += 2) parking.push({ x, y: 27 }, { x, y: 29 });

  return {
    id: "quarry",
    name: "Fjellbrudd quarry (demo site)",
    grid: g,
    piles,
    dumps,
    zones,
    corridors,
    clearTargets: [rockfall],
    parking,
    fuelBay: [{ x: 16, y: 23 }, { x: 17, y: 23 }],
    serviceBay: { x: 13, y: 28 },
    droneHome: { x: 10, y: 24 },
    // East along the south lane of the main road, back along the north lane.
    waterRoute: [
      { x: 12.5, y: 21.5 },
      { x: 24.5, y: 21.5 },
      { x: 36.5, y: 21.5 },
      { x: 36.5, y: 20.5 },
      { x: 24.5, y: 20.5 },
      { x: 12.5, y: 20.5 },
    ],
    patrolPoints: [{ x: 9, y: 15 }],
    look: {
      pits: [{ x0: 2, y0: 1, x1: 17, y1: 11 }],
      ramps: [
        { x0: 8.5, x1: 10.5, y0: 11, y1: 19.5, axis: "y" },
        // Pit exit up to the north road.
        { x0: 17, x1: 21, y0: 7.5, y1: 10.5, axis: "x" },
      ],
      hills: [{ x0: 19, y0: 0, x1: 47, y1: 4 }],
      workshop: { x0: 14, y0: 26, x1: 17, y1: 29 },
      labels: [
        { text: "Crusher", x: 43, z: 12.5, h: 3.4 },
        { text: "Spoil dump", x: 44, z: 27.5, h: 2.6 },
        { text: "Depot", x: 8, z: 30.5, h: 1.2 },
        { text: "Ramp", x: 10.6, z: 15, h: 0.6 },
      ],
    },
  };
}

/**
 * Storhaug open-cut: one wide pit, a haul road along its floor and two one-lane
 * ramps up to the main road. The crusher is east, the spoil dump west, so loads
 * leave by whichever ramp is nearer, or free. A rockfall on the main road between
 * the ramps sends crusher traffic up the east ramp until it is cleared.
 */
export function buildMineSite(): SiteDef {
  const g = new Grid(SITE_WIDTH, SITE_HEIGHT, Terrain.Ground);

  // --- Ridge to the north, the pit walls and floor.
  g.rect(0, 0, 47, 1, Terrain.Rock);
  g.rect(7, 2, 39, 15, Terrain.Rock);
  g.rect(8, 3, 38, 14, Terrain.PitFloor);
  // Pit haul road along the floor, two lanes.
  g.rect(9, 10, 38, 11, Terrain.Road);

  // --- Two one-lane ramps in cuttings, from the pit road up to the main road.
  for (const x of [12, 35]) {
    g.rect(x - 1, 16, x + 1, 18, Terrain.Rock);
    g.rect(x, 12, x, 19, Terrain.Road);
  }

  // --- Main east-west road.
  g.rect(2, 20, 45, 21, Terrain.Road);

  // --- Crusher (north-east, outside the pit) and its road from the main road.
  g.rect(42, 8, 45, 12, Terrain.Building);
  g.rect(40, 9, 41, 19, Terrain.Road);

  // --- Spoil dump (west) with its access road.
  g.rect(3, 13, 4, 19, Terrain.Road);

  // --- Depot: spur, parking apron and workshop; fuel bay by the west ramp.
  g.rect(22, 22, 23, 25, Terrain.Road);
  g.rect(14, 26, 30, 29, Terrain.Road);
  g.rect(31, 26, 34, 29, Terrain.Building);
  g.rect(8, 22, 9, 23, Terrain.Road);

  // --- Tailings pond and outcrops.
  g.rect(37, 24, 41, 27, Terrain.Water);
  g.rect(11, 24, 12, 25, Terrain.Rock);
  g.rect(44, 23, 45, 25, Terrain.Rock);
  g.rect(2, 26, 4, 28, Terrain.Rock);

  const piles: PileDef[] = [
    {
      id: "A",
      name: "Pile A (gravel)",
      material: "gravel",
      tonnes: 540,
      cells: rectCells({ x0: 10, y0: 5, x1: 12, y1: 7 }),
      loaderSpot: { x: 11, y: 8 },
      truckSpot: { x: 11, y: 10 },
      altTruckSpots: [{ x: 13, y: 9 }],
    },
    {
      id: "B",
      name: "Pile B (sand)",
      material: "sand",
      tonnes: 360,
      cells: rectCells({ x0: 34, y0: 5, x1: 36, y1: 7 }),
      loaderSpot: { x: 35, y: 8 },
      truckSpot: { x: 35, y: 10 },
      altTruckSpots: [{ x: 33, y: 9 }],
    },
    {
      id: "C",
      name: "Pile C (blasted rock)",
      material: "rock",
      tonnes: 300,
      cells: rectCells({ x0: 22, y0: 5, x1: 24, y1: 7 }),
      loaderSpot: { x: 23, y: 8 },
      truckSpot: { x: 23, y: 10 },
      altTruckSpots: [{ x: 25, y: 9 }],
    },
  ];
  for (const p of piles) for (const c of p.cells) g.set(c.x, c.y, Terrain.Rock);

  const dumps: DumpDef[] = [
    {
      id: "crusher",
      name: "Crusher",
      accepts: ["gravel", "rock"],
      dumpSpot: { x: 41, y: 10 },
      cells: rectCells({ x0: 42, y0: 8, x1: 45, y1: 12 }),
    },
    {
      id: "spoil",
      name: "Spoil dump",
      accepts: ["gravel", "sand", "rock"],
      dumpSpot: { x: 3, y: 13 },
      cells: rectCells({ x0: 2, y0: 9, x1: 4, y1: 12 }),
    },
  ];
  for (const c of dumps[1]!.cells) g.set(c.x, c.y, Terrain.Rock);

  const rockfall: ClearTargetDef = {
    id: "rockfall-main",
    name: "Rockfall on the main road",
    cells: rectCells({ x0: 29, y0: 20, x1: 30, y1: 21 }),
    restoreTo: Terrain.Road,
    workSpot: { x: 28, y: 21 },
  };
  for (const c of rockfall.cells) g.set(c.x, c.y, Terrain.Rock);

  const zones: ZoneDef[] = [
    { id: "pit", name: "The pit", rect: { x0: 8, y0: 3, x1: 38, y1: 14 } },
    { id: "pit-road", name: "Pit haul road", rect: { x0: 9, y0: 10, x1: 38, y1: 11 } },
    { id: "west-ramp", name: "West ramp", rect: { x0: 12, y0: 12, x1: 12, y1: 19 } },
    { id: "east-ramp", name: "East ramp", rect: { x0: 35, y0: 12, x1: 35, y1: 19 } },
    { id: "main-road", name: "Main road", rect: { x0: 2, y0: 20, x1: 45, y1: 21 } },
    { id: "crusher-road", name: "Crusher road", rect: { x0: 40, y0: 9, x1: 41, y1: 19 } },
    { id: "crusher-bay", name: "Crusher bay", rect: { x0: 40, y0: 8, x1: 45, y1: 12 } },
    { id: "spoil-area", name: "Spoil dump area", rect: { x0: 2, y0: 9, x1: 4, y1: 19 } },
    { id: "depot", name: "Depot", rect: { x0: 14, y0: 22, x1: 34, y1: 29 } },
  ];

  const corridors: CorridorDef[] = [
    { id: "west-ramp", name: "One-lane west ramp", cells: rectCells({ x0: 12, y0: 14, x1: 12, y1: 18 }) },
    { id: "east-ramp", name: "One-lane east ramp", cells: rectCells({ x0: 35, y0: 14, x1: 35, y1: 18 }) },
  ];

  const parking: Cell[] = [];
  for (let x = 16; x <= 28; x += 2) parking.push({ x, y: 27 }, { x, y: 29 });

  return {
    id: "mine",
    name: "Storhaug open-cut mine (demo site)",
    grid: g,
    piles,
    dumps,
    zones,
    corridors,
    clearTargets: [rockfall],
    parking,
    fuelBay: [{ x: 8, y: 23 }, { x: 9, y: 23 }],
    serviceBay: { x: 30, y: 28 },
    droneHome: { x: 20, y: 24 },
    waterRoute: [
      { x: 14.5, y: 21.5 },
      { x: 21.5, y: 21.5 },
      { x: 27.5, y: 21.5 },
      { x: 27.5, y: 20.5 },
      { x: 21.5, y: 20.5 },
      { x: 14.5, y: 20.5 },
    ],
    patrolPoints: [
      { x: 12, y: 16 },
      { x: 35, y: 16 },
    ],
    look: {
      pits: [{ x0: 8, y0: 3, x1: 38, y1: 14 }],
      ramps: [
        { x0: 11.5, x1: 13.5, y0: 14, y1: 19.5, axis: "y" },
        { x0: 34.5, x1: 36.5, y0: 14, y1: 19.5, axis: "y" },
      ],
      hills: [{ x0: 0, y0: 0, x1: 47, y1: 1 }],
      workshop: { x0: 31, y0: 26, x1: 34, y1: 29 },
      labels: [
        { text: "Crusher", x: 44, z: 10.5, h: 3.4 },
        { text: "Spoil dump", x: 3.5, z: 10.5, h: 2.6 },
        { text: "Depot", x: 22, z: 30.5, h: 1.2 },
        { text: "West ramp", x: 13.6, z: 16, h: 0.6 },
        { text: "East ramp", x: 36.6, z: 16, h: 0.6 },
        { text: "Tailings", x: 39.5, z: 26, h: 0.6 },
      ],
    },
  };
}

export function rectContains(r: Rect, c: Cell): boolean {
  return c.x >= r.x0 && c.x <= r.x1 && c.y >= r.y0 && c.y <= r.y1;
}
