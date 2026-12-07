/** Core simulation types shared by the sim, the AI host and the renderer. */
import type { Cell, Vec2 } from "./grid";
import type { MaterialKind, Rect } from "./site";
import type { MissionPlan, TaskSpec } from "../ai/schema";

export const TICK_HZ = 10;
export const DT = 1 / TICK_HZ;

export type MachineKind = "loader" | "truck" | "excavator" | "drone" | "water";

export type MachineState =
  | "idle"
  | "driving"
  | "queued"
  | "waiting_load"
  | "loading"
  | "dumping"
  | "digging"
  | "flying"
  | "parked"
  | "estop"
  | "awaiting_decision"
  | "awaiting_operator"
  | "broken"
  | "nolink"
  | "manual"
  | "refueling"
  | "servicing";

export interface MachineSpec {
  kind: MachineKind;
  /** Top speed in m/s, empty / loaded. */
  speed: number;
  speedLoaded: number;
  /** Tonnes (trucks: bed capacity, loaders/excavators: bucket). */
  capacity: number;
  /** Seconds for one bucket cycle (loaders/excavators) or one tip (trucks). */
  cycleSeconds: number;
  /** Sensor range in cells and field of view in radians. */
  sensorRange: number;
  sensorFov: number;
  flies: boolean;
}

export interface Load {
  material: MaterialKind;
  tonnes: number;
  /** Rock dug out of a rockfall or debris: it goes to the spoil dump, not the crusher. */
  debris?: boolean;
}

/** Joint positions the renderer animates. All in 0..1. */
export interface Articulation {
  bucket: number;
  arm: number;
  bed: number;
  swing: number;
}

export type Job =
  | {
      type: "haul";
      taskId: string;
      pileId: string;
      dumpId: string;
      phase: "to_pile" | "loading" | "to_dump" | "dumping";
      /** Planned tonnes for this trip (then: tip countdown while dumping). */
      timer: number;
      /** Loading position chosen at the pile. */
      spot: Cell;
      /** Tick the truck reached its loading spot (loaders serve first come, first served). */
      arrivedTick?: number;
      /** Set once the truck has set off: it waits at the start for machines it needs to go first. */
      departed?: boolean;
      /** Tick it started waiting for them (it never waits more than a minute). */
      heldSince?: number;
    }
  | { type: "dispose"; dumpId: string; phase: "to_dump" | "dumping"; timer: number }
  | { type: "serve"; pileId: string; phase: "to_spot" | "working"; timer: number; spot: Cell }
  /** `progress`: share of the rock dug out so far (0..1); `timer`: ticks into the current bucket cycle. */
  | {
      type: "clear";
      taskId: string;
      targetId: string;
      phase: "to_spot" | "digging";
      progress: number;
      timer: number;
      /** No truck can come: tonnes in the bucket, and where it is carrying them (a heap of its own). */
      held?: number;
      carry?: { heap: Cell; stand: Cell; back: boolean } | null;
    }
  /** A truck carrying rock from a clearing job to the spoil dump. */
  | { type: "muck"; taskId: string; targetId: string; dumpId: string; phase: "to_exc" | "loading" | "to_dump" | "dumping"; spot: Cell; timer: number }
  | { type: "survey"; taskId: string; waypoints: Vec2[]; index: number }
  | { type: "patrol"; waypoints: Vec2[]; index: number }
  | { type: "park"; taskId: string | null; spot: Cell }
  | { type: "refuel"; phase: "to_bay" | "fueling"; spot: Cell; from: number; why?: string }
  | { type: "service"; phase: "to_bay" | "servicing"; timer: number; reason: string };

export interface ManualControl {
  /** "driver": a scripted human driver on a fixed route. "operator": the remote operator, via drive commands. */
  by: "driver" | "operator";
  /** -1..1 (reverse is slower). */
  throttle: number;
  /** -1..1, left to right. */
  steer: number;
  /** Next waypoint of the driver's route. */
  wp: number;
  /** Why it isn't moving, if it isn't (shown to the user). */
  blocked: string | null;
  /** How long the driver has been held up by something that isn't moving (they back up after a while). */
  stuckTicks: number;
}

export interface Machine {
  id: string;
  name: string;
  kind: MachineKind;
  spec: MachineSpec;
  /** Continuous position in cell units (cell centre = x + 0.5). */
  pos: Vec2;
  heading: number;
  speed: number;
  /** Height for drones (render only). */
  altitude: number;
  /** Cell currently occupied (reserved). */
  cell: Cell;
  path: Cell[];
  pathIndex: number;
  goal: Cell | null;
  /** Temporary pull-aside target used to break deadlocks. */
  yieldTarget: Cell | null;
  /** Temporarily parked out of the way (e.g. backed out of a one-lane ramp) until `until`. */
  hold: { cell: Cell; until: number; why: string } | null;
  state: MachineState;
  job: Job | null;
  load: Load | null;
  art: Articulation;
  home: Cell;
  broken: boolean;
  /** Safety layer output: 0 = stop, 1 = full speed. */
  safetyFactor: number;
  estopTicks: number;
  /** Distance to the nearest return from the 360° proximity sensor (Infinity = nothing). */
  proximity: number;
  /** Radio link to the site controller lost: until which tick, and the cell it stops in. */
  commsLost: { until: number; stop: Cell } | null;
  /** A failed sensor: the machine drives on what's left, cautiously, until the workshop fixes it. */
  sensorFault: SensorKind | null;
  /**
   * Not under the fleet controller: a person drives it (the manned water truck) or the
   * remote operator took over. The controller only knows its position, like GPS.
   */
  manual: ManualControl | null;
  /** Sent here by the operator: it goes and stays, out of the auction, until released. */
  stay: Cell | null;
  /** Fuel, 0..1 of a full tank. */
  fuel: number;
  /** Battery-electric: `fuel` is then the battery's state of charge, refilled at the chargers. */
  electric: boolean;
  /** Hydraulic oil temperature, °C. Normal work keeps it near 70; a fault drives it up. */
  hydTemp: number;
  /** A developing hydraulic fault (until serviced): the oil runs hot. */
  fault: boolean;
  clearTicks: number;
  waitTicks: number;
  idleTicks: number;
  replanCooldown: number;
  /** Path was computed against this map version. */
  mapVersion: number;
  pendingDecision: string | null;
  /** Ticks until a decision of this kind may be asked again. */
  decisionCooldown: Partial<Record<DecisionKind, number>>;
  /** Temporary extra obstacles chosen by decisions (cell keys -> expiry tick). */
  avoid: Map<number, number>;
  /** Cells kept clear around perceived people (cell key -> expiry tick). A preference: dropped if it cuts every route. */
  berth: Map<number, number>;
  /** Last human-readable explanation of what the machine is doing. */
  thought: string;
  /** stateTicks counts ticks per state while a mission is running (for the productivity view). */
  stats: {
    distance: number;
    tonnes: number;
    trips: number;
    estops: number;
    stateTicks: Partial<Record<MachineState, number>>;
    /** Kinetic energy thrown away by braking, MJ (the engine had to put it in first). */
    brakeMj: number;
  };
}

export type TaskStatus = "blocked" | "open" | "active" | "done" | "failed" | "cancelled";

export interface TaskRuntime {
  spec: TaskSpec;
  status: TaskStatus;
  /** 0..1 */
  progress: number;
  delivered: number;
  inFlight: number;
  assignees: string[];
  note: string;
  startedTick: number | null;
  doneTick: number | null;
}

export interface Mission {
  id: string;
  prompt: string;
  plan: MissionPlan;
  source: string;
  startedTick: number;
  doneTick: number | null;
}

export type DetectionClass = "person" | "debris" | "unknown";

export interface Track {
  id: string;
  cls: DetectionClass;
  pos: Vec2;
  confidence: number;
  hits: number;
  firstTick: number;
  lastTick: number;
  seenBy: string[];
  /** Weights per class for classification fusion. */
  votes: Record<DetectionClass, number>;
}

export interface Person {
  id: string;
  pos: Vec2;
  heading: number;
  target: Vec2;
  pause: number;
  speed: number;
  /** Ticks left on site before the person heads off the road and leaves. */
  ttl: number;
  leaving: boolean;
}

export type DecisionKind = "hazard_response" | "unknown_object" | "blocked_route";

export const DECISION_OPTIONS = {
  hazard_response: ["wait", "reroute", "request_operator"],
  unknown_object: ["treat_as_obstacle", "proceed_slowly", "request_operator"],
  blocked_route: ["reroute", "request_clearing", "wait", "request_operator"],
} as const satisfies Record<DecisionKind, readonly string[]>;

export type DecisionChoice<K extends DecisionKind = DecisionKind> = (typeof DECISION_OPTIONS)[K][number];

export type ContextValue = number | string | boolean;

export interface DecisionRequest {
  id: string;
  tick: number;
  machineId: string;
  kind: DecisionKind;
  question: string;
  options: readonly string[];
  context: Record<string, ContextValue>;
  /** Track or target this decision is about. */
  subject: string | null;
  status: "pending" | "operator" | "resolved";
}

export type ProviderName = "rules" | "claude" | "jev" | "operator" | "replay";

export interface DecisionResult {
  requestId: string;
  choice: string;
  confidence: number;
  rationale: string;
  provider: ProviderName;
  latencyMs: number;
}

export type EventKind =
  | "info"
  | "plan"
  | "task"
  | "auction"
  | "safety"
  | "decision"
  | "operator"
  | "perception"
  | "traffic"
  | "warning";

export interface SimEvent {
  tick: number;
  kind: EventKind;
  machineId?: string;
  text: string;
}

export type Command =
  | { type: "applyPlan"; missionId: string; prompt: string; plan: MissionPlan; source: string }
  | { type: "cancelMission" }
  | { type: "resolveDecision"; result: DecisionResult }
  | { type: "spawnPerson"; cell: Cell }
  | { type: "removePeople" }
  | { type: "placeDebris"; cell: Cell }
  | { type: "breakMachine"; machineId: string }
  | { type: "repairMachine"; machineId: string }
  /** Airborne dust, 0 (clear) to 1 (heavy): shortens sensor range; the fleet slows to match. */
  | { type: "setDust"; level: number }
  /** Rain 0..1 and night: sensors see less, wet roads need longer to stop. */
  | { type: "setWeather"; rain?: number; night?: boolean }
  /** Drawn on the map: zones, roads, and machines sent somewhere. */
  | { type: "addZone"; zone: UserZone }
  | { type: "removeZone"; id: string }
  | { type: "buildRoad"; cells: Cell[] }
  | { type: "sendMachine"; machineId: string; cell: Cell | null }
  /** Switch every truck between diesel and battery-electric. */
  | { type: "setElectric"; on: boolean }
  | { type: "setComms"; machineId: string; seconds: number }
  /** Fail one of a machine's sensors (null: fixed on the spot). */
  | { type: "sensorFault"; machineId: string; sensor: SensorKind | null }
  | { type: "setManned"; on: boolean }
  | { type: "takeControl"; machineId: string; on: boolean }
  | { type: "drive"; machineId: string; throttle: number; steer: number }
  /** Declare a blast: the zone is cleared, fired after `seconds` once empty, then all-clear. */
  | { type: "scheduleBlast"; cell: Cell; radius: number; seconds: number }
  | { type: "cancelBlast" }
  /** A developing hydraulic fault: the machine's oil temperature starts climbing. */
  | { type: "injectFault"; machineId: string }
  /** Hand-over threshold for one kind of decision (e.g. applied from operator answers). */
  | { type: "setThreshold"; kind: DecisionKind; value: number; reason: string };

/**
 * A blast and its exclusion zone. While it is active no machine plans into the zone,
 * those inside leave, and it fires only when the countdown is over and nothing is inside.
 */
export interface BlastState {
  center: Cell;
  radius: number;
  phase: "clearing" | "fired";
  declaredTick: number;
  /** Earliest firing time. */
  fireTick: number;
  firedTick: number | null;
  /** All-clear time, once fired. */
  allClearTick: number | null;
  /** Why it hasn't fired although the countdown is over (shown and logged). */
  heldBy: string | null;
}

export interface TimedCommand {
  tick: number;
  command: Command;
}

export interface Metrics {
  tonnesDelivered: number;
  incidents: number;
  estops: number;
  decisions: number;
  operatorCalls: number;
  replans: number;
  /** Ticks with a mission running: the denominator for throughput and utilisation. */
  missionTicks: number;
  /** A moving machine passed a person within 7 m (ground truth), without an incident. */
  nearMisses: number;
  /** Energy put into electric trucks' batteries, kWh: in all, and during grid peaks. */
  chargedKwh: number;
  chargedPeakKwh: number;
}

/** Lidar measures distance in any light but can't tell what a thing is; cameras classify but need light. */
export type SensorKind = "lidar" | "camera";

/** A zone the operator drew on the map: keep out, or a lower speed limit (share of top speed). */
export interface UserZone {
  id: string;
  kind: "nogo" | "slow";
  rect: Rect;
  speed: number;
}

export type BlackBoxKind = "estop" | "incident" | "near_miss" | "sensor_fault";

/** What a machine knew and did at a safety event: the flight recorder's entry. */
export interface BlackBoxEntry {
  id: number;
  tick: number;
  kind: BlackBoxKind;
  machineId: string;
  /** Who or what else was involved (a person or machine id), if known. */
  other: string | null;
  text: string;
  /** How far the other party really was (m), from ground truth. */
  trueDistanceM: number | null;
  machine: { state: string; speedKmh: number; headingDeg: number; safetyFactor: number; thought: string; job: string; radio: boolean; manual: string | null; sensorFault?: SensorKind | null };
  /** What its sensors and the shared map had near it (within its sensor range). */
  perceived: Array<{ cls: string; distanceM: number; confidence: number; seenBy: string[] }>;
  /** People really within its sensor range that no track was within 1.5 m of. */
  unseen: Array<{ id: string; distanceM: number }>;
  dust: number;
  rain: number;
  night: boolean;
  lastDecision: string | null;
}
