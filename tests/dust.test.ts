import { describe, expect, it } from "vitest";
import { runHeadless } from "../src/sim/headless";
import { Simulation } from "../src/sim/simulation";
import { startMission } from "./helpers";

const PROMPT = "Haul 120 t of gravel from pile A to the crusher, then park";

function finish(sim: Simulation, limit = 20000): number {
  for (let t = 0; t < limit; t += 50) {
    runHeadless(sim, 50);
    if (sim.mission?.doneTick != null) return sim.mission.doneTick;
  }
  return Infinity;
}

describe("dust", () => {
  it("shortens sensor reach and slows the fleet to stay within it", () => {
    const sim = new Simulation({ seed: 3 });
    const truck = sim.machines.find((m) => m.kind === "truck")!;
    expect(sim.sensorFactor(truck)).toBe(1);
    expect(sim.sightSpeedFactor(truck)).toBe(1);
    sim.enqueue({ type: "setDust", level: 0.8 });
    runHeadless(sim, 1);
    expect(sim.dust).toBe(0.8);
    expect(sim.sensorFactor(truck)).toBeLessThan(0.6);
    expect(sim.sightSpeedFactor(truck)).toBeLessThan(1);
    expect(sim.sightSpeedFactor(truck)).toBeGreaterThanOrEqual(0.25);
  });

  it("makes the same mission take longer but still finish", () => {
    const clear = new Simulation({ seed: 5 });
    const dusty = new Simulation({ seed: 5 });
    startMission(clear, PROMPT);
    startMission(dusty, PROMPT);
    dusty.enqueue({ type: "setDust", level: 1 });
    const a = finish(clear);
    const b = finish(dusty);
    expect(a).toBeLessThan(Infinity);
    expect(b).toBeLessThan(Infinity);
    expect(b).toBeGreaterThan(a);
  });

  it("is part of the replayable state", () => {
    const a = new Simulation({ seed: 8 });
    startMission(a, PROMPT);
    a.enqueue({ type: "setDust", level: 0.4 });
    runHeadless(a, 600);
    const b = new Simulation({ seed: 8 });
    for (const { tick, command } of a.history()) {
      runHeadless(b, tick - b.tick);
      b.enqueue(command);
    }
    runHeadless(b, a.tick - b.tick);
    expect(b.dust).toBe(0.4);
    expect(b.tick).toBe(a.tick);
  });
});

describe("proximity ring", () => {
  it("stops a moving truck for a person in its blind spot", () => {
    const sim = new Simulation({ seed: 2 });
    startMission(sim, PROMPT);
    let truck: ReturnType<typeof sim.machines.find>;
    for (let i = 0; i < 3000 && !truck; i++) {
      runHeadless(sim, 1);
      truck = sim.machines.find((m) => m.kind === "truck" && m.speed > 0.3);
    }
    expect(truck).toBeDefined();
    if (!truck) return;
    // Spawn a person well away, then walk them to just behind the truck: no camera looks backward.
    const far = sim.machines.every((m) => Math.hypot(m.pos.x - 40.5, m.pos.y - 20.5) > 3) ? { x: 40, y: 20 } : { x: 30, y: 21 };
    sim.enqueue({ type: "spawnPerson", cell: far });
    runHeadless(sim, 1);
    const p = sim.people[sim.people.length - 1]!;
    expect(p).toBeDefined();
    const behind = { x: truck.pos.x - Math.cos(truck.heading) * 1.0, y: truck.pos.y - Math.sin(truck.heading) * 1.0 };
    p.pos = { ...behind };
    p.target = { ...behind };
    p.pause = 1000;
    // The ring misses a return now and then (3%), so look over a few ticks.
    let nearest = Infinity;
    for (let i = 0; i < 5; i++) {
      runHeadless(sim, 1);
      nearest = Math.min(nearest, truck.proximity);
    }
    expect(nearest).toBeLessThan(1.3);
    runHeadless(sim, 10);
    expect(truck.speed).toBeLessThan(0.05);
    expect(truck.thought).toMatch(/proximity|Person/);
  });
});

describe("reservations", () => {
  it("never keeps a cell a machine is neither on, entering nor touching", () => {
    // Replacing a mission while trucks are mid-drive used to leave a reserved ramp cell behind.
    const sim = new Simulation({ seed: 1 });
    startMission(sim, "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.");
    for (let i = 0; i < 1500; i++) {
      if (i === 300) startMission(sim, "Clear the rockfall, then haul 180 t gravel from pile A to the crusher using 3 trucks, then park", "m2");
      runHeadless(sim, 1);
      for (const m of sim.machines) {
        if (m.spec.flies) continue;
        for (const k of sim.traffic.heldBy(m.id)) {
          const x = k % 4096;
          const y = Math.floor(k / 4096);
          const next = m.path[m.pathIndex + 1];
          const needed =
            (next && next.x === x && next.y === y) ||
            (m.yieldTarget && m.yieldTarget.x === x && m.yieldTarget.y === y) ||
            (Math.abs(m.pos.x - (x + 0.5)) < 1.01 && Math.abs(m.pos.y - (y + 0.5)) < 1.01);
          const near = !!needed;
          expect(near, `${m.id} holds (${x},${y}) from (${m.pos.x.toFixed(2)},${m.pos.y.toFixed(2)})`).toBe(true);
        }
      }
    }
  });
});
