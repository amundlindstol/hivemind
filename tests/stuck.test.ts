import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decideByRules } from "../src/ai/providers/rules";
import { dueRepairs } from "../src/sim/challenge";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import type { TimedCommand } from "../src/sim/types";

function replay(file: string, until: number): Simulation {
  const rec = JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8")) as { seed: number; site?: string; commands: TimedCommand[] };
  const sim = new Simulation({ seed: rec.seed, site: rec.site as never });
  let i = 0;
  while (sim.tick < until) {
    while (i < rec.commands.length && rec.commands[i]!.tick === sim.tick) sim.enqueue(rec.commands[i++]!.command);
    sim.step();
  }
  return sim;
}

describe("when the mission is done", () => {
  it("every machine goes home, even without a park step (recorded run)", () => {
    // "Survey the pit, then haul 3 loads ... Avoid the main road." has no "then park": the loader
    // used to wait at the pile for trucks that would never come, and the drone patrolled forever.
    const sim = replay("mission-end-loader.json", 9000);
    expect(sim.mission?.doneTick).not.toBeNull();
    for (const m of sim.machines) expect(`${m.id} ${m.state}`).toBe(`${m.id} parked`);
  }, 20_000);
});

describe("a machine boxed in on the one-lane ramp", () => {
  it("doesn't keep out the excavator coming to free it (recorded challenge run)", () => {
    // A player's challenge run: T1 broken on the ramp, rocks above and below it, two people,
    // and the operator answering "wait". The ramp's direction lock used to keep X1 out for good.
    // The player's sabotage replays at its recorded ticks; answers and repairs come live, as in
    // the app's challenge (rule engine, the site operator after 5 s, maintenance), so the test
    // doesn't depend on the exact moment each question was asked in the recording.
    const rec = JSON.parse(readFileSync(new URL("./fixtures/challenge-ramp-trap.json", import.meta.url), "utf8")) as { seed: number; commands: TimedCommand[] };
    const sabotage = rec.commands.filter((c) => c.command.type !== "resolveDecision" && c.command.type !== "repairMachine");
    const sim = new Simulation({ seed: rec.seed });
    let i = 0;
    while (sim.tick < 9000 && sim.mission?.doneTick == null) {
      while (i < sabotage.length && sabotage[i]!.tick === sim.tick) sim.enqueue(sabotage[i++]!.command);
      const broken = new Set(sim.machines.filter((m) => m.broken).map((m) => m.id));
      for (const id of dueRepairs(sim.recorded, broken, sim.tick)) sim.enqueue({ type: "repairMachine", machineId: id });
      for (const req of sim.operatorRequests()) {
        if (sim.tick - req.tick < 50) continue;
        const rules = decideByRules(req);
        const choice = rules.choice !== "request_operator" ? rules.choice : (req.options.find((o) => o !== "request_operator" && o !== "wait") ?? req.options[0]!);
        sim.enqueue({ type: "resolveDecision", result: { requestId: req.id, choice, confidence: 1, rationale: "Site operator.", provider: "operator", latencyMs: 0 } });
      }
      runHeadless(sim, 1, { operatorDelayTicks: null });
    }
    expect(sim.metrics.tonnesDelivered).toBe(240);
    expect(sim.mission?.doneTick).not.toBeNull();
    expect(sim.metrics.incidents).toBe(0);
  }, 20_000);
});
