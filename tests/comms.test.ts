import { describe, expect, it } from "vitest";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

const PROMPT = "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.";

function busyTruck(sim: Simulation) {
  for (let i = 0; i < 2000; i++) {
    runHeadless(sim, 1);
    const t = sim.machines.find((m) => m.kind === "truck" && m.job?.type === "haul" && m.speed > 0.2);
    if (t) return t;
  }
  throw new Error("no truck got going");
}

describe("radio loss", () => {
  it("stops the machine in the cell it holds, returns its job and keeps its scans out of the shared map", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    const t = busyTruck(sim);
    sim.enqueue({ type: "setComms", machineId: t.id, seconds: 20 });
    runHeadless(sim, 1);
    expect(t.state).toBe("nolink");
    expect(t.job).toBeNull();
    const held = sim.traffic.heldBy(t.id);
    expect(held.length).toBeLessThanOrEqual(2);
    runHeadless(sim, 30);
    expect(t.speed).toBe(0);
    expect(sim.traffic.heldBy(t.id)).toEqual([t.cell.x + t.cell.y * 4096]);
    const lastScan = sim.world.lastScans.get(t.id)?.tick ?? -1;
    runHeadless(sim, 50);
    expect(sim.world.lastScans.get(t.id)?.tick ?? -1).toBe(lastScan);
    // Nobody hands it work while the link is down.
    expect(t.job).toBeNull();
    expect(t.state).toBe("nolink");
  });

  it("restores the link on time and the machine rejoins the work", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    const t = busyTruck(sim);
    sim.enqueue({ type: "setComms", machineId: t.id, seconds: 15 });
    runHeadless(sim, 150);
    expect(t.state).toBe("nolink");
    runHeadless(sim, 2);
    expect(t.commsLost).toBeNull();
    expect(sim.events.some((e) => e.text.includes("radio link is back"))).toBe(true);
    let rejoined = false;
    for (let i = 0; i < 600 && !rejoined; i++) {
      runHeadless(sim, 1);
      rejoined = t.job?.type === "haul";
    }
    expect(rejoined).toBe(true);
  });

  it("can be restored early with seconds 0", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    const t = busyTruck(sim);
    sim.enqueue({ type: "setComms", machineId: t.id, seconds: 60 });
    runHeadless(sim, 10);
    sim.enqueue({ type: "setComms", machineId: t.id, seconds: 0 });
    runHeadless(sim, 2);
    expect(t.commsLost).toBeNull();
  });

  it("explains a stall when every loader is out of contact", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    runHeadless(sim, 50);
    for (const m of sim.machines) if (m.kind === "loader" || m.kind === "excavator") sim.enqueue({ type: "setComms", machineId: m.id, seconds: 120 });
    runHeadless(sim, 200);
    const haul = sim.tasks.find((t) => t.spec.kind === "haul")!;
    expect(haul.note).toMatch(/radio link/);
  });

  it("a mission with outages still finishes, with no incidents", () => {
    const sim = new Simulation({ seed: 6 });
    startMission(sim, PROMPT);
    let done = false;
    for (let t = 0; t < 20000 && !done; t += 50) {
      if (t % 1500 === 300) sim.enqueue({ type: "setComms", machineId: sim.machines[(t / 1500) % sim.machines.length | 0]!.id, seconds: 40 });
      runHeadless(sim, 50);
      done = sim.mission?.doneTick != null;
    }
    expect(done).toBe(true);
    expect(sim.metrics.incidents).toBe(0);
  });
});
