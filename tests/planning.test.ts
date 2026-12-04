import { describe, expect, it } from "vitest";
import { planOffline } from "../src/ai/offlinePlanner";
import { type MissionPlan, makePlanSchema } from "../src/ai/schema";
import { validatePlan } from "../src/ai/validator";
import { Simulation } from "../src/sim/simulation";

const sim = new Simulation({ seed: 1 });
const schema = makePlanSchema(sim.site, sim.openClearTargetIds());

const base = (tasks: MissionPlan["tasks"], noGoZones: string[] = []): MissionPlan => ({ summary: "t", tasks, noGoZones, notes: "" });

describe("offline planner", () => {
  it("parses a sequenced haul + park", () => {
    const { plan } = planOffline("Haul 150 t of gravel from pile A to the crusher, then park.", sim);
    expect(plan.tasks.map((t) => t.kind)).toEqual(["haul", "park"]);
    const haul = plan.tasks[0]!;
    expect(haul).toMatchObject({ from: "A", to: "crusher", tonnes: 150 });
    expect(plan.tasks[1]!.dependsOn).toEqual(["haul-a"]);
    expect(schema.Plan.safeParse(plan).success).toBe(true);
    expect(validatePlan(plan, sim).ok).toBe(true);
  });

  it("understands materials, no-go zones and truck counts", () => {
    const { plan } = planOffline("Move 60 t of sand to the spoil dump with two trucks and avoid the north road", sim);
    expect(plan.noGoZones).toEqual(["north-road"]);
    expect(plan.tasks[0]).toMatchObject({ kind: "haul", from: "B", to: "spoil", tonnes: 60, maxTrucks: 2 });
  });

  it("makes hauling wait for clearing when asked in sequence", () => {
    const { plan } = planOffline("Clear the rockfall, then haul 90 t gravel to the crusher", sim);
    const haul = plan.tasks.find((t) => t.kind === "haul")!;
    expect(haul.dependsOn).toContain("clear-north");
    expect(validatePlan(plan, sim).ok).toBe(true);
  });

  it("caps requests at what the pile holds", () => {
    const { plan } = planOffline("haul 9000 t of rock from pile C to the crusher", sim);
    expect(plan.tasks[0]).toMatchObject({ tonnes: 300 });
    expect(plan.notes).toMatch(/capped/);
  });

  it("never invents work for prompts it doesn't understand", () => {
    const { plan } = planOffline("hello there", sim);
    expect(plan.tasks).toEqual([]);
    expect(plan.notes.length).toBeGreaterThan(0);
  });

  it("names the site's materials when asked for one it doesn't have", () => {
    const { plan } = planOffline("Haul 100 t of granite to the crusher", sim);
    expect(plan.tasks).toEqual([]);
    expect(plan.notes).toMatch(/no granite.*gravel \(pile A\).*sand \(pile B\) and rock \(pile C\)/);
  });

  it("explains a 0 t request instead of planning it", () => {
    const { plan } = planOffline("haul 0 t of gravel to the crusher", sim);
    expect(plan.tasks).toEqual([]);
    expect(plan.notes).toBe("Nothing to haul from pile A: the request was for 0 t.");
  });

  it("parks on 'stop everything'", () => {
    const { plan } = planOffline("Stop everything", sim);
    expect(plan.tasks.map((t) => t.kind)).toEqual(["park"]);
  });

  it("reads 'all trucks' as a truck count, not a tonnage", () => {
    const { plan } = planOffline("send all trucks to haul gravel to the crusher", sim);
    expect(plan.tasks[0]).toMatchObject({ kind: "haul", tonnes: 120, maxTrucks: 4 });
  });

  it("understands 'stay off' and 'fly the drone'", () => {
    expect(planOffline("Haul gravel to the crusher but stay off the north road", sim).plan.noGoZones).toEqual(["north-road"]);
    expect(planOffline("fly the drone over the pit", sim).plan.tasks.map((t) => t.kind)).toEqual(["survey"]);
  });

  it("only explains a redirect when the user didn't name the right dump", () => {
    const { plan } = planOffline("haul 50 t gravel to the crusher and 50 t sand to spoil", sim);
    expect(plan.notes).not.toMatch(/doesn't take sand/);
  });

  it("explains why sand can't go to the crusher", () => {
    const { plan } = planOffline("haul 30 t of sand to the crusher", sim);
    expect(plan.tasks[0]).toMatchObject({ kind: "haul", to: "spoil" });
    expect(plan.notes).toMatch(/doesn't take sand/);
  });
});

describe("schema", () => {
  it("rejects ids that don't exist on the site", () => {
    const bad = base([{ id: "haul-z", kind: "haul", from: "Z", to: "crusher", tonnes: 10, priority: 3, maxTrucks: 1, dependsOn: [] }]);
    expect(schema.Plan.safeParse(bad).success).toBe(false);
  });
  it("rejects extra properties", () => {
    const bad = { ...base([{ id: "park", kind: "park", dependsOn: [] }]), extra: 1 };
    expect(schema.Plan.safeParse(bad).success).toBe(false);
  });
});

describe("validator", () => {
  it("rejects material the destination can't take", () => {
    const r = validatePlan(base([{ id: "h", kind: "haul", from: "B", to: "crusher", tonnes: 30, priority: 3, maxTrucks: 1, dependsOn: [] }]), sim);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/does not accept sand/);
  });

  it("detects dependency cycles and unknown deps", () => {
    const r = validatePlan(
      base([
        { id: "a", kind: "park", dependsOn: ["b"] },
        { id: "b", kind: "survey", zone: "pit", dependsOn: ["a", "nope"] },
      ]),
      sim,
    );
    expect(r.errors.join()).toMatch(/cycle/);
    expect(r.errors.join()).toMatch(/unknown task "nope"/);
  });

  it("rejects a haul with no route, and accepts it once clearing comes first", () => {
    const haul = { id: "h", kind: "haul" as const, from: "A", to: "crusher", tonnes: 30, priority: 3, maxTrucks: 1, dependsOn: [] as string[] };
    const blocked = validatePlan(base([haul], ["ramp"]), sim);
    expect(blocked.ok).toBe(false);
    expect(blocked.errors.join()).toMatch(/no route/);
    const fixed = validatePlan(
      base([{ id: "c", kind: "clear", target: "rockfall-north", dependsOn: [] }, { ...haul, dependsOn: ["c"] }], ["ramp"]),
      sim,
    );
    expect(fixed.errors).toEqual([]);
  });

  it("rejects over-committing a pile across tasks", () => {
    const r = validatePlan(
      base([
        { id: "h1", kind: "haul", from: "C", to: "crusher", tonnes: 200, priority: 3, maxTrucks: 1, dependsOn: [] },
        { id: "h2", kind: "haul", from: "C", to: "spoil", tonnes: 200, priority: 3, maxTrucks: 1, dependsOn: [] },
      ]),
      sim,
    );
    expect(r.errors.join()).toMatch(/only 300 t left/);
  });
});
