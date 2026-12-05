import { describe, expect, it } from "vitest";
import { buildBrief } from "../src/ai/brief";
import { planOffline } from "../src/ai/offlinePlanner";
import { plannerSystemPrompt } from "../src/ai/plannerPrompt";
import { validatePlan } from "../src/ai/validator";
import { makeRecording, parseRecording } from "../src/recording";
import { fingerprint } from "../src/sim/fingerprint";
import { rebuild } from "../src/sim/fork";
import { runHeadless, runUntilMissionDone } from "../src/sim/headless";
import { SITE_IDS, buildSite } from "../src/sim/site";
import { Simulation } from "../src/sim/simulation";

describe("sites", () => {
  it("every site's landmarks are reachable on its own grid", () => {
    for (const id of SITE_IDS) {
      const s = buildSite(id);
      const g = s.grid;
      const spots = [
        ...s.piles.flatMap((p) => [p.loaderSpot, p.truckSpot, ...p.altTruckSpots]),
        ...s.dumps.map((d) => d.dumpSpot),
        ...s.parking,
        ...s.fuelBay,
        s.serviceBay,
        ...s.clearTargets.map((c) => c.workSpot),
      ];
      for (const c of spots) expect(g.passable(c.x, c.y), `${id} ${c.x},${c.y}`).toBe(true);
      for (const p of s.waterRoute) expect(g.passable(Math.floor(p.x), Math.floor(p.y)), `${id} water ${p.x},${p.y}`).toBe(true);
      for (const k of s.corridors) for (const c of k.cells) expect(g.passable(c.x, c.y)).toBe(true);
    }
  });

  it("the mine has two one-lane ramps and the same fleet", () => {
    const quarry = new Simulation({ seed: 3 });
    const mine = new Simulation({ seed: 3, site: "mine" });
    expect(mine.site.id).toBe("mine");
    expect(mine.site.corridors).toHaveLength(2);
    expect(mine.machines.map((m) => m.id)).toEqual(quarry.machines.map((m) => m.id));
    expect(fingerprint(mine)).not.toBe(fingerprint(quarry));
  });

  it("runs a mission on the mine through both ramps", () => {
    const sim = new Simulation({ seed: 7, site: "mine" });
    const prompt = "Haul 120 t of gravel from pile A to the crusher and 120 t of sand from pile B to the spoil dump, then park.";
    const { plan } = planOffline(prompt, sim);
    expect(validatePlan(plan, sim).ok).toBe(true);
    sim.enqueue({ type: "applyPlan", missionId: "m1", prompt, plan, source: "offline" });
    const used: Set<string> = new Set();
    runUntilMissionDone(sim, 20 * 60 * 10, {
      onTick: (s) => {
        for (const m of s.machines) {
          const c = s.traffic.corridorOf(m.cell);
          if (c) used.add(c.def.id);
        }
      },
    });
    expect(sim.mission?.doneTick).not.toBeNull();
    expect(sim.metrics.tonnesDelivered).toBeGreaterThanOrEqual(240);
    expect(sim.metrics.incidents).toBe(0);
    expect([...used].sort()).toEqual(["east-ramp", "west-ramp"]);
  });

  it("the offline planner knows the mine's zones and its rockfall", () => {
    const sim = new Simulation({ seed: 1, site: "mine" });
    const { plan } = planOffline("Clear the rockfall, then haul 60 t of gravel from pile A to the crusher, avoid the west ramp", sim);
    expect(plan.noGoZones).toEqual(["west-ramp"]);
    expect(plan.tasks.some((t) => t.kind === "clear" && t.target === "rockfall-main")).toBe(true);
    // A quarry-only zone is not offered on the mine.
    expect(planOffline("Haul 30 t of gravel from pile A to the crusher, avoid the north road", sim).plan.noGoZones).toEqual([]);
  });

  it("the planner prompt gets fixed facts by layout id, not free text", () => {
    const sim = new Simulation({ seed: 1, site: "mine" });
    const brief = buildBrief(sim);
    expect(brief.layout).toBe("mine");
    expect(plannerSystemPrompt(brief)).toMatch(/two one-lane ramps/);
    expect(plannerSystemPrompt({ ...brief, layout: undefined })).toMatch(/north road/);
  });

  it("recordings carry the site, and rebuild on it exactly", () => {
    const sim = new Simulation({ seed: 5, site: "mine" });
    const prompt = "Haul 60 t of gravel from pile A to the crusher.";
    sim.enqueue({ type: "applyPlan", missionId: "m1", prompt, plan: planOffline(prompt, sim).plan, source: "offline" });
    for (let i = 0; i < 1500; i++) sim.step();
    const rec = parseRecording(JSON.parse(JSON.stringify(makeRecording(sim))));
    expect(rec.site).toBe("mine");
    expect(fingerprint(rebuild(rec.seed, rec.commands, rec.endTick, rec.site))).toBe(rec.endHash);
    expect(() => parseRecording({ ...rec, site: "moon" })).toThrow(/Unknown site/);
  });
});

describe("clearing debris", () => {
  it("moves the excavator's work spot when more debris turns up on it", () => {
    const sim = new Simulation({ seed: 2, site: "mine" });
    const prompt = "Haul 120 t of gravel from pile A to the crusher, then park.";
    sim.enqueue({ type: "applyPlan", missionId: "m1", prompt, plan: planOffline(prompt, sim).plan, source: "offline" });
    // Debris on pile A's truck spot: the fleet asks the excavator to clear it.
    sim.enqueue({ type: "placeDebris", cell: { x: 11, y: 10 } });
    let dropped = false;
    for (let i = 0; i < 12000 && sim.mission?.doneTick == null; i++) {
      runHeadless(sim, 1);
      const t = sim.clearTargets.find((c) => c.dynamic);
      if (t && !dropped) {
        // A second rock lands right where the excavator was going to stand.
        dropped = true;
        sim.enqueue({ type: "placeDebris", cell: { ...t.def.workSpot } });
      }
    }
    expect(dropped).toBe(true);
    expect(sim.events.some((e) => /can't reach the work spot/.test(e.text))).toBe(true);
    expect(sim.clearTargets.find((c) => c.dynamic)?.cleared).toBe(true);
    expect(sim.mission?.doneTick).not.toBeNull();
  });
});
