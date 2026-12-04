/**
 * Semantic plan validation. The schema guarantees the *shape* of a plan; this
 * guarantees it makes sense on this site right now. Errors are written to be
 * fed straight back to the LLM for a corrected attempt.
 */
import { findPath } from "../sim/pathfinding";
import { type Cell, Terrain, cellKey } from "../sim/grid";
import type { Simulation } from "../sim/simulation";
import type { MissionPlan, TaskSpec } from "./schema";

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export function validatePlan(plan: MissionPlan, sim: Simulation): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const byId = new Map<string, TaskSpec>();

  for (const t of plan.tasks) {
    if (byId.has(t.id)) errors.push(`Duplicate task id "${t.id}".`);
    byId.set(t.id, t);
  }
  for (const t of plan.tasks) {
    for (const d of t.dependsOn) {
      if (d === t.id) errors.push(`Task "${t.id}" depends on itself.`);
      else if (!byId.has(d)) errors.push(`Task "${t.id}" depends on unknown task "${d}".`);
    }
  }
  const cycle = findCycle(plan.tasks);
  if (cycle) errors.push(`Dependency cycle: ${cycle.join(" -> ")}.`);

  const noGo = new Set<number>();
  for (const zid of plan.noGoZones) {
    const z = sim.site.zones.find((zz) => zz.id === zid);
    if (!z) {
      errors.push(`Unknown no-go zone "${zid}".`);
      continue;
    }
    for (let y = z.rect.y0; y <= z.rect.y1; y++) for (let x = z.rect.x0; x <= z.rect.x1; x++) noGo.add(cellKey(x, y));
  }
  const inNoGo = (c: Cell) => noGo.has(cellKey(c.x, c.y));

  const working = sim.machines.filter((m) => !m.broken);
  const trucks = working.filter((m) => m.kind === "truck").length;
  const loaders = working.filter((m) => m.kind === "loader" || m.kind === "excavator").length;
  const excavators = working.filter((m) => m.kind === "excavator").length;
  const drones = working.filter((m) => m.kind === "drone").length;

  // Tonnes requested per pile across all haul tasks.
  const perPile = new Map<string, number>();

  for (const t of plan.tasks) {
    switch (t.kind) {
      case "haul": {
        const pile = sim.pile(t.from);
        const dump = sim.dump(t.to);
        if (!pile) {
          errors.push(`Task "${t.id}": unknown pile "${t.from}".`);
          break;
        }
        if (!dump) {
          errors.push(`Task "${t.id}": unknown destination "${t.to}".`);
          break;
        }
        if (pile.tonnes <= 0.01) errors.push(`Task "${t.id}": pile ${t.from} is empty.`);
        perPile.set(t.from, (perPile.get(t.from) ?? 0) + t.tonnes);
        if (!dump.def.accepts.includes(pile.def.material)) {
          const ok = sim.dumps.filter((d) => d.def.accepts.includes(pile.def.material)).map((d) => d.def.id);
          errors.push(`Task "${t.id}": ${dump.def.name} does not accept ${pile.def.material}. Use one of: ${ok.join(", ")}.`);
        }
        if (trucks === 0) errors.push(`Task "${t.id}": no working trucks available.`);
        else if (t.maxTrucks > trucks) warnings.push(`Task "${t.id}": maxTrucks ${t.maxTrucks} > ${trucks} working trucks; capped in practice.`);
        if (loaders === 0) errors.push(`Task "${t.id}": no loader or excavator available to load trucks.`);
        if (inNoGo(pile.def.truckSpot) || inNoGo(pile.def.loaderSpot)) errors.push(`Task "${t.id}": pile ${t.from} is inside a no-go zone.`);
        if (inNoGo(dump.def.dumpSpot)) errors.push(`Task "${t.id}": ${dump.def.name} is inside a no-go zone.`);
        const cleared = clearedBefore(t, byId, sim);
        if (!routeExists(sim, pile.def.truckSpot, dump.def.dumpSpot, noGo, cleared)) {
          errors.push(
            `Task "${t.id}": no route from pile ${t.from} to ${dump.def.name} with the current blockages and no-go zones. ` +
              `Remove a no-go zone or add a clear task this one depends on.`,
          );
        }
        break;
      }
      case "clear": {
        const target = sim.clearTarget(t.target);
        if (!target) errors.push(`Task "${t.id}": unknown clear target "${t.target}".`);
        else if (target.cleared) errors.push(`Task "${t.id}": ${target.def.name} is already cleared.`);
        else if (inNoGo(target.def.workSpot)) errors.push(`Task "${t.id}": the work spot for ${t.target} is inside a no-go zone.`);
        if (excavators === 0) errors.push(`Task "${t.id}": no working excavator to clear with.`);
        break;
      }
      case "survey": {
        if (drones === 0) errors.push(`Task "${t.id}": no working drone for a survey.`);
        break;
      }
      case "park": {
        if (plan.noGoZones.includes("depot")) errors.push(`Task "${t.id}": cannot park while the depot is a no-go zone.`);
        const others = plan.tasks.filter((o) => o.id !== t.id && o.kind !== "park").map((o) => o.id);
        const missing = others.filter((o) => !dependsTransitively(t, o, byId));
        if (missing.length) warnings.push(`Task "${t.id}" does not wait for ${missing.join(", ")}; machines will park when everything else is finished anyway.`);
        break;
      }
    }
  }
  for (const [pid, tonnes] of perPile) {
    const pile = sim.pile(pid);
    if (pile && tonnes > pile.tonnes + 0.01) {
      errors.push(`Pile ${pid} has only ${pile.tonnes.toFixed(0)} t left, but the plan asks for ${tonnes.toFixed(0)} t from it.`);
    }
  }
  if (plan.tasks.filter((t) => t.kind === "park").length > 1) errors.push("Use at most one park task.");

  return { ok: errors.length === 0, errors, warnings };
}

function findCycle(tasks: TaskSpec[]): string[] | null {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const d of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(d)) continue;
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const t of tasks) {
    const c = visit(t.id);
    if (c) return c;
  }
  return null;
}

function dependsTransitively(t: TaskSpec, target: string, byId: Map<string, TaskSpec>, seen = new Set<string>()): boolean {
  for (const d of t.dependsOn) {
    if (d === target) return true;
    if (seen.has(d)) continue;
    seen.add(d);
    const dt = byId.get(d);
    if (dt && dependsTransitively(dt, target, byId, seen)) return true;
  }
  return false;
}

/** Clear targets guaranteed to be cleared before task `t` starts. */
function clearedBefore(t: TaskSpec, byId: Map<string, TaskSpec>, sim: Simulation): Set<number> {
  const out = new Set<number>();
  for (const [id, other] of byId) {
    if (other.kind !== "clear" || !dependsTransitively(t, id, byId)) continue;
    const target = sim.clearTarget(other.target);
    if (target) for (const c of target.def.cells) out.add(cellKey(c.x, c.y));
  }
  return out;
}

function routeExists(sim: Simulation, a: Cell, b: Cell, noGo: Set<number>, cleared: Set<number>): boolean {
  // Plan on the fleet's map, with blockages that earlier clear tasks will remove opened up.
  const map = sim.world.known.clone();
  for (const k of cleared) map.set(k % 4096, Math.floor(k / 4096), Terrain.Road);
  return !!findPath(map, a, b, {
    isBlocked: (x, y) => {
      const k = cellKey(x, y);
      return (sim.world.debrisCells.has(k) && !cleared.has(k)) || noGo.has(k);
    },
  });
}
