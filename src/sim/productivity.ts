/**
 * Where the fleet's time goes while a mission runs. This is what a site manager watches:
 * trucks queueing at the loader means the loader is the bottleneck; a loader waiting for
 * trucks means the opposite. Pure analysis over the simulation's counters (no DOM).
 */
import type { Simulation } from "./simulation";
import { TICK_HZ, type Machine, type MachineState } from "./types";

export interface TimeGroup {
  label: string;
  color: string;
  states: MachineState[];
}

export const TIME_GROUPS: TimeGroup[] = [
  { label: "working", color: "#3ddc97", states: ["driving", "loading", "dumping", "digging", "flying"] },
  { label: "waiting at loader", color: "#f2c14e", states: ["waiting_load"] },
  { label: "traffic", color: "#ff9f6b", states: ["queued"] },
  { label: "safety stop / deciding", color: "#ff5fd2", states: ["estop", "awaiting_decision", "awaiting_operator"] },
  { label: "idle / parked", color: "#5b6672", states: ["idle", "parked"] },
  { label: "broken", color: "#ff4d4f", states: ["broken"] },
  { label: "fuel / service", color: "#4fb3ff", states: ["refueling", "servicing"] },
];

export type Bottleneck = "gathering" | "loader" | "traffic" | "trucks" | "balanced";

export interface ProductivityReport {
  missionTicks: number;
  tonnesPerHour: number;
  machines: Array<{ machine: Machine; shares: number[] }>;
  bottleneck: Bottleneck;
  verdict: string;
}

/** Fraction of mission time a machine spent in any of the given states. */
export function timeShare(m: Machine, states: MachineState[], missionTicks: number): number {
  return missionTicks > 0 ? states.reduce((a, s) => a + (m.stats.stateTicks[s] ?? 0), 0) / missionTicks : 0;
}

export function productivity(sim: Simulation): ProductivityReport | null {
  const total = sim.metrics.missionTicks;
  if (total < TICK_HZ) return null;
  const fleet = sim.machines.filter((m) => !m.spec.flies);
  const share = (m: Machine, states: MachineState[]) => timeShare(m, states, total);
  // Averages over machines that took part (not parked nearly all the time).
  const avg = (kind: Machine["kind"], states: MachineState[]) => {
    const ms = fleet.filter((m) => m.kind === kind && share(m, ["idle", "parked"]) < 0.9);
    return ms.length ? ms.reduce((a, m) => a + share(m, states), 0) / ms.length : 0;
  };
  const truckWaitLoader = avg("truck", ["waiting_load"]);
  const truckTraffic = avg("truck", ["queued"]);
  const loaderIdle = avg("loader", ["waiting_load"]);
  const pct = (f: number) => Math.round(f * 100);

  let bottleneck: Bottleneck;
  let verdict: string;
  if (total < 60 * TICK_HZ) {
    bottleneck = "gathering";
    verdict = "Gathering data…";
  } else if (truckWaitLoader > 0.2) {
    bottleneck = "loader";
    verdict = `Loader-bound: active trucks spend ${pct(truckWaitLoader)}% of their time waiting at a loader. Fewer trucks would haul about as much.`;
  } else if (truckTraffic > 0.15) {
    bottleneck = "traffic";
    verdict = `Traffic-bound: active trucks spend ${pct(truckTraffic)}% of their time waiting for each other (the one-lane ramp, head-ons). More trucks mostly add queueing.`;
  } else if (loaderIdle > 0.4) {
    bottleneck = "trucks";
    verdict = `Truck-bound: active loaders wait for trucks ${pct(loaderIdle)}% of the time. More trucks would raise throughput.`;
  } else {
    bottleneck = "balanced";
    verdict = "Balanced: neither trucks nor loaders spend much time waiting for each other.";
  }
  return {
    missionTicks: total,
    tonnesPerHour: sim.metrics.tonnesDelivered / (total / TICK_HZ / 3600),
    machines: fleet.map((m) => ({ machine: m, shares: TIME_GROUPS.map((g) => share(m, g.states)) })),
    bottleneck,
    verdict,
  };
}
