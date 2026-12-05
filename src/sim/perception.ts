/**
 * Simulated perception and the shared world model ("the hive's map").
 *
 * Machines do NOT read ground truth for dynamic things. Each sensor scan:
 *  - marks cells in range/FOV with line of sight as "seen",
 *  - detects people and unexpected obstacles with a distance-dependent
 *    probability, noisy position and imperfect classification,
 *  - occasionally produces a false positive.
 * Detections from every machine are fused into shared tracks, so what the
 * drone sees overhead is immediately known to every truck.
 */
import {
  type Cell,
  type Grid,
  type Vec2,
  TERRAIN_BLOCKS_SIGHT,
  Terrain,
  cellKey,
  lineCells,
  wrapAngle,
} from "./grid";
import type { Rng } from "./rng";
import type { DetectionClass, Machine, Person, Track } from "./types";

export interface Detection {
  cls: DetectionClass;
  pos: Vec2;
  confidence: number;
  machineId: string;
}

/**
 * What one machine's last scan saw, kept for the "machine's eye" view. The
 * `truth` field compares each detection with ground truth (a person's id,
 * "debris" or "ghost"). Only the view reads this; the fleet never does.
 */
export interface ScanRecord {
  tick: number;
  /** Cell keys in range, field of view and line of sight. */
  visible: number[];
  detections: Array<{ det: Detection; truth: string }>;
  /** People in view this scan who were not detected. */
  missed: string[];
  /** People in range and field of view but hidden behind terrain. */
  occluded: string[];
}

export interface PerceptionConfig {
  falsePositiveRate: number;
  personTrackTtlTicks: number;
  debrisConfirmHits: number;
}

/** Reach of the proximity sensor ring, in cells (8 m). */
export const PROXIMITY_RANGE = 1.6;

export const DEFAULT_PERCEPTION: PerceptionConfig = {
  falsePositiveRate: 0.004,
  personTrackTtlTicks: 25,
  debrisConfirmHits: 2,
};

export class WorldModel {
  /** Tick each cell was last observed by any sensor (-1 = never since start). */
  readonly lastSeen: Int32Array;
  /** The fleet's belief about static terrain. Starts as the survey map. */
  readonly known: Grid;
  readonly tracks: Track[] = [];
  /** Cells believed blocked by detected debris (cell key -> track id). */
  readonly debrisCells = new Map<number, string>();
  /** Negative evidence: times a believed-debris cell was seen empty. */
  private readonly misses = new Map<number, number>();
  private nextTrackId = 1;
  version = 0;
  /** Last scan per machine, for the view only (not part of the simulated state). */
  readonly lastScans = new Map<string, ScanRecord>();

  constructor(
    surveyMap: Grid,
    private readonly config: PerceptionConfig = DEFAULT_PERCEPTION,
  ) {
    this.known = surveyMap.clone();
    this.lastSeen = new Int32Array(surveyMap.width * surveyMap.height).fill(-1);
  }

  /** Fleet believes the cell is free of static/debris obstacles. */
  believedPassable(x: number, y: number): boolean {
    return this.known.passable(x, y) && !this.debrisCells.has(cellKey(x, y));
  }

  personTracks(minConfidence = 0.25): Track[] {
    return this.tracks.filter((t) => t.cls === "person" && t.confidence >= minConfidence);
  }

  /** Scan from one machine and fuse the result. */
  /**
   * `rangeFactor` scales the sensor's reach (dust); `noise` (0..1) makes ghosts and
   * misclassification more likely.
   */
  scan(machine: Machine, truth: Grid, people: readonly Person[], tick: number, rng: Rng, rangeFactor = 1, noise = 0): Detection[] {
    // Without its camera a machine sees shapes on the lidar but can't tell a person from a post.
    const noCamera = machine.sensorFault === "camera";
    const fov = machine.spec.sensorFov;
    const range = machine.spec.sensorRange * rangeFactor;
    const flies = machine.spec.flies;
    const ox = machine.pos.x;
    const oy = machine.pos.y;
    const origin: Cell = { x: Math.floor(ox), y: Math.floor(oy) };
    const visible = new Set<number>();
    const r = Math.ceil(range);
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = origin.x + dx;
        const y = origin.y + dy;
        if (!truth.inBounds(x, y)) continue;
        const d = Math.hypot(x + 0.5 - ox, y + 0.5 - oy);
        if (d > range) continue;
        if (!flies && fov < Math.PI * 2 - 1e-6 && d > 0.8) {
          const ang = Math.atan2(y + 0.5 - oy, x + 0.5 - ox);
          if (Math.abs(wrapAngle(ang - machine.heading)) > fov / 2) continue;
        }
        if (!flies && !this.lineOfSight(truth, origin, { x, y })) continue;
        visible.add(cellKey(x, y));
        this.lastSeen[truth.index(x, y)] = tick;
      }
    }

    const detections: Detection[] = [];
    const truthOf: string[] = [];
    const missed: string[] = [];
    const occluded: string[] = [];
    const pDetect = (d: number) => Math.max(0, Math.min(0.98, 1.05 - 0.55 * (d / range) ** 2));

    for (const p of people) {
      const pc = { x: Math.floor(p.pos.x), y: Math.floor(p.pos.y) };
      const d = Math.hypot(p.pos.x - ox, p.pos.y - oy);
      if (!visible.has(cellKey(pc.x, pc.y))) {
        const inFov = flies || fov >= Math.PI * 2 - 1e-6 || Math.abs(wrapAngle(Math.atan2(p.pos.y - oy, p.pos.x - ox) - machine.heading)) <= fov / 2;
        if (d <= range && inFov) occluded.push(p.id);
        continue;
      }
      if (!rng.chance(pDetect(d))) {
        missed.push(p.id);
        continue;
      }
      truthOf.push(p.id);
      const far = d / range;
      const cls: DetectionClass = rng.chance(noCamera ? 0.75 : Math.min(0.9, (far > 0.6 ? 0.45 : far > 0.35 ? 0.12 : 0.02) * (1 + noise))) ? "unknown" : "person";
      detections.push({
        cls,
        pos: { x: p.pos.x + rng.gaussian(0, 0.15), y: p.pos.y + rng.gaussian(0, 0.15) },
        confidence: Math.max(0.2, 0.95 - far * 0.5),
        machineId: machine.id,
      });
    }

    // Unexpected static obstacles: truth says blocked, fleet map says free.
    for (const k of visible) {
      const x = k % 4096;
      const y = Math.floor(k / 4096);
      if (this.debrisCells.has(k) && truth.passable(x, y)) {
        // Believed blocked but actually clear: after a few clean looks, forget it.
        const m = (this.misses.get(k) ?? 0) + 1;
        this.misses.set(k, m);
        if (m >= 6) {
          this.misses.delete(k);
          this.removeTrack(this.debrisCells.get(k)!);
        }
        continue;
      }
      const truthBlocked = truth.get(x, y) === Terrain.Rock && this.known.get(x, y) !== Terrain.Rock;
      if (!truthBlocked || this.debrisCells.has(k)) continue;
      const d = Math.hypot(x + 0.5 - ox, y + 0.5 - oy);
      if (!rng.chance(pDetect(d))) continue;
      const cls: DetectionClass = rng.chance(d / range > 0.5 ? 0.35 : 0.05) ? "unknown" : "debris";
      truthOf.push("debris");
      detections.push({ cls, pos: { x: x + 0.5, y: y + 0.5 }, confidence: 0.9 - (d / range) * 0.4, machineId: machine.id });
    }

    // Sensor ghosts.
    if (visible.size > 0 && rng.chance(this.config.falsePositiveRate * (flies ? 0.3 : 1) * (1 + 3 * noise))) {
      const keys = [...visible];
      const k = rng.pick(keys);
      truthOf.push("ghost");
      detections.push({
        cls: "unknown",
        pos: { x: (k % 4096) + rng.next(), y: Math.floor(k / 4096) + rng.next() },
        confidence: 0.3,
        machineId: machine.id,
      });
    }

    for (const det of detections) this.fuse(det, tick);
    this.lastScans.set(machine.id, {
      tick,
      visible: [...visible],
      detections: detections.map((det, i) => ({ det, truth: truthOf[i]! })),
      missed,
      occluded,
    });
    return detections;
  }

  /**
   * Short-range 360° proximity sensor (radar/ultrasonic ring) on ground machines. It
   * can't classify and doesn't feed the shared map; it only reports how close the
   * nearest return is, so a machine never moves off with someone in its blind spot.
   */
  proximity(machine: Machine, people: readonly Person[], rng: Rng): number {
    let nearest = Infinity;
    for (const p of people) {
      const d = Math.hypot(p.pos.x - machine.pos.x, p.pos.y - machine.pos.y);
      if (d > PROXIMITY_RANGE || d >= nearest) continue;
      if (rng.chance(0.97)) nearest = d;
    }
    return nearest;
  }

  private lineOfSight(truth: Grid, a: Cell, b: Cell): boolean {
    const cells = lineCells(a, b);
    for (let i = 1; i < cells.length - 1; i++) {
      const c = cells[i]!;
      if (TERRAIN_BLOCKS_SIGHT[truth.get(c.x, c.y)]) return false;
    }
    return true;
  }

  private fuse(det: Detection, tick: number): void {
    let best: Track | undefined;
    let bestD = 1.6;
    for (const t of this.tracks) {
      const d = Math.hypot(t.pos.x - det.pos.x, t.pos.y - det.pos.y);
      // People and debris never merge with each other; unknown merges with either.
      if (det.cls !== "unknown" && t.cls !== "unknown" && t.cls !== det.cls) continue;
      if (t.cls === "debris" && det.cls === "debris" && d > 0.75) continue; // one track per debris cell
      if (d < bestD) {
        best = t;
        bestD = d;
      }
    }
    if (!best) {
      best = {
        id: `trk-${this.nextTrackId++}`,
        cls: det.cls,
        pos: { ...det.pos },
        confidence: det.confidence * 0.5,
        hits: 0,
        firstTick: tick,
        lastTick: tick,
        seenBy: [],
        votes: { person: 0, debris: 0, unknown: 0 },
      };
      this.tracks.push(best);
    }
    const t = best;
    const alpha = t.cls === "debris" ? 0.2 : 0.6;
    t.pos.x += (det.pos.x - t.pos.x) * alpha;
    t.pos.y += (det.pos.y - t.pos.y) * alpha;
    t.hits++;
    t.lastTick = tick;
    t.confidence = Math.min(0.99, t.confidence + (1 - t.confidence) * det.confidence * 0.5);
    t.votes[det.cls] += det.confidence;
    if (!t.seenBy.includes(det.machineId)) t.seenBy.push(det.machineId);
    // Classification: the strongest of person/debris once it beats "unknown".
    const { person, debris, unknown } = t.votes;
    const top: DetectionClass = person >= debris ? "person" : "debris";
    const topVotes = Math.max(person, debris);
    t.cls = topVotes > unknown * 0.8 && topVotes > 0 ? top : "unknown";

    if (t.cls === "debris" && t.hits >= this.config.debrisConfirmHits) {
      const k = cellKey(Math.floor(t.pos.x), Math.floor(t.pos.y));
      if (!this.debrisCells.has(k)) {
        this.debrisCells.set(k, t.id);
        this.version++;
      }
    }
  }

  /** Drop stale tracks. People expire quickly; unconfirmed ghosts too. */
  expire(tick: number): void {
    for (let i = this.tracks.length - 1; i >= 0; i--) {
      const t = this.tracks[i]!;
      const age = tick - t.lastTick;
      const confirmedDebris = t.cls === "debris" && this.debrisCellsHas(t.id);
      if (confirmedDebris) continue;
      const ttl = t.cls === "person" ? this.config.personTrackTtlTicks : t.hits >= 3 ? 60 : 20;
      if (age > ttl) this.tracks.splice(i, 1);
      else if (age > 0) t.confidence *= 0.985;
    }
  }

  private debrisCellsHas(trackId: string): boolean {
    for (const v of this.debrisCells.values()) if (v === trackId) return true;
    return false;
  }

  /** Mark cells as obstacle-free again (after the excavator cleared them). */
  clearCells(cells: readonly Cell[], restoreTo: Terrain): void {
    for (const c of cells) {
      this.known.set(c.x, c.y, restoreTo);
      const k = cellKey(c.x, c.y);
      const trackId = this.debrisCells.get(k);
      if (trackId) {
        this.debrisCells.delete(k);
        const idx = this.tracks.findIndex((t) => t.id === trackId);
        if (idx >= 0) this.tracks.splice(idx, 1);
      }
    }
    this.version++;
  }

  /** Treat an unknown track as an obstacle by fiat (decision outcome). */
  promoteToDebris(trackId: string): void {
    const t = this.tracks.find((x) => x.id === trackId);
    if (!t) return;
    t.cls = "debris";
    t.votes.debris += 5;
    this.debrisCells.set(cellKey(Math.floor(t.pos.x), Math.floor(t.pos.y)), t.id);
    this.version++;
  }

  removeTrack(trackId: string): void {
    const idx = this.tracks.findIndex((t) => t.id === trackId);
    if (idx >= 0) this.tracks.splice(idx, 1);
    for (const [k, v] of this.debrisCells) {
      if (v === trackId) {
        this.debrisCells.delete(k);
        this.version++;
      }
    }
  }

  /** Fraction of the map observed within the last `window` ticks. */
  coverage(tick: number, window: number): number {
    let n = 0;
    for (const t of this.lastSeen) if (t >= 0 && tick - t <= window) n++;
    return n / this.lastSeen.length;
  }
}
