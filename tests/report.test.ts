import { describe, expect, it } from "vitest";
import { checkReport, reportMarkdown, templateReport } from "../src/ai/report";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

function shift(): Simulation {
  const sim = new Simulation({ seed: 6 });
  startMission(sim, "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.");
  runHeadless(sim, 600);
  sim.enqueue({ type: "spawnPerson", cell: { x: 20, y: 20 } });
  sim.enqueue({ type: "injectFault", machineId: "L1" });
  runHeadless(sim, 900);
  sim.enqueue({ type: "breakMachine", machineId: "T4" });
  for (let t = 0; t < 400 && sim.mission?.doneTick == null; t++) runHeadless(sim, 50);
  return sim;
}

describe("shift report", () => {
  const sim = shift();
  const r = templateReport(sim);

  it("the template cites a fact for every sentence and passes its own check", () => {
    const all = r.sections.flatMap((s) => s.sentences);
    expect(all.length).toBeGreaterThan(8);
    for (const s of all) expect(s.cites.length).toBeGreaterThan(0);
    const checked = checkReport(r.sections, r.facts);
    expect(checked.dropped).toEqual([]);
  });

  it("reports what happened, from the log", () => {
    const text = r.facts.join("\n");
    expect(text).toContain(`Tonnes delivered in total: ${sim.metrics.tonnesDelivered.toFixed(0)} t.`);
    expect(text).toMatch(/Breakdowns: 1 \(\d\d:\d\d T4\)/);
    expect(text).toMatch(/hot hydraulic oil: 1 \(\d\d:\d\d L1\)/);
    expect(text).toMatch(/People who walked onto the site: 1/);
    expect(reportMarkdown(r)).toContain("## Facts");
  });

  it("drops sentences that cite nothing, cite a missing fact, or state a number not in their facts", () => {
    const tonnes = r.facts.findIndex((f) => f.startsWith("Tonnes delivered"));
    const out = checkReport(
      [
        {
          title: "Summary",
          sentences: [
            { text: `The fleet delivered ${sim.metrics.tonnesDelivered.toFixed(0)} t.`, cites: [tonnes] },
            { text: "The fleet delivered 999 t.", cites: [tonnes] },
            { text: "Everything went well.", cites: [] },
            { text: "Nothing broke.", cites: [r.facts.length + 3] },
          ],
        },
      ],
      r.facts,
    );
    expect(out.sections[0]!.sentences).toHaveLength(1);
    expect(out.dropped.map((d) => d.why)).toEqual(["states 999, which its cited facts don't contain", "cites no fact", "cites a fact that doesn't exist"]);
  });
});
