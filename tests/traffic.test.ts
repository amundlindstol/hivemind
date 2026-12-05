import { describe, expect, it } from "vitest";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

describe("smooth traffic", () => {
  it("keeps right: trucks going opposite ways on the main road take different lanes and pass without stopping", () => {
    const sim = new Simulation({ seed: 3 });
    sim.enqueue({ type: "sendMachine", machineId: "T1", cell: { x: 42, y: 21 } });
    runHeadless(sim, 700);
    expect(sim.machine("T1")!.cell).toEqual({ x: 42, y: 21 });
    // Now T1 comes back west while T2 goes east.
    sim.enqueue({ type: "sendMachine", machineId: "T1", cell: { x: 3, y: 20 } });
    sim.enqueue({ type: "sendMachine", machineId: "T2", cell: { x: 42, y: 20 } });
    const lanes = { T1: new Set<number>(), T2: new Set<number>() };
    let stopped = 0;
    for (let i = 0; i < 900; i++) {
      runHeadless(sim, 1);
      for (const id of ["T1", "T2"] as const) {
        const m = sim.machine(id)!;
        if (m.cell.x >= 14 && m.cell.x <= 36) {
          lanes[id].add(m.cell.y);
          if (m.speed < 0.01) stopped++;
        }
      }
    }
    // Heading west the right-hand lane is the north one (y 20); heading east, the south one (y 21).
    expect([...lanes.T1]).toEqual([20]);
    expect([...lanes.T2]).toEqual([21]);
    expect(stopped).toBe(0);
    expect(sim.events.some((e) => /Head-on/.test(e.text))).toBe(false);
  });

  it("lets the loader and the excavator up the one-lane ramp before the trucks", () => {
    const sim = new Simulation({ seed: 1 });
    startMission(sim, "Clear the rockfall on the north road and haul 180 t of gravel from pile A to the crusher, then park.");
    const order: string[] = [];
    for (let i = 0; i < 900; i++) {
      runHeadless(sim, 1);
      for (const m of sim.machines)
        if (!m.spec.flies && m.cell.x === 9 && m.cell.y >= 11 && m.cell.y <= 18 && !order.includes(m.id)) order.push(m.id);
    }
    expect(order.slice(0, 2).sort()).toEqual(["L1", "X1"]);
    expect(sim.events.some((e) => /Letting (L1|X1)/.test(e.text) || e.text.includes("sets off"))).toBe(true);
  });
});
