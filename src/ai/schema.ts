/**
 * The typed contract between the "System 2" mission planner (LLM or offline
 * parser) and the deterministic fleet. Ids are constrained to enums built from
 * the actual site, so a structurally valid plan can only reference real things.
 * Semantic checks (capacity, reachability, cycles...) live in validator.ts.
 */
import { z } from "zod";
import type { SiteDef } from "../sim/site";

export const TASK_KINDS = ["haul", "clear", "survey", "park"] as const;

const nonEmpty = (ids: string[], fallback: string): [string, ...string[]] =>
  ids.length > 0 ? (ids as [string, ...string[]]) : [fallback];

export function makePlanSchema(site: SiteDef, extraClearTargets: string[] = []) {
  const PileId = z.enum(nonEmpty(site.piles.map((p) => p.id), "none"));
  const DumpId = z.enum(nonEmpty(site.dumps.map((d) => d.id), "none"));
  const ZoneId = z.enum(nonEmpty(site.zones.map((z) => z.id), "none"));
  const ClearId = z.enum(nonEmpty([...site.clearTargets.map((c) => c.id), ...extraClearTargets], "none"));
  const TaskId = z.string().regex(/^[a-z0-9-]{1,32}$/, "lowercase id like 'haul-a'");
  const deps = z.array(TaskId).max(8).describe("ids of tasks that must finish before this one starts");

  const Haul = z
    .object({
      id: TaskId,
      kind: z.literal("haul"),
      from: PileId.describe("pile to load from"),
      to: DumpId.describe("where to tip the material"),
      tonnes: z.number().positive().max(5000).describe("total tonnes to move"),
      priority: z.number().int().min(1).max(5).describe("5 = most urgent"),
      maxTrucks: z.number().int().min(1).max(8).describe("cap on trucks working this task"),
      dependsOn: deps,
    })
    .strict();
  const Clear = z
    .object({
      id: TaskId,
      kind: z.literal("clear"),
      target: ClearId.describe("blockage for the excavator to clear"),
      dependsOn: deps,
    })
    .strict();
  const Survey = z
    .object({
      id: TaskId,
      kind: z.literal("survey"),
      zone: ZoneId.describe("zone for the drone to sweep"),
      dependsOn: deps,
    })
    .strict();
  const Park = z
    .object({
      id: TaskId,
      kind: z.literal("park"),
      dependsOn: deps,
    })
    .strict();

  const Task = z.discriminatedUnion("kind", [Haul, Clear, Survey, Park]);

  const Plan = z
    .object({
      summary: z.string().min(1).max(280).describe("one-sentence description of the mission"),
      tasks: z.array(Task).min(1).max(12),
      noGoZones: z.array(ZoneId).max(6).describe("zones no machine may enter"),
      notes: z.string().max(400).describe("assumptions or caveats for the operator"),
    })
    .strict();

  return { Plan, Task, Haul, Clear, Survey, Park, PileId, DumpId, ZoneId, ClearId };
}

export type PlanSchemas = ReturnType<typeof makePlanSchema>;

// Static TS types (ids widen to string; the zod schema narrows them at runtime).
export interface HaulTask {
  id: string;
  kind: "haul";
  from: string;
  to: string;
  tonnes: number;
  priority: number;
  maxTrucks: number;
  dependsOn: string[];
}
export interface ClearTask {
  id: string;
  kind: "clear";
  target: string;
  dependsOn: string[];
}
export interface SurveyTask {
  id: string;
  kind: "survey";
  zone: string;
  dependsOn: string[];
}
export interface ParkTask {
  id: string;
  kind: "park";
  dependsOn: string[];
}
export type TaskSpec = HaulTask | ClearTask | SurveyTask | ParkTask;

export interface MissionPlan {
  summary: string;
  tasks: TaskSpec[];
  noGoZones: string[];
  notes: string;
}
