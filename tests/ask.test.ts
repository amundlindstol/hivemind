import { describe, expect, it } from "vitest";
import { MAX_ASK_FACTS, askFacts, checkAnswer, searchAnswer } from "../src/ai/ask";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

function run(): Simulation {
  const sim = new Simulation({ seed: 4 });
  startMission(sim, "Haul 120 t of gravel from pile A to the crusher, then park");
  runHeadless(sim, 600);
  sim.enqueue({ type: "breakMachine", machineId: "T2" });
  runHeadless(sim, 300);
  sim.enqueue({ type: "setWeather", rain: 0.8 });
  runHeadless(sim, 300);
  return sim;
}

describe("ask the log", () => {
  it("numbers the report's facts and the timed events, within the cap", () => {
    const facts = askFacts(run());
    expect(facts.length).toBeLessThanOrEqual(MAX_ASK_FACTS);
    expect(facts[0]!.tick).toBeNull();
    const timed = facts.filter((f) => f.tick !== null);
    expect(timed.length).toBeGreaterThan(3);
    expect(timed.every((f, i) => i === 0 || f.tick! >= timed[i - 1]!.tick!)).toBe(true);
    expect(facts.every((f) => f.text.length <= 400)).toBe(true);
  });

  it("offline, finds the entries about a machine and a topic", () => {
    const facts = askFacts(run());
    const a = searchAnswer("What happened to T2?", facts);
    expect(a.unanswered).toBe(false);
    expect(a.sentences.some((s) => /T2 .*broke down|T2.*broke/.test(s.text))).toBe(true);
    for (const s of a.sentences) expect(facts[s.cites[0]!]!.text).toBe(s.text);
    const rain = searchAnswer("Did the weather change?", facts);
    expect(rain.sentences.some((s) => /Rain 80%/.test(s.text))).toBe(true);
  });

  it("offline, a time in the question pulls the entries around it", () => {
    const facts = askFacts(run());
    const a = searchAnswer("What happened around 01:30?", facts);
    expect(a.unanswered).toBe(false);
    for (const s of a.sentences) {
      const f = facts[s.cites[0]!]!;
      if (f.tick !== null) expect(Math.abs(f.tick - 900)).toBeLessThanOrEqual(300);
    }
  });

  it("says so when nothing matches", () => {
    const a = searchAnswer("Is the coffee machine working?", askFacts(run()));
    expect(a.unanswered).toBe(true);
    expect(a.sentences).toHaveLength(0);
  });

  it("the fact check drops invented numbers and uncited sentences", () => {
    const facts = [
      { text: "Tonnes delivered in total: 90 t.", tick: null },
      { text: "[01:00] warning: T2 broke down.", tick: 600 },
    ];
    const a = checkAnswer(
      "q",
      [
        { text: "The fleet delivered 90 t.", cites: [0] },
        { text: "The fleet delivered 120 t.", cites: [0] },
        { text: "T2 broke down at 01:00.", cites: [1] },
        { text: "Morale was high.", cites: [] },
      ],
      facts,
      false,
    );
    expect(a.sentences.map((s) => s.text)).toEqual(["The fleet delivered 90 t.", "T2 broke down at 01:00."]);
    expect(a.dropped).toHaveLength(2);
    expect(a.unanswered).toBe(false);
  });
});
