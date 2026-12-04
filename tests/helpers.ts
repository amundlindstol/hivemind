import { planOffline } from "../src/ai/offlinePlanner";
import type { Simulation } from "../src/sim/simulation";

export function startMission(sim: Simulation, prompt: string, id = "m1"): void {
  const { plan } = planOffline(prompt, sim);
  sim.enqueue({ type: "applyPlan", missionId: id, prompt, plan, source: "offline" });
}

/** Compact fingerprint of the simulation state for determinism checks. */
export function stateHash(sim: Simulation): string {
  const s = JSON.stringify({
    tick: sim.tick,
    m: sim.machines.map((m) => [m.id, m.pos.x.toFixed(4), m.pos.y.toFixed(4), m.state, m.load?.tonnes ?? 0]),
    p: sim.piles.map((p) => p.tonnes.toFixed(3)),
    metrics: sim.metrics,
    tracks: sim.world.tracks.length,
    rng: sim.rng.getState(),
  });
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
}
