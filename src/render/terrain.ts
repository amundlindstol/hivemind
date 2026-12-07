/**
 * Terrain mesh for the quarry: one instanced box per cell, heights shaped so
 * the pit is sunken, the ramp slopes and the hills rise to the north. Cell
 * colours are modulated by how recently the fleet observed the cell, which
 * gives a "fog of war" view of the shared map's freshness.
 */
import * as THREE from "three";
import { Terrain, cellKey } from "../sim/grid";
import type { Simulation } from "../sim/simulation";
import type { SiteLook } from "../sim/site";

export const PIT_DEPTH = -0.6;

/** The shape of the site being drawn; set when its terrain is created. */
let look: SiteLook = { pits: [], ramps: [], hills: [], workshop: { x0: 0, y0: 0, x1: 0, y1: 0 }, labels: [] };

/** Elevation of the drivable surface at a continuous position (cell units). */
export function elevation(px: number, py: number): number {
  // Ramps climb from the pit floor at their low end to ground level at the high end.
  for (const r of look.ramps) {
    if (r.axis === "y" && px >= r.x0 && px <= r.x1 && py > r.y0 && py < r.y1) return PIT_DEPTH * (1 - (py - r.y0) / (r.y1 - r.y0));
    if (r.axis === "x" && py >= r.y0 && py <= r.y1 && px > r.x0 && px < r.x1) return PIT_DEPTH * (1 - (px - r.x0) / (r.x1 - r.x0));
  }
  for (const p of look.pits) if (px >= p.x0 && px < p.x1 + 1 && py >= p.y0 && py < p.y1 + 1) return PIT_DEPTH;
  return 0;
}

function hash(x: number, y: number): number {
  let h = (x * 374761393 + y * 668265263) ^ 0x5bd1e995;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const COLORS: Record<Terrain, number> = {
  [Terrain.Ground]: 0x8c7d60,
  [Terrain.Road]: 0x5b5853,
  [Terrain.Rock]: 0x726a61,
  [Terrain.Water]: 0x29495a,
  [Terrain.Building]: 0x8c7d60,
  [Terrain.PitFloor]: 0xa08d6b,
};

export interface TerrainView {
  mesh: THREE.InstancedMesh;
  /** Instance index -> cell. */
  cells: Array<{ x: number; y: number }>;
  /** Redraw from the simulation; `belief` hides debris no sensor has reported yet. */
  rebuild(sim: Simulation, belief?: boolean): void;
  shade(sim: Simulation, freshness: boolean): void;
  /** Cells drawn as low rubble rather than tall rock (debris, rockfall, piles). */
  rubble: Set<number>;
}

export function createTerrain(sim: Simulation): TerrainView {
  const w = sim.truth.width;
  const h = sim.truth.height;
  const count = w * h;
  look = sim.site.look;
  const geo = new THREE.BoxGeometry(1, 1, 1);
  geo.translate(0, -0.5, 0); // origin at the top face
  const material = new THREE.MeshStandardMaterial({ roughness: 0.95, metalness: 0, flatShading: true });
  const mesh = new THREE.InstancedMesh(geo, material, count);
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  const cells: Array<{ x: number; y: number }> = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) cells.push({ x, y });
  const base = new Float32Array(count * 3);
  const color = new THREE.Color();
  const m4 = new THREE.Matrix4();
  const rubble = new Set<number>();

  const view: TerrainView = {
    mesh,
    cells,
    rubble,
    rebuild(s, belief = false) {
      rubble.clear();
      // Rock still to dig out (it opens cell by cell as the trucks carry it away), and heaps piled beside the road.
      for (const t of s.clearTargets) if (!t.cleared) for (const c of t.def.cells) if (s.truth.get(c.x, c.y) === Terrain.Rock) rubble.add(cellKey(c.x, c.y));
      for (const k of s.spoilHeaps) rubble.add(k);
      // In the fleet's-belief view, debris exists only once a sensor has reported it.
      for (const k of s.placedDebris.keys()) if (!belief || s.world.debrisCells.has(k)) rubble.add(cellKey(k % 4096, Math.floor(k / 4096)));
      const pileCells = new Set<number>();
      for (const p of s.piles) if (p.tonnes > 0.01) for (const c of p.def.cells) pileCells.add(cellKey(c.x, c.y));
      const spoil = new Set<number>(s.dumps.flatMap((d) => (d.def.id === "spoil" ? d.def.cells.map((c) => cellKey(c.x, c.y)) : [])));

      cells.forEach(({ x, y }, i) => {
        const t = s.truth.get(x, y);
        const k = cellKey(x, y);
        let top = elevation(x + 0.5, y + 0.5);
        let kind = t;
        const r = hash(x, y);
        if (!rubble.has(k) && s.placedDebris.has(k)) {
          // Debris the fleet hasn't seen yet (belief view): draw what the survey map says.
          kind = s.placedDebris.get(k)!;
          top = elevation(x + 0.5, y + 0.5) + (kind === Terrain.Road ? 0.02 : 0);
        } else if (rubble.has(k)) {
          // Debris sits on the road it blocks: draw the road underneath.
          kind = s.spoilHeaps.has(k) ? Terrain.Ground : s.placedDebris.get(k) ?? (s.clearTargets.find((c) => c.def.cells.some((cc) => cc.x === x && cc.y === y))?.def.restoreTo ?? Terrain.Road);
        } else if (pileCells.has(k)) {
          kind = Terrain.PitFloor;
        } else if (spoil.has(k)) {
          kind = Terrain.Ground;
        } else if (t === Terrain.Rock) {
          const inPitWall = look.pits.some((p) => x >= p.x0 - 1 && x <= p.x1 + 1 && y >= p.y0 - 1 && y <= p.y1 + 1);
          const hill = look.hills.find((h) => x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1);
          top = hill ? 1.4 + r * 1.6 + (hill.y1 - y) * 0.25 : inPitWall ? 0.25 + r * 0.5 : 0.5 + r * 0.9;
        } else if (t === Terrain.Water) {
          top = -0.45;
        } else if (t === Terrain.Road) {
          top += 0.02;
        }
        m4.makeScale(1, top + 2, 1);
        m4.setPosition(x + 0.5, top, y + 0.5);
        mesh.setMatrixAt(i, m4);
        color.setHex(COLORS[kind]);
        const jitter = kind === Terrain.Road ? 0.03 : 0.08;
        color.offsetHSL(0, 0, (r - 0.5) * jitter);
        base[i * 3] = color.r;
        base[i * 3 + 1] = color.g;
        base[i * 3 + 2] = color.b;
        mesh.setColorAt(i, color);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    },
    shade(s, freshness) {
      const now = s.tick;
      for (let i = 0; i < count; i++) {
        let f = 1;
        if (freshness) {
          const seen = s.world.lastSeen[i]!;
          const age = seen < 0 ? Infinity : (now - seen) / 10;
          f = age < 5 ? 1.08 : age < 30 ? 1 - ((age - 5) / 25) * 0.35 : 0.62;
        }
        color.setRGB(Math.min(1, base[i * 3]! * f), Math.min(1, base[i * 3 + 1]! * f), Math.min(1, base[i * 3 + 2]! * f));
        mesh.setColorAt(i, color);
      }
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    },
  };
  view.rebuild(sim);
  return view;
}

/** Boulder cluster for debris / rockfall cells. */
export function buildBoulders(x: number, y: number, seed: number): THREE.Group {
  const g = new THREE.Group();
  const m = new THREE.MeshStandardMaterial({ color: 0x7b6f63, roughness: 1, flatShading: true });
  const n = 3 + Math.floor(hash(x, y + seed) * 3);
  for (let i = 0; i < n; i++) {
    const r = 0.14 + hash(x + i, y * 3 + seed) * 0.2;
    const b = new THREE.Mesh(new THREE.DodecahedronGeometry(r, 0), m);
    b.position.set(x + 0.2 + hash(x * 7 + i, y) * 0.6, elevation(x + 0.5, y + 0.5) + r * 0.7, y + 0.2 + hash(x, y * 11 + i) * 0.6);
    b.rotation.set(hash(i, x) * 3, hash(y, i) * 3, 0);
    b.castShadow = true;
    b.receiveShadow = true;
    g.add(b);
  }
  return g;
}
