/**
 * Prompt and output schema for the "System 2" mission planner LLM.
 *
 * The LLM-facing schema is deliberately permissive (plain strings/numbers,
 * ids constrained to site enums) so it maps cleanly onto structured outputs.
 * Ranges and cross-references are enforced afterwards by the strict schema
 * and the semantic validator, whose error messages are fed back for repair.
 */
import { z } from "zod";
import type { SiteBrief } from "./brief";

const enumOf = (ids: string[]) => z.enum((ids.length ? ids : ["none"]) as [string, ...string[]]);

export function makeLlmPlanSchema(brief: SiteBrief) {
  const PileId = enumOf(brief.piles.map((p) => p.id));
  const DumpId = enumOf(brief.dumps.map((d) => d.id));
  const ZoneId = enumOf(brief.zones.map((z) => z.id));
  const ClearId = enumOf(brief.clearTargets.map((c) => c.id));
  const deps = z.array(z.string()).describe("ids of tasks that must be done before this task starts");
  const Task = z.discriminatedUnion("kind", [
    z.object({
      id: z.string().describe("short lowercase id, e.g. haul-a"),
      kind: z.literal("haul"),
      from: PileId,
      to: DumpId,
      tonnes: z.number().describe("total tonnes to move"),
      priority: z.number().describe("1 (low) to 5 (urgent)"),
      maxTrucks: z.number().describe("how many trucks may work this task at once, 1-8"),
      dependsOn: deps,
    }),
    z.object({ id: z.string(), kind: z.literal("clear"), target: ClearId, dependsOn: deps }),
    z.object({ id: z.string(), kind: z.literal("survey"), zone: ZoneId, dependsOn: deps }),
    z.object({ id: z.string(), kind: z.literal("park"), dependsOn: deps }),
  ]);
  return z.object({
    summary: z.string().describe("one sentence describing the mission for the operator"),
    tasks: z.array(Task),
    noGoZones: z.array(ZoneId),
    notes: z.string().describe("assumptions, or what you could not do and why; empty if none"),
  });
}

/** Fixed layout facts, chosen by id: the browser can't put free text in the prompt. */
const SITE_FACTS = {
  quarry:
    "- The pit holds piles A and B. Trucks leave the pit by the one-lane ramp, or by the north road once the rockfall on it is cleared (clearing opens a second route and reduces queuing on the ramp).",
  mine: "- All three piles are on the pit floor, A in the west, C in the middle, B in the east. Trucks leave the pit by one of two one-lane ramps (west and east) to the main road. The crusher is east, reached by the crusher road; the spoil dump is west.\n- A rockfall on the main road between the ramps cuts the direct way from the west ramp to the crusher until it is cleared; until then crusher loads use the east ramp, which queues.",
} as const;

export function plannerSystemPrompt(brief: SiteBrief): string {
  const piles = brief.piles.map((p) => `- ${p.id}: ${p.name}, ${p.material}, ${p.tonnes} t left`).join("\n");
  const dumps = brief.dumps.map((d) => `- ${d.id}: ${d.name}, accepts ${d.accepts.join(", ")}`).join("\n");
  const zones = brief.zones.map((z) => `- ${z.id}: ${z.name}`).join("\n");
  const clears = brief.clearTargets.length ? brief.clearTargets.map((c) => `- ${c.id}: ${c.name}`).join("\n") : "- (none)";
  const fleet = brief.fleet.map((m) => `- ${m.id} (${m.kind}): ${m.status}`).join("\n");
  return `You are the mission planner for an autonomous quarry. You turn an operator's request into a typed mission plan for a fleet of autonomous machines. You never drive machines yourself: a deterministic fleet controller allocates work, plans paths, manages traffic and enforces safety. Your plan is validated before it runs; invalid plans are rejected with error messages.

Site: ${brief.site}

Piles (material sources):
${piles}

Destinations:
${dumps}

Zones (usable as no-go zones or survey areas):
${zones}

Blockages the excavator can clear:
${clears}

Fleet:
${fleet}

Known hazards: ${brief.knownHazards.length ? brief.knownHazards.join("; ") : "none"}
Current mission: ${brief.activeMission ?? "none"} (a new plan replaces it).

Site facts:
${SITE_FACTS[brief.layout === "mine" ? "mine" : "quarry"]}
- Haul trucks carry 30 t per trip. Loaders load trucks at the piles; the excavator clears blockages (digging the rock into a truck, which takes it to the spoil dump, so a clear task borrows one truck at a time) and can load if no loader is free.
- The survey drone sweeps a zone and keeps the shared map fresh.

Planning rules:
- Only use ids listed above. Only move material to a destination that accepts it.
- Never ask for more tonnes than a pile has (across all tasks from that pile).
- Use dependsOn for ordering ("then", "after", "once"). Tasks without dependencies run in parallel.
- Add a park task only if the operator asks to park, finish, end the shift or similar; it should depend on all other tasks.
- If a no-go zone would cut every route for a haul, add a clear task the haul depends on, or explain in notes.
- If the request is unsafe, impossible or unclear, do the closest safe thing and say so in notes. Never invent machines, piles or places.
- Keep ids short, lowercase, unique (e.g. "clear-north", "haul-a", "park").`;
}

export function plannerUserMessage(prompt: string, feedback: { previousPlan: string; errors: string[] } | null): string {
  if (!feedback) return `Operator request: ${prompt}`;
  return `Operator request: ${prompt}

Your previous plan was rejected by the validator:
${feedback.previousPlan}

Errors:
${feedback.errors.map((e) => `- ${e}`).join("\n")}

Return a corrected plan.`;
}

export const DECISION_SYSTEM_PROMPT = `You are the fast decision module of an autonomous construction machine. You answer one typed question with one of the given options, a calibrated confidence between 0 and 1, and a one-sentence rationale.

Calibration matters more than decisiveness: when the situation is ambiguous or safety-relevant and the evidence is weak, give a LOW confidence (below 0.55) so the question goes to a remote human operator. A deterministic safety layer always keeps the machine stopped while a person is close, whatever you answer.`;
