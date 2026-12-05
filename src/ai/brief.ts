/**
 * A compact, validated description of the site sent to the planner. The
 * browser builds it from the simulation; the server validates it with zod and
 * builds the prompt itself, so the public API can't be used as a free
 * general-purpose LLM proxy.
 */
import { z } from "zod";
import type { Simulation } from "../sim/simulation";
import { SITE_IDS } from "../sim/site";

const Id = z.string().max(40);
const Short = z.string().max(120);

export const SiteBriefSchema = z.object({
  site: Short,
  /** Which demo layout, so the server can add its fixed site facts (absent: the quarry). */
  layout: z.enum(SITE_IDS as [string, ...string[]]).optional(),
  piles: z.array(z.object({ id: Id, name: Short, material: Id, tonnes: z.number().min(0).max(100000) })).max(10),
  dumps: z.array(z.object({ id: Id, name: Short, accepts: z.array(Id).max(5) })).max(10),
  zones: z.array(z.object({ id: Id, name: Short })).max(20),
  clearTargets: z.array(z.object({ id: Id, name: Short })).max(20),
  fleet: z.array(z.object({ id: Id, kind: Id, status: Short })).max(20),
  activeMission: z.string().max(400).nullable(),
  knownHazards: z.array(Short).max(20),
});
export type SiteBrief = z.infer<typeof SiteBriefSchema>;

export const PlanRequestSchema = z.object({
  prompt: z.string().min(1).max(600),
  brief: SiteBriefSchema,
  /** Validator feedback from a previous attempt, for self-correction. */
  feedback: z
    .object({
      previousPlan: z.string().max(6000),
      errors: z.array(z.string().max(400)).max(12),
    })
    .nullable(),
});
export type PlanRequest = z.infer<typeof PlanRequestSchema>;

export function buildBrief(sim: Simulation): SiteBrief {
  const hazards: string[] = [];
  for (const t of sim.world.tracks) {
    if (t.cls === "person" && sim.tick - t.lastTick < 30) hazards.push(`person near (${t.pos.x.toFixed(0)},${t.pos.y.toFixed(0)})`);
  }
  for (const [k] of sim.world.debrisCells) hazards.push(`debris at (${k % 4096},${Math.floor(k / 4096)})`);
  return {
    site: sim.site.name,
    layout: sim.site.id,
    piles: sim.piles.map((p) => ({ id: p.def.id, name: p.def.name, material: p.def.material, tonnes: Math.round(p.tonnes) })),
    dumps: sim.dumps.map((d) => ({ id: d.def.id, name: d.def.name, accepts: [...d.def.accepts] })),
    zones: sim.site.zones.map((z) => ({ id: z.id, name: z.name })),
    clearTargets: sim.clearTargets.filter((t) => !t.cleared).map((t) => ({ id: t.def.id, name: t.def.name })),
    fleet: sim.machines.map((m) => ({
      id: m.id,
      kind: m.kind,
      status: m.broken ? "broken" : m.job ? `busy (${m.job.type})` : "available",
    })),
    activeMission: sim.missionActive() ? sim.mission!.plan.summary : null,
    knownHazards: hazards.slice(0, 20),
  };
}
