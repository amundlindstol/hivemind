import { describe, expect, it } from "vitest";
import { fingerprint } from "../src/sim/fingerprint";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { makeRecording } from "../src/recording";
import { decodeRun, encodeRun } from "../src/share";
import { startMission } from "./helpers";

describe("shareable links", () => {
  it("round-trips a run through the URL hash and replays it exactly", async () => {
    const sim = new Simulation({ seed: 12 });
    startMission(sim, "Haul 120 t of gravel from pile A to the crusher, then park");
    runHeadless(sim, 200);
    sim.enqueue({ type: "spawnPerson", cell: { x: 12, y: 20 } });
    sim.enqueue({ type: "setDust", level: 0.4 });
    runHeadless(sim, 400);
    const rec = makeRecording(sim, "test");
    const hash = await encodeRun(rec);
    expect(hash.length).toBeLessThan(8000);
    const back = await decodeRun(`#${hash}`);
    expect(back).toEqual(rec);

    const replay = new Simulation({ seed: back!.seed });
    for (const { tick, command } of back!.commands) {
      runHeadless(replay, tick - replay.tick, { operatorDelayTicks: null });
      replay.enqueue(command);
    }
    runHeadless(replay, back!.endTick - replay.tick, { operatorDelayTicks: null });
    expect(fingerprint(replay)).toBe(rec.endHash);
  });

  it("ignores pages without a run and rejects a damaged link", async () => {
    expect(await decodeRun("")).toBeNull();
    expect(await decodeRun("#seed=4")).toBeNull();
    await expect(decodeRun("#run=AAAA_broken")).rejects.toThrow();
  });
});
