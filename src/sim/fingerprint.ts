import type { Simulation } from "./simulation";

/**
 * Compact fingerprint of the simulation state: machine poses and states, people, piles,
 * metrics, tracks and the RNG. Two runs with the same fingerprint at the same tick took the same path.
 * Used by the determinism tests and to check that a replay matches its recording.
 */
export function fingerprint(sim: Simulation): string {
  const s = JSON.stringify({
    tick: sim.tick,
    m: sim.machines.map((m) => [m.id, m.pos.x.toFixed(4), m.pos.y.toFixed(4), m.state, m.load?.tonnes ?? 0]),
    people: sim.people.map((p) => [p.id, p.pos.x.toFixed(4), p.pos.y.toFixed(4), p.ttl]),
    p: sim.piles.map((p) => p.tonnes.toFixed(3)),
    metrics: sim.metrics,
    tracks: sim.world.tracks.length,
    rng: sim.rng.getState(),
    ...(sim.dust ? { dust: sim.dust } : {}),
    ...(sim.rain ? { rain: sim.rain } : {}),
    ...(sim.night ? { night: true } : {}),
  });
  // FNV-1a, 32 bit.
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0");
}
