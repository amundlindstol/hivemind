/**
 * The business case: this run against the same work done by a manned fleet.
 *
 * Everything measured comes from the run (tonnes, mission time, each machine's time
 * in each state, hand-overs to the operator). Everything else is an assumption, shown
 * and editable: prices, wages, fuel use per machine class, how much of a manned shift
 * is lost to breaks and changeovers, and operating hours per day. Fuel is estimated
 * from time spent working, driving and idling at typical rates for each class, not
 * from the simulation's game-speed tank gauges.
 */
import type { Simulation } from "./simulation";
import { TICK_HZ, type Machine, type MachineKind, type MachineState } from "./types";

export interface Assumptions {
  /** Currency symbol for display. */
  currency: string;
  dieselPerLitre: number;
  /** Fully loaded cost of a machine driver, per hour. */
  driverPerHour: number;
  /** Fully loaded cost of the remote operator, per hour. */
  operatorPerHour: number;
  /** How many fleets of this size one remote operator supervises. */
  fleetsPerOperator: number;
  /** Autonomy kit and software, amortised, per machine per operating hour. */
  autonomyPerMachineHour: number;
  /** Share of a manned shift lost to breaks, shift changes and walk-arounds (0..1). */
  mannedLostShare: number;
  /** Operating hours per day: manned (shifts with drivers) and autonomous. */
  mannedHoursPerDay: number;
  autonomousHoursPerDay: number;
  daysPerYear: number;
  /** kg CO2 per litre of diesel burned. */
  co2PerLitre: number;
  /** Electricity off-peak, per kWh, and how many times that a grid peak costs. */
  electricityPerKwh: number;
  peakPriceFactor: number;
  /** kg CO2 per kWh from the grid (Nordic hydro is low). */
  gridCo2PerKwh: number;
}

export const DEFAULT_ASSUMPTIONS: Assumptions = {
  currency: "€",
  dieselPerLitre: 1.6,
  driverPerHour: 55,
  operatorPerHour: 65,
  fleetsPerOperator: 1,
  autonomyPerMachineHour: 14,
  mannedLostShare: 0.15,
  mannedHoursPerDay: 16,
  autonomousHoursPerDay: 20,
  daysPerYear: 250,
  co2PerLitre: 2.68,
  electricityPerKwh: 0.1,
  peakPriceFactor: 3,
  gridCo2PerKwh: 0.03,
};

/** Typical electricity use of a battery hauler, kWh per hour: working, driving, idling (regen included). */
export const ELECTRIC_TRUCK_KWH = { working: 60, driving: 170, idling: 4 };

/** Typical diesel use, litres per hour: working (loading, digging, tipping), driving, idling. */
export const FUEL_RATES: Record<MachineKind, { working: number; driving: number; idling: number }> = {
  truck: { working: 22, driving: 32, idling: 5 },
  loader: { working: 26, driving: 18, idling: 5 },
  excavator: { working: 24, driving: 14, idling: 4 },
  drone: { working: 0, driving: 0, idling: 0 },
  water: { working: 14, driving: 14, idling: 3 },
};

const WORKING: MachineState[] = ["loading", "digging", "dumping"];
const DRIVING: MachineState[] = ["driving"];
const IDLING: MachineState[] = ["waiting_load", "queued", "estop", "awaiting_decision", "awaiting_operator", "idle"];

export interface CaseColumn {
  label: string;
  hours: number;
  labour: number;
  fuel: number;
  autonomy: number;
  total: number;
  litres: number;
  kwh: number;
  co2kg: number;
  perTonne: number;
  co2PerTonne: number;
  people: string;
}

export interface BusinessCase {
  tonnes: number;
  /** Machines that took part (not parked nearly all the mission). */
  machines: Machine[];
  autonomous: CaseColumn;
  manned: CaseColumn;
  /** Tonnes per year at this run's throughput and each mode's hours. */
  yearly: { autonomousTonnes: number; mannedTonnes: number; savingPerYear: number };
  notes: string[];
}

const hoursIn = (m: Machine, states: MachineState[]) => states.reduce((a, s) => a + (m.stats.stateTicks[s] ?? 0), 0) / TICK_HZ / 3600;

/** Litres the machines burned in this run, from their time in each state. Electric trucks burn none. */
export function litresUsed(machines: readonly Machine[]): number {
  return machines.reduce((a, m) => {
    if (m.electric) return a;
    const r = FUEL_RATES[m.kind];
    return a + hoursIn(m, WORKING) * r.working + hoursIn(m, DRIVING) * r.driving + hoursIn(m, IDLING) * r.idling;
  }, 0);
}

/** kWh the electric trucks used in this run, from their time in each state. */
export function kwhUsed(machines: readonly Machine[]): number {
  const r = ELECTRIC_TRUCK_KWH;
  return machines.reduce((a, m) => (m.electric ? a + hoursIn(m, WORKING) * r.working + hoursIn(m, DRIVING) * r.driving + hoursIn(m, IDLING) * r.idling : a), 0);
}

export function businessCase(sim: Simulation, a: Assumptions = DEFAULT_ASSUMPTIONS): BusinessCase | null {
  const tonnes = sim.metrics.tonnesDelivered;
  const ticks = sim.metrics.missionTicks;
  if (tonnes <= 0 || ticks < 60 * TICK_HZ) return null;
  const hours = ticks / TICK_HZ / 3600;
  // Ground machines that did something; the drone has no manned equivalent here.
  const machines = sim.machines.filter((m) => !m.spec.flies && m.kind !== "water" && (m.stats.stateTicks.parked ?? 0) + (m.stats.stateTicks.idle ?? 0) < ticks * 0.9);
  const n = machines.length;
  const litres = litresUsed(machines);
  const kwh = kwhUsed(machines);
  // Electricity at the mix this run actually charged at: off-peak, or during a grid peak.
  const peakShare = sim.metrics.chargedKwh > 0 ? sim.metrics.chargedPeakKwh / sim.metrics.chargedKwh : 0;
  const kwhPrice = a.electricityPerKwh * (1 + (a.peakPriceFactor - 1) * peakShare);
  const energyCost = litres * a.dieselPerLitre + kwh * kwhPrice;
  const co2 = litres * a.co2PerLitre + kwh * a.gridCo2PerKwh;

  // Autonomous: one remote operator (shared across fleets) for the mission's duration, the kit per machine-hour.
  const autoLabour = (hours * a.operatorPerHour) / Math.max(1, a.fleetsPerOperator);
  const autoKit = hours * n * a.autonomyPerMachineHour;
  const col = (label: string, h: number, labour: number, autonomy: number, people: string): CaseColumn => {
    const total = labour + energyCost + autonomy;
    return { label, hours: h, labour, fuel: energyCost, autonomy, total, litres, kwh, co2kg: co2, perTonne: total / tonnes, co2PerTonne: co2 / tonnes, people };
  };
  const autonomous = col("Autonomous (this run)", hours, autoLabour, autoKit, `1 remote operator${a.fleetsPerOperator > 1 ? ` shared by ${a.fleetsPerOperator} fleets` : ""}`);

  // Manned: the same cycles, but a share of paid time is lost to breaks and changeovers,
  // during which machines stand (engines off). A driver per machine for the whole time.
  const lost = Math.min(0.9, Math.max(0, a.mannedLostShare));
  const mannedHours = hours / (1 - lost);
  // Same work, same energy: no eco-driving credit either way.
  const manned = col("Manned (modelled)", mannedHours, mannedHours * n * a.driverPerHour, 0, `${n} drivers`);

  const tph = tonnes / hours;
  const autonomousTonnes = tph * a.autonomousHoursPerDay * a.daysPerYear;
  const mannedTonnes = tph * (1 - lost) * a.mannedHoursPerDay * a.daysPerYear;
  const savingPerYear = (manned.perTonne - autonomous.perTonne) * Math.min(autonomousTonnes, mannedTonnes);

  const notes = [
    `Measured: ${tonnes.toFixed(0)} t in ${(hours * 60).toFixed(1)} min of mission time with ${n} machines, ${sim.metrics.operatorCalls} hand-overs and ${sim.metrics.estops} e-stops; queueing, waiting and stops are in the time.`,
    `Fuel is estimated from each machine's time working, driving and idling at typical rates for its class (litres per hour), and is the same for both columns.`,
    ...(kwh > 0
      ? [
          `Electric trucks: ${kwh.toFixed(0)} kWh at typical rates per state (${ELECTRIC_TRUCK_KWH.driving} kWh/h driving, regen included), priced at the mix this run charged at: ${Math.round(peakShare * 100)}% during grid peaks at ${a.peakPriceFactor}× the off-peak price.`,
        ]
      : []),
    `Manned: the same cycle times, with ${Math.round(lost * 100)}% of paid time lost to breaks, shift changes and walk-arounds.`,
    `The demo site's hauls are a few hundred metres, so cycles are short and tonnes per hour high; the comparison between the columns carries over to a real site, the absolute figures scale with haul length.`,
    `Per year: this run's throughput over ${a.autonomousHoursPerDay} h a day autonomous and ${a.mannedHoursPerDay} h a day manned, ${a.daysPerYear} days. The saving is on the smaller of the two tonnages.`,
  ];
  return { tonnes, machines, autonomous, manned, yearly: { autonomousTonnes, mannedTonnes, savingPerYear }, notes };
}
