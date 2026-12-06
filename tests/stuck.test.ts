import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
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
  });
});

describe("a machine boxed in on the one-lane ramp", () => {
  it("doesn't keep out the excavator coming to free it (recorded challenge run)", () => {
    // A player's challenge run: T1 broken on the ramp, rocks above and below it, two people,
    // and the operator answering "wait". The ramp's direction lock used to keep X1 out for good.
    const rec = JSON.parse(readFileSync(new URL("./fixtures/challenge-ramp-trap.json", import.meta.url), "utf8")) as { seed: number; commands: TimedCommand[] };
    const sim = new Simulation({ seed: rec.seed });
    let i = 0;
    while (sim.tick < 9000 && sim.mission?.doneTick == null) {
      while (i < rec.commands.length && rec.commands[i]!.tick === sim.tick) sim.enqueue(rec.commands[i++]!.command);
      sim.step();
    }
    expect(sim.metrics.tonnesDelivered).toBe(240);
    expect(sim.mission?.doneTick).not.toBeNull();
    expect(sim.metrics.incidents).toBe(0);
  });
});
