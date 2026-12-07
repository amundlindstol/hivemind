/**
 * Traffic management: exclusive cell reservations plus direction locks on
 * one-lane corridors. Deterministic and centralised (the "site traffic
 * controller"), which is how real autonomous haulage systems avoid collisions.
 */
import { type Cell, cellKey } from "./grid";
import type { CorridorDef } from "./site";

export interface CorridorState {
  def: CorridorDef;
  index: Map<number, number>;
  /** +1 = entering at low index heading to high, -1 = opposite, 0 = free. */
  direction: number;
  occupants: Set<string>;
  /** Cells just outside each end: a machine there that has claimed the corridor keeps it. */
  mouths: Set<number>;
  /** Per end: when a machine started waiting there, and when it last asked. */
  waiting: Map<number, { since: number; lastAsk: number }>;
}

/** Cells next to a corridor's two ends that aren't part of it. */
function mouthsOf(cells: readonly Cell[]): Set<number> {
  const inside = new Set(cells.map((c) => cellKey(c.x, c.y)));
  const out = new Set<number>();
  for (const end of [cells[0], cells[cells.length - 1]]) {
    if (!end) continue;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const k = cellKey(end.x + dx, end.y + dy);
        if (!inside.has(k)) out.add(k);
      }
  }
  return out;
}

export class TrafficController {
  private readonly owner = new Map<number, string>();
  private readonly held = new Map<string, Set<number>>();
  private readonly corridors: CorridorState[];

  constructor(corridors: CorridorDef[]) {
    this.corridors = corridors.map((def) => ({
      def,
      index: new Map(def.cells.map((c, i) => [cellKey(c.x, c.y), i])),
      direction: 0,
      occupants: new Set(),
      mouths: mouthsOf(def.cells),
      waiting: new Map(),
    }));
  }

  ownerOf(x: number, y: number): string | undefined {
    return this.owner.get(cellKey(x, y));
  }

  isFreeFor(machineId: string, x: number, y: number): boolean {
    const o = this.owner.get(cellKey(x, y));
    return o === undefined || o === machineId;
  }

  tryReserve(machineId: string, c: Cell): boolean {
    const k = cellKey(c.x, c.y);
    const o = this.owner.get(k);
    if (o !== undefined && o !== machineId) return false;
    this.owner.set(k, machineId);
    let set = this.held.get(machineId);
    if (!set) this.held.set(machineId, (set = new Set()));
    set.add(k);
    return true;
  }

  release(machineId: string, c: Cell): void {
    const k = cellKey(c.x, c.y);
    if (this.owner.get(k) === machineId) this.owner.delete(k);
    this.held.get(machineId)?.delete(k);
  }

  /** Release everything except the given cell. */
  releaseAllExcept(machineId: string, keep: Cell | null): void {
    const set = this.held.get(machineId);
    if (!set) return;
    const keepK = keep ? cellKey(keep.x, keep.y) : -1;
    for (const k of [...set]) {
      if (k === keepK) continue;
      if (this.owner.get(k) === machineId) this.owner.delete(k);
      set.delete(k);
    }
  }

  heldBy(machineId: string): number[] {
    return [...(this.held.get(machineId) ?? [])];
  }

  corridorOf(c: Cell): CorridorState | undefined {
    const k = cellKey(c.x, c.y);
    return this.corridors.find((s) => s.index.has(k));
  }

  /**
   * Ask to move from `from` into `to`. Returns false if a corridor lock forbids
   * entering (opposite traffic inside, or fairness says the other side goes).
   * `stuck` names occupants that won't move on their own (broken, held, no route): they
   * don't hold the direction, or nobody could ever come in to clear the way for them.
   * Cell reservations still keep everyone apart.
   */
  corridorAllows(machineId: string, from: Cell, to: Cell, path: readonly Cell[], pathIndex: number, tick: number, stuck?: (id: string) => boolean): boolean {
    const target = this.corridorOf(to);
    if (!target) return true;
    const current = this.corridorOf(from);
    if (current === target || target.occupants.has(machineId)) return true; // already inside, or claimed from the mouth

    // Direction: look ahead along the path for the next corridor cell after `to`.
    const iTo = target.index.get(cellKey(to.x, to.y))!;
    let dir = 0;
    for (let i = pathIndex + 1; i < path.length && i < pathIndex + 6; i++) {
      const c = path[i]!;
      const j = target.index.get(cellKey(c.x, c.y));
      if (j !== undefined && j !== iTo) {
        dir = Math.sign(j - iTo);
        break;
      }
      if (j === undefined) break;
    }
    if (dir === 0) dir = iTo === 0 ? 1 : -1; // entering at an end heading inwards

    const fresh = (e: { since: number; lastAsk: number } | undefined) => (e && e.lastAsk >= tick - 3 ? e : undefined);
    const prev = fresh(target.waiting.get(dir));
    const mineEntry = { since: prev?.since ?? tick, lastAsk: tick };
    target.waiting.set(dir, mineEntry);
    const other = fresh(target.waiting.get(-dir));
    const occupied = [...target.occupants].some((id) => !stuck?.(id));
    if (occupied && target.direction !== dir) return false;
    // Fairness: if the other side has waited 15 s longer, stop feeding this direction.
    if (occupied && other && other.since + 150 < mineEntry.since) return false;
    // Corridor is free but the other side was waiting first: let them go.
    if (!occupied && other && other.since < mineEntry.since) return false;
    target.direction = dir;
    target.occupants.add(machineId);
    target.waiting.delete(dir);
    return true;
  }

  /**
   * A look ahead, with no side effects: could this machine drive into `to` (a corridor cell, or
   * outside one) right now, as far as the direction lock goes? Fairness isn't checked: this is
   * only for slowing down in time, never for taking the corridor.
   */
  corridorOpen(machineId: string, to: Cell, path: readonly Cell[], index: number, stuck?: (id: string) => boolean): boolean {
    const target = this.corridorOf(to);
    if (!target || target.occupants.has(machineId)) return true;
    const iTo = target.index.get(cellKey(to.x, to.y))!;
    let dir = 0;
    for (let i = index + 1; i < path.length && i < index + 6; i++) {
      const c = path[i]!;
      const j = target.index.get(cellKey(c.x, c.y));
      if (j === undefined) break;
      if (j !== iTo) {
        dir = Math.sign(j - iTo);
        break;
      }
    }
    if (dir === 0) dir = iTo === 0 ? 1 : -1;
    const occupied = [...target.occupants].some((id) => !stuck?.(id));
    return !occupied || target.direction === dir;
  }

  /** Call when a machine's committed cells change; frees corridors it left. */
  updateCorridorOccupancy(machineId: string): void {
    const held = this.held.get(machineId) ?? new Set<number>();
    for (const s of this.corridors) {
      if (!s.occupants.has(machineId)) continue;
      let inside = false;
      for (const k of held) if (s.index.has(k) || s.mouths.has(k)) inside = true;
      if (!inside) {
        s.occupants.delete(machineId);
        if (s.occupants.size === 0) s.direction = 0;
      }
    }
  }

  clearMachine(machineId: string): void {
    this.releaseAllExcept(machineId, null);
    for (const s of this.corridors) {
      s.occupants.delete(machineId);
      if (s.occupants.size === 0) s.direction = 0;
    }
  }

  corridorStates(tick: number): ReadonlyArray<{ id: string; direction: number; occupants: number; waitingEnds: number[] }> {
    return this.corridors.map((s) => ({
      id: s.def.id,
      direction: s.direction,
      occupants: s.occupants.size,
      waitingEnds: [...s.waiting].filter(([, e]) => e.lastAsk >= tick - 3).map(([d]) => d),
    }));
  }
}
