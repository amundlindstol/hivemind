import { describe, expect, it } from "vitest";
import { planOffline } from "../src/ai/offlinePlanner";
import { BUDGET, budgetUsed, CHALLENGE_PROMPT, CHALLENGE_SEED, dueRepairs, REPAIR_AFTER_TICKS, scoreChallenge } from "../src/sim/challenge";
import { forecast, playForward } from "../src/sim/fork";
import { Simulation } from "../src/sim/simulation";
import { DT, type TimedCommand } from "../src/sim/types";

describe("challenge", () => {
  it("counts the sabotage budget from the command log", () => {
    const log: TimedCommand[] = [
      { tick: 5, command: { type: "spawnPerson", cell: { x: 1, y: 1 } } },
      { tick: 9, command: { type: "spawnPerson", cell: { x: 2, y: 1 } } },
      { tick: 12, command: { type: "breakMachine", machineId: "T1" } },
      { tick: 13, command: { type: "removePeople" } },
    ];
    expect(budgetUsed(log)).toEqual({ spawnPerson: 2, placeDebris: 0, breakMachine: 1 });
    expect(budgetUsed([{ type: "placeDebris", cell: { x: 3, y: 3 } }]).placeDebris).toBe(1);
    expect(BUDGET.spawnPerson).toBeGreaterThan(0);
  });

  it("repairs a sabotaged machine a minute after its last breakdown", () => {
    const log: TimedCommand[] = [{ tick: 100, command: { type: "breakMachine", machineId: "T2" } }];
    expect(dueRepairs(log, new Set(["T2"]), 100 + REPAIR_AFTER_TICKS - 1)).toEqual([]);
    expect(dueRepairs(log, new Set(["T2"]), 100 + REPAIR_AFTER_TICKS)).toEqual(["T2"]);
    expect(dueRepairs(log, new Set(["T3"]), 99999)).toEqual([]);
  });

  it("scores delay, disruption and incidents", () => {
    const m = { tonnesDelivered: 240, incidents: 0, estops: 3, decisions: 2, operatorCalls: 1, replans: 0, missionTicks: 0, nearMisses: 0, chargedKwh: 0, chargedPeakKwh: 0 };
    const s = scoreChallenge(m, 4000, 0, 300);
    expect(s.delaySeconds).toBe(100);
    expect(s.score).toBe(100 + 30 + 10 + 20);
    expect(scoreChallenge({ ...m, incidents: 1 }, 4000, 0, 300).score).toBe(s.score + 1000);
  });

  it("the undisturbed baseline is exact: no sabotage means no delay", () => {
    const sim = new Simulation({ seed: CHALLENGE_SEED });
    const { plan } = planOffline(CHALLENGE_PROMPT, sim);
    const base = forecast(CHALLENGE_SEED, [], 0, { label: "undisturbed", plan }, 12000);
    sim.enqueue({ type: "applyPlan", missionId: "C1", prompt: CHALLENGE_PROMPT, plan, source: "offline parser" });
    while (sim.mission?.doneTick == null) playForward(sim, 10);
    expect(sim.mission!.doneTick! * DT).toBeCloseTo(base.finishSeconds!, 6);
    expect(scoreChallenge(sim.metrics, sim.mission!.doneTick, 0, base.finishSeconds!).delaySeconds).toBe(0);
  });
});
