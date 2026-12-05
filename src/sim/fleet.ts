/** Machine specs and the default fleet. */
import type { Cell } from "./grid";
import type { Machine, MachineKind, MachineSpec } from "./types";

export const SPECS: Record<MachineKind, MachineSpec> = {
  truck: { kind: "truck", speed: 9, speedLoaded: 6.5, capacity: 30, cycleSeconds: 6, sensorRange: 7, sensorFov: 2.6, flies: false },
  loader: { kind: "loader", speed: 5.5, speedLoaded: 5.5, capacity: 10, cycleSeconds: 6, sensorRange: 6, sensorFov: 3.8, flies: false },
  excavator: { kind: "excavator", speed: 3, speedLoaded: 3, capacity: 4, cycleSeconds: 9, sensorRange: 6, sensorFov: Math.PI * 2, flies: false },
  water: { kind: "water", speed: 5, speedLoaded: 5, capacity: 0, cycleSeconds: 0, sensorRange: 0, sensorFov: 0, flies: false },
  drone: { kind: "drone", speed: 12, speedLoaded: 12, capacity: 0, cycleSeconds: 0, sensorRange: 9, sensorFov: Math.PI * 2, flies: true },
};

export interface FleetEntry {
  id: string;
  name: string;
  kind: MachineKind;
}

export const DEFAULT_FLEET: FleetEntry[] = [
  { id: "L1", name: "Loader 1", kind: "loader" },
  { id: "L2", name: "Loader 2", kind: "loader" },
  { id: "T1", name: "Hauler 1", kind: "truck" },
  { id: "T2", name: "Hauler 2", kind: "truck" },
  { id: "T3", name: "Hauler 3", kind: "truck" },
  { id: "T4", name: "Hauler 4", kind: "truck" },
  { id: "X1", name: "Excavator 1", kind: "excavator" },
  { id: "D1", name: "Survey drone", kind: "drone" },
];

export function createMachine(entry: FleetEntry, home: Cell): Machine {
  return {
    id: entry.id,
    name: entry.name,
    kind: entry.kind,
    spec: SPECS[entry.kind],
    pos: { x: home.x + 0.5, y: home.y + 0.5 },
    heading: -Math.PI / 2,
    speed: 0,
    altitude: entry.kind === "drone" ? 0 : 0,
    cell: { ...home },
    path: [],
    pathIndex: 0,
    goal: null,
    yieldTarget: null,
    hold: null,
    state: "parked",
    job: null,
    load: null,
    art: { bucket: 0, arm: 0, bed: 0, swing: 0 },
    home: { ...home },
    broken: false,
    safetyFactor: 1,
    estopTicks: 0,
    proximity: Infinity,
    commsLost: null,
    manual: null,
    clearTicks: 0,
    waitTicks: 0,
    idleTicks: 0,
    replanCooldown: 0,
    mapVersion: -1,
    pendingDecision: null,
    decisionCooldown: {},
    avoid: new Map(),
    berth: new Map(),
    thought: "Parked at the depot, waiting for a mission.",
    stats: { distance: 0, tonnes: 0, trips: 0, estops: 0, stateTicks: {} },
  };
}
