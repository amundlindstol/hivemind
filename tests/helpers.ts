import { planOffline } from "../src/ai/offlinePlanner";
import { fingerprint } from "../src/sim/fingerprint";
import type { Simulation } from "../src/sim/simulation";

export function startMission(sim: Simulation, prompt: string, id = "m1"): void {
  const { plan } = planOffline(prompt, sim);
  sim.enqueue({ type: "applyPlan", missionId: id, prompt, plan, source: "offline" });
}

/** Compact fingerprint of the simulation state for determinism checks. */
export const stateHash = fingerprint;
