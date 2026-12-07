import { describe, expect, it } from "vitest";
import { rebuild } from "../src/sim/fork";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

function withPerson() {
  const sim = new Simulation({ seed: 9 });
  startMission(sim, "Haul 90 t of rock from pile C to the crusher");
  // A worker steps onto the main road just as a truck comes along.
  runHeadless(sim, 350);
  sim.enqueue({ type: "spawnPerson", cell: { x: 20, y: 20 } });
  runHeadless(sim, 900);
  return sim;
}

describe("black box", () => {
  it("records what a machine knew at each safety event", () => {
    const sim = withPerson();
    expect(sim.blackbox.length).toBeGreaterThan(0);
    const estop = sim.blackbox.find((e) => e.kind === "estop");
    expect(estop).toBeDefined();
    expect(estop!.machine.thought.length).toBeGreaterThan(0);
    // An e-stop for a person means something was on the map near it.
    if (estop!.other === null && /person/.test(estop!.text)) expect(estop!.perceived.length).toBeGreaterThan(0);
    expect(sim.metrics.estops).toBe(sim.blackbox.filter((e) => e.kind === "estop").length);
    expect(sim.metrics.nearMisses).toBe(sim.blackbox.filter((e) => e.kind === "near_miss").length);
  });

  it("a clip rebuilt from the command log reproduces the entry exactly", () => {
    const sim = withPerson();
    const e = sim.blackbox[0]!;
    const again = rebuild(sim.seed, sim.history(), e.tick + 1);
    expect(again.blackbox.find((x) => x.id === e.id)).toEqual(e);
  });
});
