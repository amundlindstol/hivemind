/**
 * The deterministic site simulation.
 *
 * Everything that happens is a function of (seed, timed commands). AI output
 * (plans, decisions) enters only through commands, so any run can be recorded
 * and replayed bit-for-bit without calling a model again.
 *
 * Layering inside a tick:
 *   commands -> people -> perception -> task bookkeeping + auction
 *   -> per machine: safety layer, decisions, job logic, motion -> incident check
 */
import type { MissionPlan, TaskSpec } from "../ai/schema";
import { DEFAULT_FLEET, type FleetEntry, createMachine } from "./fleet";
import {
  CELL_METERS,
  type Cell,
  type Grid,
  TERRAIN_COST,
  Terrain,
  type Vec2,
  cellCenter,
  NEIGHBORS8,
  cellKey,
  keyToCell,
  lineCells,
  wrapAngle,
} from "./grid";
import { findPath } from "./pathfinding";
import { DEFAULT_PERCEPTION, type PerceptionConfig, WorldModel } from "./perception";
import { Rng } from "./rng";
import {
  type ClearTargetDef,
  type DumpDef,
  type MaterialKind,
  type PileDef,
  type SiteDef,
  buildSite,
  type SiteId,
  rectContains,
} from "./site";
import { TrafficController } from "./traffic";
import {
  type BlastState,
  type Command,
  DECISION_OPTIONS,
  DT,
  type DecisionKind,
  type DecisionRequest,
  type DecisionResult,
  type EventKind,
  type Job,
  type Machine,
  type BlackBoxEntry,
  type BlackBoxKind,
  type Metrics,
  type Mission,
  type Person,
  type SimEvent,
  TICK_HZ,
  type TaskRuntime,
  type TimedCommand,
  type Track, type SensorKind, type UserZone } from "./types";

export interface SimOptions {
  seed?: number;
  fleet?: FleetEntry[];
  perception?: PerceptionConfig;
  /** Decisions below this confidence are handed to the remote operator. */
  operatorThreshold?: number;
  /** Which demo site to run on (default: the quarry). */
  site?: SiteId;
}

export interface PileState {
  def: PileDef;
  tonnes: number;
  initialTonnes: number;
  servedBy: string | null;
}

export interface DumpState {
  def: DumpDef;
  received: Record<MaterialKind, number>;
}

export interface ClearTargetState {
  def: ClearTargetDef;
  cleared: boolean;
  dynamic: boolean;
  /** Tonnes of rock still to dig out, and how much there was. */
  rock: number;
  total: number;
  /** No truck could reach the excavator: it carries the rock off the road itself, bucket by bucket. */
  sideCast: boolean;
  /** The heap it is piling on, and the tonnes on it so far. */
  heap: Cell | null;
  heapFill: number;
  /** Ticks the excavator has waited at the face with no truck able to come. */
  noTruckTicks: number;
}

/** Rock in one cell of a rockfall or debris: about a quarter of a truckload. */
export const DEBRIS_TONNES_PER_CELL = 7;
/** One bucket of rock from the face to the truck. */
const DEBRIS_CYCLE_S = 6;
/** How long an excavator waits for a truck that none can reach before piling the rock aside. */
const SIDE_CAST_AFTER_TICKS = 300;

function clearTargetState(def: ClearTargetDef, dynamic: boolean): ClearTargetState {
  const total = def.cells.length * DEBRIS_TONNES_PER_CELL;
  return { def, cleared: false, dynamic, rock: total, total, sideCast: false, noTruckTicks: 0, heap: null, heapFill: 0 };
}

/**
 * Battery-electric haulers. Charge and drain are in battery fractions per tick, at the same
 * game speed as the diesel tanks; kWh figures scale them to a real pack for the business case.
 */
export const EV = {
  packKwh: 500,
  /** Drain per tick at full speed, flat, empty (diesel trucks: 1e-4). */
  drain: 1.5e-4,
  /** Share of the driving energy won back going down a ramp. */
  regen: 0.6,
  /** Charge per tick from one charger at full power (25 s from empty). */
  chargeRate: 0.004,
  chargerKw: 600,
  /** The site connection, in full-power chargers: off-peak and during a peak. */
  connection: 1.5,
  peakConnection: 0.6,
  /** Grid peak: ticks 3000..4800 of every 6000 (minutes 5 to 8 of every 10). */
  period: 6000,
  peakStart: 3000,
  peakTicks: 1800,
  peakPriceFactor: 3,
  reserve: 0.3,
  peakReserve: 0.16,
  /** Ahead of a peak, idle trucks below this charge up. */
  prePeakTicks: 1500,
  prePeakBelow: 0.7,
  /** During a peak, a truck already charging stops once it has this much. */
  stopAtPeakAbove: 0.5,
  full: 0.97,
};

export const SAFETY = {
  stopDistance: 2.2,
  slowDistance: 5,
  frontArc: (75 * Math.PI) / 180,
  closeStop: 1.3,
  resumeTicks: 15,
  hazardDecisionTicks: 60,
};

const MAX_EVENTS = 400;
/** Gentle braking for traffic, in cells/s² (emergency stops for people are harder). */
const COMFORT_DECEL = 0.7;
/** Route cost per 45° of turn (a cell of road costs 1). */
const TURN_COST = 0.6;
/** How many cells past the next one a machine looks along its path to slow down in time. */
const LOOKAHEAD_CELLS = 3;
/** Following a moving machine, keep this far (cells) behind it: its own cell and the one it holds next. */
const FOLLOW_GAP = 2;
/** Empty mass in tonnes, for the energy thrown away by braking (a load adds its own tonnes). */
export const EMPTY_TONNES: Record<Machine["kind"], number> = { truck: 70, loader: 50, excavator: 50, water: 30, drone: 0 };
const MAX_JOURNAL = 4000;

/** How long a person stays in the work area before leaving (60 s). */
const PERSON_TTL_TICKS = 600;

export class Simulation {
  readonly site: SiteDef;
  readonly truth: Grid;
  readonly world: WorldModel;
  readonly traffic: TrafficController;
  readonly rng: Rng;
  readonly seed: number;
  readonly operatorThreshold: number;
  /** Per-kind hand-over thresholds that replace the default (see setThreshold). */
  readonly kindThresholds: Partial<Record<DecisionKind, number>> = {};

  tick = 0;
  readonly machines: Machine[];
  readonly people: Person[] = [];
  readonly piles: PileState[];
  readonly dumps: DumpState[];
  readonly clearTargets: ClearTargetState[];
  mission: Mission | null = null;
  tasks: TaskRuntime[] = [];
  readonly decisions = new Map<string, DecisionRequest>();
  readonly decisionLog: Array<{ request: DecisionRequest; result: DecisionResult; escalated: boolean }> = [];
  readonly events: SimEvent[] = [];
  /** Notable events (not traffic, auction or perception chatter), kept longer for the shift report. */
  readonly journal: SimEvent[] = [];
  /** Tick of the oldest event the journal still holds (0 if nothing was dropped). */
  journalFrom = 0;
  readonly metrics: Metrics = { tonnesDelivered: 0, incidents: 0, estops: 0, decisions: 0, operatorCalls: 0, replans: 0, missionTicks: 0, nearMisses: 0, chargedKwh: 0, chargedPeakKwh: 0 };
  /** Flight recorder: a snapshot at every e-stop, incident and near miss (newest last, capped). */
  readonly blackbox: BlackBoxEntry[] = [];
  private blackboxSerial = 0;
  readonly recorded: TimedCommand[] = [];
  /** Airborne dust, 0..1 (see setDust). */
  dust = 0;
  /** The ground machine the drone is flying ahead of, if any (see escort). */
  escortOf: string | null = null;
  /** Rain, 0..1, and darkness (see setWeather). */
  rain = 0;
  night = false;
  private readonly routeStallCache = new Map<string, string | null>();
  /** User-placed debris: cell key -> original terrain (truth only, until perceived). */
  readonly placedDebris = new Map<number, Terrain>();
  /** Cells where an excavator piled rock beside the road because no truck could come. */
  readonly spoilHeaps = new Set<number>();
  /** Each machine's speed at the end of the last tick, to count energy lost braking. */
  private readonly lastSpeed = new Map<string, number>();

  private pending: Command[] = [];
  private noGo = new Set<number>();
  /** Zones the operator drew; their no-go cells, and a counter that changes whenever any no-go changes. */
  readonly userZones: UserZone[] = [];
  /** When each machine last logged crossing a no-go zone to get out of a pocket. */
  private readonly escapeLogged = new Map<string, number>();
  private userNoGo = new Set<number>();
  private noGoVersion = 0;
  /** The current blast, if any, and the cells of its exclusion zone while it is active. */
  blast: BlastState | null = null;
  readonly blastCells = new Set<number>();
  /** Bumped whenever the zone appears or lifts: route caches key on it. */
  private blastSerial = 0;
  private nextDecisionId = 1;
  private nextPersonId = 1;
  private nextDebrisTarget = 1;
  private readonly dismissed = new Set<string>();
  private readonly incidentCooldown = new Map<string, number>();
  /** Pairs (autonomous:manual) that were already close when the operator took over. */
  private readonly closeAtTakeover = new Set<string>();
  /** Cells just outside one-lane corridors: waiting there blocks the exit. */
  private readonly corridorMouths = new Set<number>();
  /** True while driving to a hold cell, so a missing route there raises no decision. */
  private holding = false;
  private readonly pathCostCache = new Map<string, number>();
  private pathCostVersion = "";
  private slowUntil = new Map<string, number>();
  /** Set by the host when time passes without the sim being stepped. */
  listeners: Array<(e: SimEvent) => void> = [];

  constructor(opts: SimOptions = {}) {
    this.seed = opts.seed ?? 42;
    this.operatorThreshold = opts.operatorThreshold ?? 0.55;
    this.rng = new Rng(this.seed);
    this.site = buildSite(opts.site ?? "quarry");
    this.truth = this.site.grid.clone();
    this.world = new WorldModel(this.truth, opts.perception ?? DEFAULT_PERCEPTION);
    this.traffic = new TrafficController(this.site.corridors);
    for (const c of this.site.corridors) {
      const inside = new Set(c.cells.map((x) => cellKey(x.x, x.y)));
      for (const cell of c.cells)
        for (const [dx, dy] of NEIGHBORS8) {
          const k = cellKey(cell.x + dx, cell.y + dy);
          if (!inside.has(k) && this.truth.passable(cell.x + dx, cell.y + dy)) this.corridorMouths.add(k);
        }
    }
    this.piles = this.site.piles.map((def) => ({ def, tonnes: def.tonnes, initialTonnes: def.tonnes, servedBy: null }));
    this.dumps = this.site.dumps.map((def) => ({ def, received: { gravel: 0, sand: 0, rock: 0 } }));
    this.clearTargets = this.site.clearTargets.map((def) => clearTargetState(def, false));

    const fleet = opts.fleet ?? DEFAULT_FLEET;
    const groundSpots = [...this.site.parking];
    this.machines = fleet.map((entry) => {
      const home = entry.kind === "drone" ? { ...this.site.droneHome } : (groundSpots.shift() ?? { x: 2, y: 30 });
      const m = createMachine(entry, home);
      if (!m.spec.flies) this.traffic.tryReserve(m.id, m.cell);
      return m;
    });
    this.log("info", `Site "${this.site.name}" online with ${this.machines.length} machines.`);
  }

  // ---------------------------------------------------------------- commands

  enqueue(command: Command): void {
    this.pending.push(command);
  }

  /** Commands enqueued but not applied yet (they apply at the current tick). */
  queued(): readonly Command[] {
    return this.pending;
  }

  /** Every command so far, including queued ones, as a timed log: enough to rebuild this exact state. */
  history(): TimedCommand[] {
    return [...this.recorded, ...this.pending.map((command) => ({ tick: this.tick, command }))].map((c) => structuredClone(c));
  }

  /** Advance one fixed timestep. */
  step(): void {
    const cmds = this.pending;
    this.pending = [];
    for (const c of cmds) {
      this.recorded.push({ tick: this.tick, command: structuredClone(c) });
      this.apply(c);
    }

    this.updateBlast();
    this.updatePeople();
    this.updatePerception();
    this.updateTasks();
    if (this.tick % 10 === 0) {
      this.upkeep();
      this.auction();
      this.escort();
    }
    for (const m of this.machines) this.updateMachine(m);
    for (const m of this.machines) this.wear(m);
    for (const m of this.machines) {
      // Energy thrown away braking: kinetic energy the engine had put in, lost as heat.
      const was = this.lastSpeed.get(m.id) ?? 0;
      if (m.speed < was && !m.spec.flies) {
        const v1 = was * CELL_METERS;
        const v2 = Math.max(0, m.speed) * CELL_METERS;
        m.stats.brakeMj += (0.5 * (EMPTY_TONNES[m.kind] + (m.load?.tonnes ?? 0)) * 1000 * (v1 * v1 - v2 * v2)) / 1e6;
      }
      this.lastSpeed.set(m.id, Math.max(0, m.speed));
    }
    this.pruneReservations();
    if (this.missionActive()) {
      this.metrics.missionTicks++;
      for (const m of this.machines) m.stats.stateTicks[m.state] = (m.stats.stateTicks[m.state] ?? 0) + 1;
    }
    this.checkIncidents();
    this.tick++;
  }

  private apply(c: Command): void {
    switch (c.type) {
      case "applyPlan":
        this.applyPlan(c.missionId, c.prompt, c.plan, c.source);
        break;
      case "cancelMission":
        this.cancelMission();
        break;
      case "resolveDecision":
        this.resolveDecision(c.result);
        break;
      case "spawnPerson":
        this.spawnPerson(c.cell);
        break;
      case "removePeople":
        this.people.length = 0;
        this.log("info", "All people left the site.");
        break;
      case "placeDebris":
        this.placeDebris(c.cell);
        break;
      case "breakMachine":
        this.breakMachine(c.machineId);
        break;
      case "sensorFault":
        this.setSensorFault(c.machineId, c.sensor);
        break;
      case "addZone":
        this.addZone(c.zone);
        break;
      case "removeZone":
        this.removeZone(c.id);
        break;
      case "buildRoad":
        this.buildRoad(c.cells);
        break;
      case "sendMachine":
        this.sendMachine(c.machineId, c.cell);
        break;
      case "setElectric":
        this.setElectric(c.on);
        break;
      case "setWeather":
        this.setWeather(c.rain, c.night);
        break;
      case "setDust":
        this.setDust(c.level);
        break;
      case "setComms":
        this.setComms(c.machineId, c.seconds);
        break;
      case "setManned":
        this.setManned(c.on);
        break;
      case "takeControl":
        this.takeControl(c.machineId, c.on);
        break;
      case "setThreshold": {
        const v = Math.max(0.3, Math.min(0.95, c.value));
        const was = this.thresholdFor(c.kind);
        this.kindThresholds[c.kind] = v;
        this.log("operator", `Hand-over threshold for ${c.kind.replace(/_/g, " ")} decisions: ${was.toFixed(2)} → ${v.toFixed(2)}. ${c.reason}`);
        break;
      }
      case "injectFault": {
        const m = this.machine(c.machineId);
        if (m && !m.spec.flies && m.kind !== "water" && !m.broken && !m.fault) {
          m.fault = true;
          this.log("info", `${m.name}: a hydraulic fault is developing. Nobody knows yet; the oil temperature will tell.`, m.id);
        }
        break;
      }
      case "scheduleBlast":
        this.scheduleBlast(c.cell, c.radius, c.seconds);
        break;
      case "cancelBlast":
        if (this.blast) this.endBlast(`Blast at (${this.blast.center.x},${this.blast.center.y}) called off. The zone is open again.`);
        break;
      case "drive": {
        const m = this.machine(c.machineId);
        if (m?.manual?.by === "operator") {
          m.manual.throttle = Math.max(-1, Math.min(1, c.throttle));
          m.manual.steer = Math.max(-1, Math.min(1, c.steer));
        }
        break;
      }
      case "repairMachine": {
        const m = this.machine(c.machineId);
        if (m?.broken) {
          m.broken = false;
          m.fault = false;
          m.hydTemp = 50;
          m.state = "idle";
          m.thought = "Repaired and back in service.";
          this.log("info", `${m.name} repaired and back in service.`, m.id);
        }
        break;
      }
    }
  }

  // ----------------------------------------------------------------- queries

  machine(id: string): Machine | undefined {
    return this.machines.find((m) => m.id === id);
  }

  pile(id: string): PileState | undefined {
    return this.piles.find((p) => p.def.id === id);
  }

  dump(id: string): DumpState | undefined {
    return this.dumps.find((d) => d.def.id === id);
  }

  clearTarget(id: string): ClearTargetState | undefined {
    return this.clearTargets.find((t) => t.def.id === id);
  }

  /** Ids the planner may reference as clear targets right now. */
  openClearTargetIds(): string[] {
    return this.clearTargets.filter((t) => !t.cleared).map((t) => t.def.id);
  }

  pendingDecisionRequests(): DecisionRequest[] {
    return [...this.decisions.values()].filter((d) => d.status === "pending");
  }

  operatorRequests(): DecisionRequest[] {
    return [...this.decisions.values()].filter((d) => d.status === "operator");
  }

  /** Confidence below which a decision of this kind goes to the remote operator. */
  thresholdFor(kind: DecisionKind): number {
    return this.kindThresholds[kind] ?? this.operatorThreshold;
  }

  isNoGo(x: number, y: number): boolean {
    return this.noGoHas(cellKey(x, y));
  }

  /** No-go for planning: the mission's zones plus an active blast's exclusion zone. */
  private noGoHas(k: number): boolean {
    return this.noGo.has(k) || this.userNoGo.has(k) || this.blastCells.has(k);
  }

  get seconds(): number {
    return this.tick / TICK_HZ;
  }

  missionActive(): boolean {
    return this.mission !== null && this.mission.doneTick === null;
  }

  // ------------------------------------------------------------------ events

  log(kind: EventKind, text: string, machineId?: string): void {
    const e: SimEvent = { tick: this.tick, kind, text };
    if (machineId) e.machineId = machineId;
    this.events.push(e);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    if (kind !== "traffic" && kind !== "auction" && kind !== "perception" && kind !== "decision") {
      this.journal.push(e);
      if (this.journal.length > MAX_JOURNAL) {
        this.journal.splice(0, this.journal.length - MAX_JOURNAL);
        this.journalFrom = this.journal[0]!.tick;
      }
    }
    for (const l of this.listeners) l(e);
  }

  // ----------------------------------------------------------------- mission

  private applyPlan(missionId: string, prompt: string, plan: MissionPlan, source: string): void {
    if (this.missionActive()) this.cancelMission(true);
    this.mission = { id: missionId, prompt, plan, source, startedTick: this.tick, doneTick: null };
    this.tasks = plan.tasks.map((spec) => ({
      spec,
      status: "blocked",
      progress: 0,
      delivered: 0,
      inFlight: 0,
      assignees: [],
      note: "",
      startedTick: null,
      doneTick: null,
    }));
    this.noGo = new Set();
    for (const zid of plan.noGoZones) {
      const z = this.site.zones.find((zz) => zz.id === zid);
      if (!z) continue;
      for (let y = z.rect.y0; y <= z.rect.y1; y++) for (let x = z.rect.x0; x <= z.rect.x1; x++) this.noGo.add(cellKey(x, y));
    }
    for (const m of this.machines) m.mapVersion = -1; // force replans with new no-go zones
    this.log("plan", `Mission ${missionId} (${source}): ${plan.summary}`);
    for (const t of plan.tasks) this.log("plan", `  task ${t.id}: ${describeTask(t)}`);
    if (plan.noGoZones.length) this.log("plan", `  no-go zones: ${plan.noGoZones.join(", ")}`);
  }

  private cancelMission(replaced = false): void {
    if (!this.mission) return;
    for (const t of this.tasks) if (t.status !== "done") t.status = "cancelled";
    for (const m of this.machines) {
      if (m.job && m.job.type !== "park") this.abortJob(m, "mission " + (replaced ? "replaced" : "cancelled"));
    }
    this.mission.doneTick = this.tick;
    this.noGo = new Set();
    this.log("plan", `Mission ${this.mission.id} ${replaced ? "replaced by a new plan" : "cancelled"}.`);
  }

  /** Add a task to the running mission (used by decisions like request_clearing). */
  addTask(spec: TaskSpec, reason: string): void {
    if (!this.mission || this.mission.doneTick !== null) {
      this.mission = {
        id: `auto-${this.tick}`,
        prompt: reason,
        plan: { summary: reason, tasks: [], noGoZones: [], notes: "" },
        source: "fleet",
        startedTick: this.tick,
        doneTick: null,
      };
      this.tasks = [];
    }
    this.mission.plan.tasks.push(spec);
    this.tasks.push({ spec, status: "blocked", progress: 0, delivered: 0, inFlight: 0, assignees: [], note: "", startedTick: null, doneTick: null });
    this.log("task", `Added task ${spec.id}: ${describeTask(spec)} (${reason})`);
  }

  private task(id: string): TaskRuntime | undefined {
    return this.tasks.find((t) => t.spec.id === id);
  }

  /**
   * Tonnes committed to trucks on each haul task, recounted from the trucks' own jobs:
   * the planned load until loaded, then what the truck actually carries. Incremental
   * bookkeeping leaked when a trip was aborted while tipping (the job timer then counts
   * ticks, not tonnes), which left a task waiting forever for tonnes nobody carried.
   */
  private recountInFlight(): void {
    for (const t of this.tasks) t.inFlight = 0;
    for (const m of this.machines) {
      if (m.job?.type !== "haul") continue;
      const t = this.task(m.job.taskId);
      if (!t) continue;
      const tipping = m.job.phase === "to_dump" || m.job.phase === "dumping";
      t.inFlight += tipping ? (m.load?.tonnes ?? 0) : m.job.timer;
    }
  }

  private updateTasks(): void {
    this.recountInFlight();
    if (!this.mission) return;
    const terminal = (s: TaskRuntime["status"]) => s === "done" || s === "failed" || s === "cancelled";
    for (const t of this.tasks) {
      if (t.status === "blocked") {
        const ready = t.spec.dependsOn.every((d) => {
          const dep = this.task(d);
          return !dep || dep.status === "done";
        });
        const failedDep = t.spec.dependsOn.some((d) => {
          const dep = this.task(d);
          return dep && (dep.status === "failed" || dep.status === "cancelled");
        });
        if (failedDep) {
          t.status = "failed";
          t.note = "a dependency failed";
          this.log("task", `Task ${t.spec.id} cannot start: a dependency failed.`);
        } else if (ready) {
          t.status = "open";
          this.log("task", `Task ${t.spec.id} is ready.`);
        }
      }
      if (t.status !== "open" && t.status !== "active") continue;
      t.assignees = this.machines.filter((m) => jobTaskId(m.job) === t.spec.id).map((m) => m.id);
      if (t.assignees.length > 0 && t.status === "open") {
        t.status = "active";
        t.startedTick ??= this.tick;
      }
      const spec = t.spec;
      this.noteStall(t);
      if (spec.kind === "haul") {
        const pile = this.pile(spec.from)!;
        t.progress = Math.min(1, t.delivered / spec.tonnes);
        if (t.delivered >= spec.tonnes - 0.01) this.finishTask(t, `${t.delivered.toFixed(0)} t delivered`);
        else if (pile.tonnes <= 0.01 && t.inFlight <= 0.01 && !this.machines.some((m) => jobTaskId(m.job) === spec.id && m.load)) {
          this.finishTask(t, `pile ${pile.def.id} exhausted after ${t.delivered.toFixed(0)} t`);
        }
      } else if (spec.kind === "clear") {
        const target = this.clearTarget(spec.target);
        if (!target) {
          t.status = "failed";
          t.note = "unknown target";
        } else if (target.cleared) this.finishTask(t, "cleared");
        else t.progress = 1 - target.rock / target.total;
      } else if (spec.kind === "park") {
        const others = this.tasks.filter((o) => o !== t && !terminal(o.status));
        const allParked = this.machines.every(
          (m) => m.broken || m.manual !== null || (m.job?.type === "park" && m.state === "parked") || m.spec.flies && m.state === "parked",
        );
        if (others.length === 0 && allParked) this.finishTask(t, "all machines parked");
      }
    }
    if (this.mission.doneTick === null && this.tasks.length > 0 && this.tasks.every((t) => terminal(t.status))) {
      this.mission.doneTick = this.tick;
      const ok = this.tasks.filter((t) => t.status === "done").length;
      this.log("plan", `Mission ${this.mission.id} finished: ${ok}/${this.tasks.length} tasks done in ${((this.tick - this.mission.startedTick) / TICK_HZ).toFixed(0)} s.`);
    }
  }

  /**
   * A task nobody can do shouldn't look like it's just slow. Two causes are detected:
   * every capable machine is broken, or a broken machine blocks the only route (e.g. a
   * hauler dead on the one-lane ramp). The note is set once and cleared after a repair.
   */
  private noteStall(t: TaskRuntime): void {
    const STALL = "stalled: ";
    // Route checks run A*, so only re-evaluate twice a second; the note persists in between.
    if (this.tick % 5 !== 0) return;
    const BLAST = "waiting: blast";
    const blastNote = this.blastNote(t);
    if (blastNote) {
      if (t.note !== blastNote) t.note = blastNote;
      return;
    }
    if (t.note.startsWith(BLAST)) t.note = "";
    const reason = this.stallReason(t);
    if (reason) {
      const note = `${STALL}${reason}`;
      if (t.note !== note) {
        t.note = note;
        this.log("task", `Task ${t.spec.id} is ${note}`);
      }
    } else if (t.note.startsWith(STALL)) {
      t.note = "";
      this.log("task", `Task ${t.spec.id} can continue.`);
    }
    // Nobody on it because every truck is on other work (priorities, or trucks out of service).
    const BUSY = "waiting: every truck is busy";
    if (!t.note || t.note.startsWith(BUSY)) {
      let note = "";
      if (t.spec.kind === "haul" && !this.machines.some((m) => m.kind === "truck" && jobTaskId(m.job) === t.spec.id)) {
        const elsewhere = [...new Set(this.machines.filter((m) => m.kind === "truck" && m.job?.type === "haul").map((m) => jobTaskId(m.job)!))].sort();
        const free = this.machines.some((m) => m.kind === "truck" && this.isAvailable(m) && (!m.job || m.job.type === "park"));
        if (elsewhere.length && !free) note = `${BUSY} on ${elsewhere.join(" and ")}`;
      }
      if (t.note !== note) t.note = note;
    }
    // Machines the operator has parked somewhere are out of the auction: say so when the task misses them.
    const HELD = "waiting: held by the operator: ";
    if (t.spec.kind === "haul" && t.status === "active" && (!t.note || t.note.startsWith(HELD))) {
      const held = (kinds: Machine["kind"][]) => this.machines.filter((m) => kinds.includes(m.kind) && m.stay && !m.broken).map((m) => m.id);
      const from = t.spec.from;
      const hauling = this.machines.some((m) => m.kind === "truck" && m.job?.type === "haul" && m.job.taskId === t.spec.id);
      const serving = this.machines.filter((m) => m.job?.type === "serve" && m.job.pileId === from);
      const loading = serving.some((m) => m.job?.type === "serve" && m.job.phase === "working");
      const ids = [...(hauling ? [] : held(["truck"])), ...(loading ? [] : held(["loader", "excavator"]))];
      const coming = loading ? [] : serving.map((m) => m.id);
      const note = ids.length ? `${HELD}${ids.join(", ")}.${coming.length ? ` ${coming.join(", ")} on the way to load instead.` : " Release to speed this up."}` : "";
      if (t.note !== note) t.note = note;
    }
    // Not stuck, but slow: say why, so a quiet task is never a mystery.
    const SLOW = "slowed: ";
    if (!t.note || t.note.startsWith(SLOW)) {
      const truck = this.machines.find((m) => m.kind === "truck");
      // Weather only: one truck with a failed sensor doesn't slow the task's other trucks.
      const f = truck ? this.speedForReach(truck, this.weatherFactor(truck)) * this.tractionFactor() : 1;
      const why = [this.dust > 0 && "dust", this.rain > 0 && "rain", this.night && "darkness"].filter(Boolean).join(" and ");
      const note = t.status === "active" && f < 1 ? `${SLOW}${why || "poor sight"}, machines at ${Math.round(f * 100)}% speed to stop within sight` : "";
      if (t.note !== note) t.note = note;
    }
  }

  private stallReason(t: TaskRuntime): string | null {
    // Each role needs at least one working machine of one of its kinds. Excavators can load trucks too.
    const roles: Partial<Record<TaskSpec["kind"], Array<{ role: string; kinds: Machine["kind"][] }>>> = {
      haul: [
        { role: "truck", kinds: ["truck"] },
        { role: "loader or excavator", kinds: ["loader", "excavator"] },
      ],
      clear: [{ role: "excavator", kinds: ["excavator"] }],
      survey: [{ role: "drone", kinds: ["drone"] }],
    };
    const need = roles[t.spec.kind];
    if (!need) return null;
    const missing = need.filter((r) => this.machines.every((m) => !r.kinds.includes(m.kind) || this.offline(m)));
    if (missing.length) {
      // Only radio loss among them: it comes back by itself, so say when.
      const down = this.machines.filter((m) => missing.some((r) => r.kinds.includes(m.kind)));
      if (down.every((m) => !m.broken && m.commsLost)) {
        const back = Math.ceil((Math.min(...down.map((m) => m.commsLost!.until)) - this.tick) / TICK_HZ);
        return `no ${missing.map((r) => r.role).join(" or ")} with a radio link. The first link is back in about ${back} s.`;
      }
      return `no working ${missing.map((r) => r.role).join(", no working ")}. Repair one or cancel the mission.`;
    }

    if (t.spec.kind !== "haul") return null;
    const broken = this.machines.filter((m) => m.broken && !m.spec.flies);
    if (!broken.length) return null;
    const pile = this.pile(t.spec.from);
    const dump = this.dump(t.spec.to);
    if (!pile || !dump) return null;
    // The answer only changes with the map, the no-go zones or the broken machines.
    const key = `${t.spec.id}|${this.world.version}|${this.noGo.size}:${this.noGoVersion}:${this.blastSerial}|${broken.map((m) => `${m.id}@${m.cell.x},${m.cell.y}`).join(";")}`;
    const cached = this.routeStallCache.get(key);
    if (cached !== undefined) return cached;
    const reason = this.brokenBlockers(pile, dump, broken);
    if (this.routeStallCache.size > 64) this.routeStallCache.clear();
    this.routeStallCache.set(key, reason);
    return reason;
  }

  private brokenBlockers(pile: PileState, dump: DumpState, broken: Machine[]): string | null {
    const brokenAt = new Map(broken.map((m) => [cellKey(m.cell.x, m.cell.y), m.id]));
    const blockers = new Set<string>();
    const check = (from: Cell, to: Cell) => {
      const base = (x: number, y: number) => !this.world.believedPassable(x, y) || (this.noGoHas(cellKey(x, y)) && !(x === to.x && y === to.y));
      if (!findPath(this.world.known, from, to, { isBlocked: base })) return; // blocked anyway: not the broken machines' fault
      if (findPath(this.world.known, from, to, { isBlocked: (x, y) => base(x, y) || brokenAt.has(cellKey(x, y)) })) return;
      // Which broken machines matter: those whose removal alone reopens the route.
      for (const [k, id] of brokenAt) {
        const others = (x: number, y: number) => base(x, y) || (brokenAt.has(cellKey(x, y)) && cellKey(x, y) !== k);
        if (findPath(this.world.known, from, to, { isBlocked: others })) blockers.add(id);
      }
      if (!blockers.size) for (const id of brokenAt.values()) blockers.add(id);
    };
    check(pile.def.truckSpot, dump.def.dumpSpot);
    // Trucks start their trips from the depot side of the site.
    const truck = this.machines.find((m) => m.kind === "truck" && !m.broken);
    if (truck && !blockers.size) check(truck.home, pile.def.truckSpot);
    if (!blockers.size) return null;
    const ids = [...blockers].sort();
    return `broken ${ids.join(" and ")} ${ids.length > 1 ? "block" : "blocks"} the only route. Repair or recover ${ids.length > 1 ? "them" : "it"}.`;
  }

  private finishTask(t: TaskRuntime, note: string): void {
    t.status = "done";
    t.progress = 1;
    t.note = note;
    t.doneTick = this.tick;
    this.log("task", `Task ${t.spec.id} done: ${note}.`);
  }

  // ----------------------------------------------------------------- auction

  /** Machines free to take new work. */
  private isAvailable(m: Machine): boolean {
    if (this.offline(m) || m.pendingDecision || m.stay) return false;
    if (this.needsUpkeep(m)) return false;
    if (!m.job) return true;
    return m.job.type === "park" || m.job.type === "patrol";
  }

  /**
   * Contract-net style allocation: every open task is announced, available
   * machines bid their estimated cost, and the cheapest bids win greedily.
   * Fully deterministic, no LLM involved: this is the "hive".
   */
  private auction(): void {
    // Machines the operator sent somewhere go back there after any errand (fuel, workshop).
    for (const m of this.machines) {
      if (m.stay && !m.job && !this.offline(m) && !m.pendingDecision) m.job = { type: "park", taskId: null, spot: m.stay };
    }
    if (!this.missionActive()) {
      this.standDown();
      this.parkIdle();
      return;
    }
    const open = this.tasks.filter((t) => t.status === "open" || t.status === "active");

    // 1) Clear tasks -> excavator.
    for (const t of open) {
      if (t.spec.kind !== "clear") continue;
      if (this.machines.some((m) => m.job?.type === "clear" && m.job.taskId === t.spec.id)) continue;
      const target = this.clearTarget(t.spec.target);
      if (!target || target.cleared) continue;
      if (this.blastCells.has(cellKey(target.def.workSpot.x, target.def.workSpot.y))) continue;
      // An excavator stuck on its way to a clear job it can't reach may switch to one it can
      // (e.g. debris on the ramp cuts it off from the north rockfall, but it can reach the ramp).
      const strandedOnClear = (m: Machine) => {
        if (m.job?.type !== "clear" || m.job.phase !== "to_spot" || m.path.length > 0) return false;
        const theirs = this.clearTarget(m.job.targetId);
        return !!theirs && !Number.isFinite(this.cost(m.cell, theirs.def.workSpot));
      };
      const exc = this.machines
        .filter((m) => m.kind === "excavator" && !this.offline(m) && !m.pendingDecision && (this.isAvailable(m) || m.job?.type === "serve" || strandedOnClear(m)))
        .filter((m) => Number.isFinite(this.cost(m.cell, target.def.workSpot)) || !strandedOnClear(m))
        .sort((a, b) => this.cost(a.cell, target.def.workSpot) - this.cost(b.cell, target.def.workSpot))[0];
      if (!exc) {
        if (!t.note.startsWith("stalled")) t.note = "waiting for a free excavator";
        continue;
      }
      if (exc.job) this.abortJob(exc, "reassigned to clearing");
      t.note = "";
      exc.job = { type: "clear", taskId: t.spec.id, targetId: target.def.id, phase: "to_spot", progress: 1 - target.rock / target.total, timer: 0 };
      exc.thought = `Assigned to clear ${target.def.name}.`;
      this.log("auction", `${exc.name} assigned to ${t.spec.id} (${target.def.name}).`, exc.id);
    }

    // 1b) A truck to carry the rock away from each excavator that is clearing, before any haul trip.
    this.assignMuckTrucks();

    // 2) Survey tasks -> drone.
    for (const t of open) {
      if (t.spec.kind !== "survey") continue;
      if (this.machines.some((m) => jobTaskId(m.job) === t.spec.id)) continue;
      const zoneId = t.spec.zone;
      const drone = this.machines.find((m) => m.spec.flies && this.isAvailable(m));
      const zone = this.site.zones.find((z) => z.id === zoneId);
      if (!drone || !zone) continue;
      drone.job = { type: "survey", taskId: t.spec.id, waypoints: lawnmower(zone.rect), index: 0 };
      drone.thought = `Surveying ${zone.name}.`;
      this.log("auction", `${drone.name} assigned to survey ${zone.name}.`, drone.id);
    }

    // 3) Haul trips -> trucks.
    this.recountInFlight();
    const haulTasks = open.filter((t) => t.spec.kind === "haul");
    const trucks = this.machines.filter((m) => m.kind === "truck" && this.isAvailable(m));
    for (const tr of trucks) if (tr.load) this.disposeLeftover(tr);
    const bidders = trucks.filter((t) => !t.job || t.job.type === "park");
    interface Bid {
      truck: Machine;
      task: TaskRuntime;
      bid: number;
    }
    const bids: Bid[] = [];
    for (const task of haulTasks) {
      const spec = task.spec as Extract<TaskSpec, { kind: "haul" }>;
      const pile = this.pile(spec.from)!;
      if (pile.tonnes <= 0.01) continue;
      const remaining = spec.tonnes - task.delivered - task.inFlight;
      if (remaining <= 0.5) continue;
      const queue = this.machines.filter((m) => m.job?.type === "haul" && m.job.pileId === spec.from).length;
      for (const truck of bidders) {
        const travel = this.cost(truck.cell, pile.def.truckSpot);
        if (!Number.isFinite(travel)) continue;
        bids.push({ truck, task, bid: travel + queue * 12 - spec.priority * 6 });
      }
    }
    if (this.tick % 50 === 0) this.unblockPiles(haulTasks, bidders, bids);
    bids.sort((a, b) => a.bid - b.bid || a.truck.id.localeCompare(b.truck.id));
    const awarded = new Set<string>();
    for (const b of bids) {
      if (awarded.has(b.truck.id)) continue;
      const spec = b.task.spec as Extract<TaskSpec, { kind: "haul" }>;
      const pile = this.pile(spec.from)!;
      const working = this.machines.filter((m) => jobTaskId(m.job) === spec.id).length;
      if (working >= spec.maxTrucks) continue;
      const remaining = Math.min(spec.tonnes - b.task.delivered - b.task.inFlight, pile.tonnes - this.pileCommitted(spec.from));
      if (remaining <= 0.5) continue;
      const planned = Math.min(b.truck.spec.capacity, remaining);
      b.task.inFlight += planned;
      b.truck.job = { type: "haul", taskId: spec.id, pileId: spec.from, dumpId: spec.to, phase: "to_pile", timer: planned, spot: this.chooseTruckSpot(b.truck, pile) };
      awarded.add(b.truck.id);
      const rivals = bids.filter((x) => x.task === b.task && x.truck !== b.truck && !awarded.has(x.truck.id)).slice(0, 2);
      const rivalText = rivals.length ? ` vs ${rivals.map((r) => `${r.truck.id} ${r.bid.toFixed(0)}`).join(", ")}` : "";
      b.truck.thought = `Won a ${planned.toFixed(0)} t trip on ${spec.id} (bid ${b.bid.toFixed(0)}${rivalText}). Heading to ${pile.def.name}.`;
      this.log("auction", `${b.truck.id} won ${spec.id} trip: bid ${b.bid.toFixed(0)}${rivalText}.`, b.truck.id);
    }

    // 4) Loaders to piles that need service.
    const needed = new Set<string>();
    for (const t of haulTasks) {
      const spec = t.spec as Extract<TaskSpec, { kind: "haul" }>;
      if (this.pile(spec.from)!.tonnes > 0.01) needed.add(spec.from);
    }
    for (const m of this.machines) if (m.job?.type === "haul" && m.job.phase !== "to_dump" && m.job.phase !== "dumping") needed.add(m.job.pileId);
    for (const p of this.piles) {
      const server = p.servedBy ? this.machine(p.servedBy) : undefined;
      if (server && (server.broken || server.job?.type !== "serve" || server.job.pileId !== p.def.id)) p.servedBy = null;
      if (p.servedBy && !needed.has(p.def.id)) {
        const s = this.machine(p.servedBy)!;
        s.job = null;
        s.thought = `No more trips from ${p.def.name}; standing by.`;
        p.servedBy = null;
      }
    }
    for (const pid of [...needed].sort()) {
      const p = this.pile(pid)!;
      const server = p.servedBy ? this.machine(p.servedBy) : undefined;
      if (server?.job?.type === "serve" && server.job.phase === "to_spot") {
        // Still on its way: hand over if a free loader is clearly closer (e.g. one whose radio link just came back next to the pile).
        const mine = this.cost(server.cell, p.def.loaderSpot);
        const closer = this.machines
          .filter((m) => m !== server && m.kind === "loader" && this.isAvailable(m))
          .map((m) => ({ m, c: this.cost(m.cell, p.def.loaderSpot) }))
          .filter((x) => x.c + 8 < mine)
          .sort((a, b) => a.c - b.c)[0];
        if (closer) {
          server.job = null;
          server.path = [];
          server.thought = `${closer.m.id} is closer to ${p.def.name}; handing over.`;
          this.log("auction", `${closer.m.id} takes over loading at ${p.def.name} from ${server.id} (closer).`, closer.m.id);
          p.servedBy = null;
        }
      }
      // An excavator only stood in because no loader was free: once one is, the loader takes over
      // (four times the bucket), between trucks so no load is cut short.
      if (server?.kind === "excavator" && server.job?.type === "serve" && !this.machines.some((t) => t.job?.type === "haul" && t.job.pileId === p.def.id && t.job.phase === "loading")) {
        const free = this.machines
          .filter((m) => m.kind === "loader" && this.isAvailable(m))
          .map((m) => ({ m, c: this.cost(m.cell, p.def.loaderSpot) }))
          .filter((x) => Number.isFinite(x.c))
          .sort((a, b) => a.c - b.c)[0];
        if (free) {
          server.job = null;
          server.path = [];
          server.thought = `${free.m.id} is free to load at ${p.def.name}; handing over.`;
          this.log("auction", `${free.m.id} takes over loading at ${p.def.name} from ${server.id} (a loader is faster).`, free.m.id);
          p.servedBy = null;
        }
      }
      if (p.servedBy || p.tonnes <= 0.01) continue;
      const candidates = this.machines
        .filter((m) => m.kind === "loader" && this.isAvailable(m))
        .map((m) => ({ m, c: this.cost(m.cell, p.def.loaderSpot) }))
        .filter((x) => Number.isFinite(x.c))
        .sort((a, b) => a.c - b.c);
      let pick = candidates[0]?.m;
      if (!pick) {
        // Fall back to an idle excavator: it can load trucks too, just slower.
        pick = this.machines.find(
          (m) =>
            m.kind === "excavator" &&
            this.isAvailable(m) &&
            !open.some((t) => t.spec.kind === "clear" && jobTaskId(m.job) !== t.spec.id) &&
            Number.isFinite(this.cost(m.cell, p.def.loaderSpot)),
        );
      }
      if (!pick) continue;
      pick.job = { type: "serve", pileId: pid, phase: "to_spot", timer: 0, spot: this.chooseLoaderSpot(pick, p) };
      p.servedBy = pick.id;
      pick.thought = `Assigned to load trucks at ${p.def.name}.`;
      this.log("auction", `${pick.id} assigned to load at ${p.def.name}.`, pick.id);
    }

    // 5) Park tasks, patrol, idle parking.
    const parkTask = open.find((t) => t.spec.kind === "park");
    if (parkTask) {
      for (const m of this.machines) {
        if (!this.isAvailable(m)) continue;
        if (m.job?.type === "park" && m.job.taskId === parkTask.spec.id) continue;
        m.job = { type: "park", taskId: parkTask.spec.id, spot: m.home };
        m.thought = "Mission says park: returning to the depot.";
      }
    } else {
      const drone = this.machines.find((m) => m.spec.flies && !this.offline(m) && (!m.job || m.job.type === "park"));
      if (drone) {
        drone.job = { type: "patrol", waypoints: this.patrolRoute(), index: 0 };
        drone.thought = "Patrolling active haul routes to keep the shared map fresh.";
      }
      this.parkIdle();
    }
  }

  /** Leftover load from an aborted trip: tip it at a dump that accepts it before doing anything else. */
  /**
   * Trucks only notice debris when they drive into it. If known debris cuts every
   * route from the idle trucks to a pile (say, rockfalls around the depot), nobody
   * drives, nobody asks, and the haul waits silently. Spot it here and request clearing.
   */
  private unblockPiles(haulTasks: TaskRuntime[], bidders: Machine[], bids: Array<{ task: TaskRuntime }>): void {
    const WAIT = "waiting: ";
    for (const task of haulTasks) {
      const spec = task.spec as Extract<TaskSpec, { kind: "haul" }>;
      const pile = this.pile(spec.from)!;
      const working = this.machines.some((m) => jobTaskId(m.job) === spec.id);
      const stuck = bidders.length > 0 && !working && pile.tonnes > 0.01 && spec.tonnes - task.delivered - task.inFlight > 0.5 && !bids.some((b) => b.task === task);
      if (!stuck) {
        if (task.note.startsWith(`${WAIT}debris`)) task.note = "";
        continue;
      }
      const truck = [...bidders].sort((a, b) => a.id.localeCompare(b.id))[0]!;
      // The route there would be if debris weren't in the way: which debris is on it?
      const p = findPath(this.world.known, truck.cell, pile.def.truckSpot, {
        isBlocked: (x, y) => !this.world.known.passable(x, y) || (this.noGoHas(cellKey(x, y)) && !(x === pile.def.truckSpot.x && y === pile.def.truckSpot.y)),
      });
      const hit = p?.cells.find((c) => this.world.debrisCells.has(cellKey(c.x, c.y)));
      if (!hit) continue;
      const cluster = this.debrisCluster(hit);
      const note = `${WAIT}debris at (${hit.x},${hit.y}) cuts every route from the trucks to ${pile.def.name}; clearing requested`;
      if (task.note !== note && !task.note.startsWith("stalled")) {
        task.note = note;
        this.log("task", `No route from the trucks to ${pile.def.name}: debris at (${hit.x},${hit.y}) is in the way. Requesting clearing.`);
      }
      if (!this.clearingPlannedFor(cluster)) this.requestClearing(truck, cluster);
    }
  }

  private disposeLeftover(tr: Machine): void {
    const load = tr.load!;
    const dump = load.debris ? this.spoilDump() : (this.dumps.find((d) => d.def.accepts.includes(load.material)) ?? this.dumps[0]!);
    tr.job = { type: "dispose", dumpId: dump.def.id, phase: "to_dump", timer: 0 };
    tr.thought = `Carrying ${load.tonnes.toFixed(0)} t from an aborted trip; tipping it at ${dump.def.name}.`;
  }

  /**
   * No mission running: jobs that only exist to serve one (a loader at its pile, the drone's
   * patrol of the haul roads) end, so those machines go home too. A mission without "then
   * park" otherwise left the loader waiting at the face for trucks that would never come.
   */
  private standDown(): void {
    for (const m of this.machines) {
      if (this.offline(m) || m.pendingDecision) continue;
      if (m.job?.type === "serve") {
        const p = this.pile(m.job.pileId);
        if (p?.servedBy === m.id) p.servedBy = null;
        m.job = null;
        m.path = [];
        m.idleTicks = 40;
        m.thought = "Mission complete: no more trucks to load.";
      } else if (m.job?.type === "patrol" && m.spec.flies) {
        m.job = null;
        m.path = [];
        m.idleTicks = 40;
        m.thought = "Mission complete: nothing left to watch.";
      }
    }
  }

  private parkIdle(): void {
    for (const m of this.machines) {
      if (m.job || this.offline(m) || m.pendingDecision) continue;
      if (m.load && m.kind === "truck") {
        this.disposeLeftover(m);
        continue;
      }
      if (m.idleTicks < 40) continue;
      m.job = { type: "park", taskId: null, spot: m.home };
      m.thought = "Nothing to do: returning to my parking spot.";
    }
  }

  /** Pick a loading position: free and not targeted by another truck, primary first. */
  private chooseTruckSpot(m: Machine, pile: PileState): Cell {
    const spots = [pile.def.truckSpot, ...pile.def.altTruckSpots];
    const taken = (c: Cell) => {
      const owner = this.traffic.ownerOf(c.x, c.y);
      if (owner && owner !== m.id) return true;
      return this.machines.some((o) => o !== m && o.job?.type === "haul" && o.job.phase !== "to_dump" && o.job.phase !== "dumping" && o.job.spot.x === c.x && o.job.spot.y === c.y);
    };
    const blockedHard = (c: Cell) => {
      const owner = this.traffic.ownerOf(c.x, c.y);
      const o = owner ? this.machine(owner) : undefined;
      return !!o && o !== m && this.offline(o);
    };
    const usable = spots.filter((c) => !blockedHard(c));
    return usable.find((c) => !taken(c)) ?? usable[0] ?? pile.def.truckSpot;
  }

  private pileCommitted(pileId: string): number {
    let s = 0;
    for (const m of this.machines) if (m.job?.type === "haul" && m.job.pileId === pileId && m.job.phase === "to_pile") s += m.job.timer;
    return s;
  }

  private patrolRoute(): Vec2[] {
    const pts: Cell[] = [];
    const piles = new Set<string>();
    const dumps = new Set<string>();
    for (const t of this.tasks) {
      if (t.spec.kind === "haul" && (t.status === "open" || t.status === "active")) {
        piles.add(t.spec.from);
        dumps.add(t.spec.to);
      }
    }
    for (const id of [...piles].sort()) pts.push(this.pile(id)!.def.truckSpot);
    pts.push(...this.site.patrolPoints); // the ramps
    for (const id of [...dumps].sort()) pts.push(this.dump(id)!.def.dumpSpot);
    if (pts.length < 2) pts.push({ x: 24, y: 20 }, { x: 10, y: 6 });
    return pts.map(cellCenter);
  }

  /** Path cost estimate with caching, using the fleet's map. */
  cost(from: Cell, to: Cell): number {
    const version = `${this.world.version}:${this.noGo.size}:${this.noGoVersion}:${this.blastSerial}`;
    if (version !== this.pathCostVersion) {
      this.pathCostCache.clear();
      this.pathCostVersion = version;
    }
    if (this.blastCells.has(cellKey(to.x, to.y))) return Infinity;
    const key = `${from.x},${from.y}>${to.x},${to.y}`;
    const hit = this.pathCostCache.get(key);
    if (hit !== undefined) return hit;
    const p = findPath(this.world.known, from, to, {
      isBlocked: (x, y) => !this.world.believedPassable(x, y) || (this.noGoHas(cellKey(x, y)) && !(x === to.x && y === to.y)),
    });
    const c = p ? p.cost : Infinity;
    this.pathCostCache.set(key, c);
    return c;
  }

  // ---------------------------------------------------------------- machines

  private updateMachine(m: Machine): void {
    for (const k of Object.keys(m.decisionCooldown) as DecisionKind[]) {
      const v = m.decisionCooldown[k]!;
      if (v > 0) m.decisionCooldown[k] = v - 1;
    }
    if (m.replanCooldown > 0) m.replanCooldown--;
    for (const [k, exp] of m.avoid) if (exp <= this.tick) m.avoid.delete(k);
    for (const [k, exp] of m.berth) if (exp <= this.tick) m.berth.delete(k);

    if (m.manual) {
      this.driveManual(m);
      return;
    }
    if (m.commsLost && this.holdForLink(m)) return;
    if (m.broken) {
      m.state = "broken";
      m.speed = 0;
      // A failed drone does a controlled emergency landing where it is.
      if (m.spec.flies && m.altitude > 0) m.altitude = Math.max(0, m.altitude - 0.02);
      return;
    }
    if (m.pendingDecision) {
      const d = this.decisions.get(m.pendingDecision);
      if (d && this.decisionMoot(d)) {
        d.status = "resolved";
        m.pendingDecision = null;
        m.thought = "The person or object I asked about is no longer seen; question withdrawn.";
        this.log("decision", `${m.id} withdraws ${d.id}: ${d.subject} is no longer seen.`, m.id);
      } else {
        m.state = d?.status === "operator" ? "awaiting_operator" : "awaiting_decision";
        this.brake(m);
        return;
      }
    }

    if (!m.spec.flies) {
      this.safetyLayer(m);
      if (m.pendingDecision) return;
      if (m.safetyFactor === 0) {
        m.state = "estop";
        this.brake(m);
        return;
      }
    }

    if (this.blastCells.size && this.blastHold(m)) return;
    const busy = this.runJob(m);
    if (!busy) {
      m.idleTicks++;
      if (m.state !== "parked") m.state = "idle";
      this.brake(m);
    } else {
      m.idleTicks = 0;
    }
  }

  private brake(m: Machine): void {
    m.speed = Math.max(0, m.speed - 4 * DT);
    if (m.spec.flies) m.speed = 0;
  }

  /** Execute the current job. Returns false if the machine has nothing to do. */
  private runJob(m: Machine): boolean {
    const job = m.job;
    if (!job) return false;
    switch (job.type) {
      case "haul":
        return this.runHaul(m, job);
      case "dispose":
        return this.runDispose(m, job);
      case "serve":
        return this.runServe(m, job);
      case "clear":
        return this.runClear(m, job);
      case "muck":
        return this.runMuck(m, job);
      case "survey":
      case "patrol":
        return this.runFlight(m, job);
      case "refuel":
        return this.runRefuel(m, job);
      case "service":
        return this.runService(m, job);
      case "park": {
        if (m.spec.flies && m.stay) {
          // Sent somewhere: hover there and watch.
          this.fly(m, cellCenter(job.spot), 6);
          m.state = "flying";
          return true;
        }
        if (m.spec.flies) {
          const r = this.fly(m, cellCenter(job.spot), 0);
          if (r) m.state = "parked";
          return true;
        }
        const r = this.drive(m, job.spot);
        if (r === "arrived") {
          m.state = "parked";
          if (!job.taskId && !m.stay) {
            m.job = null;
            m.thought = "Parked.";
          }
        }
        return true;
      }
    }
  }

  /**
   * Who goes first. A truck on its way to a pile is no use there before the loader, and on a
   * one-lane ramp it would hold up the loader, or the excavator going to clear a road, behind
   * it. So before it sets off it lets them go ahead: it waits while it would reach the pile
   * before its loader, or a shared one-lane stretch before a machine that has to clear or load.
   * Returns the reason it waits, or null to go. It waits at most a minute.
   */
  private goesFirst(m: Machine, pile: PileState, job: Extract<Job, { type: "haul" }>): string | null {
    if (job.heldSince !== undefined && this.tick - job.heldSince > 600) return null;
    if (this.traffic.corridorOf(m.cell) || this.corridorMouths.has(cellKey(m.cell.x, m.cell.y))) return null; // never wait in the way
    const cellsPerTick = (o: Machine) => Math.max(0.05, o.spec.speed / CELL_METERS) / TICK_HZ;
    const mine = this.route(m.cell, job.spot);
    if (!mine) return null;
    for (const e of this.machines) {
      if (e === m || e.broken || e.spec.flies || this.offline(e) || !e.job) continue;
      const j = e.job;
      let to: Cell | null = null;
      if (j.type === "serve" && j.phase === "to_spot") to = j.spot;
      else if (j.type === "clear" && j.phase === "to_spot") to = this.clearTargets.find((t) => t.def.id === j.targetId)?.def.workSpot ?? null;
      if (!to) continue;
      const theirs = e.cell.x === to.x && e.cell.y === to.y ? null : this.route(e.cell, to);
      if (!theirs) continue;
      const etaMine = (i: number) => i / cellsPerTick(m);
      const etaTheirs = (i: number) => i / cellsPerTick(e);
      // The loader of my pile: no point getting there first.
      if (j.type === "serve" && j.pileId === pile.def.id && etaMine(mine.length) + 30 < etaTheirs(theirs.length)) {
        return `Letting ${e.id} get to ${pile.def.name} first: no use waiting there before the loader.`;
      }
      // A one-lane stretch we both use: whoever gets there first goes first, so I let them.
      const theirCorridor = new Map<string, number>();
      theirs.forEach((c, i) => {
        const cor = this.traffic.corridorOf(c);
        if (cor && !theirCorridor.has(cor.def.id)) theirCorridor.set(cor.def.id, i);
      });
      for (let i = 0; i < mine.length; i++) {
        const cor = this.traffic.corridorOf(mine[i]!);
        if (!cor) continue;
        const at = theirCorridor.get(cor.def.id);
        if (at !== undefined && etaMine(i) < etaTheirs(at) + 40) {
          return `Letting ${e.id} up the one-lane ramp first: it has to ${j.type === "clear" ? "clear the way" : "load"} before the trucks can work.`;
        }
        break;
      }
    }
    return null;
  }

  /** Planned route on the fleet's map (no traffic), for timing who goes first. */
  private route(from: Cell, to: Cell): Cell[] | null {
    const p = findPath(this.world.known, from, to, {
      isBlocked: (x, y) => !this.world.believedPassable(x, y) || (this.noGoHas(cellKey(x, y)) && !(x === to.x && y === to.y)),
      stepCost: this.laneCost,
    });
    return p ? p.cells : null;
  }

  /**
   * Keep right. On a road two lanes wide, a step along the left-hand lane costs extra, so
   * machines going opposite ways take different lanes and pass without stopping.
   * (y grows southward: heading east, the right-hand side is south.)
   */
  private readonly laneCost = (fx: number, fy: number, tx: number, ty: number): number => {
    const dx = tx - fx;
    const dy = ty - fy;
    if (dx !== 0 && dy !== 0) return 0; // changing lanes
    if (!this.isRoad(tx, ty) || !this.isRoad(fx, fy)) return 0;
    const rx = -dy;
    const ry = dx;
    return this.isRoad(tx + rx, ty + ry) && !this.isRoad(tx - rx, ty - ry) ? 0.6 : 0;
  };

  /**
   * Lane cost plus: don't plan into the cells another machine is about to drive the other way.
   * Its next stretch of path, step by step; a step of mine against one of its steps there costs
   * extra, so where there is room (a wide road, a detour round a rockfall) we take different lines.
   */
  private passingCost(m: Machine): (fx: number, fy: number, tx: number, ty: number) => number {
    const against = new Map<number, Array<[number, number]>>();
    for (const o of this.machines) {
      if (o === m || o.spec.flies || o.broken || o.path.length === 0) continue;
      for (let i = Math.max(1, o.pathIndex); i < Math.min(o.path.length, o.pathIndex + 16); i++) {
        const a = o.path[i - 1]!;
        const b = o.path[i]!;
        for (const c of [a, b]) {
          const k = cellKey(c.x, c.y);
          const list = against.get(k);
          if (list) list.push([b.x - a.x, b.y - a.y]);
          else against.set(k, [[b.x - a.x, b.y - a.y]]);
        }
      }
    }
    return (fx, fy, tx, ty) => {
      let c = this.laneCost(fx, fy, tx, ty);
      const list = against.get(cellKey(tx, ty));
      if (list) {
        const dx = tx - fx;
        const dy = ty - fy;
        if (list.some(([ox, oy]) => ox * dx + oy * dy < 0)) c += 2.5;
      }
      return c;
    };
  }

  private isRoad(x: number, y: number): boolean {
    return this.world.known.inBounds(x, y) && this.world.known.get(x, y) === Terrain.Road;
  }

  private runHaul(m: Machine, job: Extract<Job, { type: "haul" }>): boolean {
    const pile = this.pile(job.pileId)!;
    const dump = this.dump(job.dumpId)!;
    const task = this.task(job.taskId);
    switch (job.phase) {
      case "to_pile": {
        if (pile.tonnes <= 0.01) {
          this.abortJob(m, `${pile.def.name} is empty`);
          return false;
        }
        if (m.waitTicks > 15 && m.waitTicks % 15 === 0) {
          const better = this.chooseTruckSpot(m, pile);
          if (better.x !== job.spot.x || better.y !== job.spot.y) {
            job.spot = better;
            m.thought = `Switching to the other loading position at ${pile.def.name}.`;
          }
        }
        if (!job.departed) {
          const first = this.goesFirst(m, pile, job);
          if (first) {
            job.heldSince ??= this.tick;
            m.speed = 0;
            m.state = "queued";
            m.thought = first;
            return true;
          }
          job.departed = true;
          if (job.heldSince !== undefined) {
            this.log("traffic", `${m.id} sets off for ${pile.def.name}.`, m.id);
            m.thought = `On my way to ${pile.def.name}: the way is clear.`;
          }
        }
        const r = this.drive(m, job.spot);
        if (r === "arrived") {
          job.phase = "loading";
          job.arrivedTick = this.tick;
          m.thought = `At ${pile.def.name}, waiting for the loader.`;
        }
        return true;
      }
      case "loading": {
        m.speed = 0;
        m.state = m.state === "loading" ? "loading" : "waiting_load";
        const loaded = m.load?.tonnes ?? 0;
        const target = Math.min(job.timer, m.spec.capacity);
        if (loaded >= target - 0.01 || (pile.tonnes <= 0.01 && loaded > 0)) {
          if (task) task.inFlight += loaded - job.timer;
          job.timer = loaded;
          job.phase = "to_dump";
          m.thought = `Loaded ${loaded.toFixed(0)} t of ${m.load!.material}; hauling to ${dump.def.name}.`;
        } else if (pile.tonnes <= 0.01 && loaded === 0) {
          this.abortJob(m, `${pile.def.name} ran out before loading`);
          return false;
        }
        return true;
      }
      case "to_dump": {
        const r = this.drive(m, dump.def.dumpSpot);
        if (r === "arrived") {
          job.phase = "dumping";
          job.timer = Math.round(m.spec.cycleSeconds * TICK_HZ);
          m.thought = `Tipping at ${dump.def.name}.`;
        }
        return true;
      }
      case "dumping": {
        m.state = "dumping";
        m.speed = 0;
        const total = Math.round(m.spec.cycleSeconds * TICK_HZ);
        job.timer--;
        const t = 1 - job.timer / total;
        m.art.bed = Math.sin(Math.min(1, t) * Math.PI);
        if (job.timer <= 0) {
          const load = m.load;
          m.art.bed = 0;
          if (load) {
            dump.received[load.material] += load.tonnes;
            this.metrics.tonnesDelivered += load.tonnes;
            m.stats.tonnes += load.tonnes;
            m.stats.trips++;
            if (task) {
              task.delivered += load.tonnes;
              task.inFlight = Math.max(0, task.inFlight - load.tonnes);
            }
            this.log("task", `${m.id} delivered ${load.tonnes.toFixed(0)} t ${load.material} to ${dump.def.name}.`, m.id);
          }
          m.load = null;
          m.job = null;
          m.thought = `Delivered. Ready for the next trip.`;
        }
        return true;
      }
    }
  }

  private runDispose(m: Machine, job: Extract<Job, { type: "dispose" }>): boolean {
    const dump = this.dump(job.dumpId)!;
    if (job.phase === "to_dump") {
      if (this.drive(m, dump.def.dumpSpot) === "arrived") {
        job.phase = "dumping";
        job.timer = Math.round(m.spec.cycleSeconds * TICK_HZ);
      }
      return true;
    }
    m.state = "dumping";
    m.speed = 0;
    job.timer--;
    m.art.bed = Math.sin(Math.min(1, 1 - job.timer / (m.spec.cycleSeconds * TICK_HZ)) * Math.PI);
    if (job.timer <= 0) {
      if (m.load) dump.received[m.load.material] += m.load.tonnes;
      m.load = null;
      m.art.bed = 0;
      m.job = null;
      m.thought = "Tipped the leftover load.";
    }
    return true;
  }

  /**
   * Where a loader works a pile from: its usual spot, or, if a broken machine sits there,
   * the nearest free cell next to it or to the trucks' loading spot. Trucks are loaded from
   * wherever the loader stands, so this only has to be off the trucks' spots.
   */
  private chooseLoaderSpot(m: Machine, pile: PileState): Cell {
    const main = pile.def.loaderSpot;
    const reserved = new Set([pile.def.truckSpot, ...pile.def.altTruckSpots].map((c) => cellKey(c.x, c.y)));
    for (const d of this.dumps) reserved.add(cellKey(d.def.dumpSpot.x, d.def.dumpSpot.y));
    const usable = (c: Cell) => {
      if (!this.world.known.inBounds(c.x, c.y) || !this.world.believedPassable(c.x, c.y) || reserved.has(cellKey(c.x, c.y))) return false;
      const owner = this.traffic.ownerOf(c.x, c.y);
      const o = owner ? this.machine(owner) : undefined;
      return !o || o === m || !this.offline(o);
    };
    if (usable(main)) return main;
    const around = (c: Cell) => NEIGHBORS8.map(([dx, dy]) => ({ x: c.x + dx, y: c.y + dy }));
    return [...around(main), ...around(pile.def.truckSpot)].find(usable) ?? main;
  }

  private runServe(m: Machine, job: Extract<Job, { type: "serve" }>): boolean {
    const pile = this.pile(job.pileId)!;
    if (job.phase === "to_spot") {
      const r = this.drive(m, job.spot);
      if (r === "nopath" || (r === "waiting" && m.waitTicks > 0 && m.waitTicks % 50 === 0)) {
        // Something (often a broken machine) holds the spot: pick another one.
        const better = this.chooseLoaderSpot(m, pile);
        if (better.x !== job.spot.x || better.y !== job.spot.y) {
          job.spot = better;
          m.thought = `Working ${pile.def.name} from another position.`;
        }
      }
      if (r === "arrived") {
        job.phase = "working";
        job.timer = 0;
        m.thought = `In position at ${pile.def.name}.`;
      }
      return true;
    }
    m.speed = 0;
    // First come, first served; a truck that already has some load is finished first.
    let truck: Machine | undefined;
    let best = Infinity;
    for (const t of this.machines) {
      const tj = t.job;
      if (tj?.type !== "haul" || tj.pileId !== pile.def.id || tj.phase !== "loading" || t.cell.x !== tj.spot.x || t.cell.y !== tj.spot.y) continue;
      const rank = (t.load?.tonnes ? -1e9 : 0) + (tj.arrivedTick ?? this.tick);
      if (rank < best) {
        best = rank;
        truck = t;
      }
    }
    const pileCenter = centroid(pile.def.cells);
    const truckCenter = truck ? cellCenter(truck.cell) : cellCenter(pile.def.truckSpot);
    const cycle = Math.round(m.spec.cycleSeconds * TICK_HZ);
    if (!truck || pile.tonnes <= 0.01) {
      // Idle at the face: settle the bucket, face the pile.
      m.state = "waiting_load";
      job.timer = 0;
      this.turnToward(m, pileCenter, 2);
      m.art.arm += (0.15 - m.art.arm) * 0.1;
      m.art.bucket += (0 - m.art.bucket) * 0.1;
      m.art.swing += (0 - m.art.swing) * 0.1;
      if (pile.tonnes <= 0.01) m.thought = `${pile.def.name} is empty.`;
      else m.thought = `Waiting for a truck at ${pile.def.name}.`;
      return true;
    }
    m.state = "loading";
    truck.state = "loading";
    job.timer++;
    const phase = job.timer / cycle;
    if (m.kind === "excavator") {
      // Excavator swings its upper body between pile and truck.
      const toPile = Math.atan2(pileCenter.y - m.pos.y, pileCenter.x - m.pos.x);
      const toTruck = Math.atan2(truckCenter.y - m.pos.y, truckCenter.x - m.pos.x);
      const swingTarget = phase < 0.45 ? 0 : 1;
      m.art.swing += (swingTarget - m.art.swing) * 0.15;
      m.heading = toPile;
      m.art.arm = phase < 0.45 ? 0.2 + phase : 0.9 - (phase - 0.45) * 0.5;
      m.art.bucket = phase < 0.45 ? Math.min(1, phase * 2.2) : Math.max(0, 1 - (phase - 0.75) * 4);
      void toTruck;
    } else {
      this.turnToward(m, phase < 0.45 ? pileCenter : truckCenter, 4);
      m.art.arm = phase < 0.45 ? 0.1 + phase * 0.4 : Math.min(1, 0.3 + (phase - 0.45) * 2);
      m.art.bucket = phase < 0.45 ? Math.min(1, phase * 2.5) : phase > 0.8 ? Math.max(0, 1 - (phase - 0.8) * 5) : 1;
    }
    m.thought = `Loading ${truck.id} at ${pile.def.name} (${(truck.load?.tonnes ?? 0).toFixed(0)} t).`;
    if (job.timer >= cycle) {
      job.timer = 0;
      const truckJob = truck.job as Extract<Job, { type: "haul" }>;
      const need = Math.min(truckJob.timer, truck.spec.capacity) - (truck.load?.tonnes ?? 0);
      const scoop = Math.max(0, Math.min(m.spec.capacity, need, pile.tonnes));
      pile.tonnes -= scoop;
      truck.load = { material: pile.def.material, tonnes: (truck.load?.tonnes ?? 0) + scoop };
      m.stats.tonnes += scoop;
      if (pile.tonnes <= 0.01) {
        pile.tonnes = 0;
        this.depletePile(pile);
      }
    }
    return true;
  }

  private depletePile(pile: PileState): void {
    for (const c of pile.def.cells) {
      this.truth.set(c.x, c.y, Terrain.PitFloor);
    }
    this.world.clearCells(pile.def.cells, Terrain.PitFloor);
    this.log("task", `${pile.def.name} is exhausted.`);
  }

  /**
   * The chosen work spot can turn out blocked (more debris found on it, say). Move it
   * to another neighbour of the debris the excavator can reach, if there is one.
   */
  private moveWorkSpot(m: Machine, target: ClearTargetState): boolean {
    const keys = new Set(target.def.cells.map((c) => cellKey(c.x, c.y)));
    let best: Cell | null = null;
    let bestCost = Infinity;
    for (const c of target.def.cells)
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const s = { x: c.x + dx, y: c.y + dy };
          const k = cellKey(s.x, s.y);
          if (keys.has(k) || !this.world.believedPassable(s.x, s.y) || this.noGoHas(k)) continue;
          const cost = this.cost(m.cell, s);
          if (cost < bestCost || (cost === bestCost && best && (s.y < best.y || (s.y === best.y && s.x < best.x)))) {
            best = s;
            bestCost = cost;
          }
        }
    if (!best || !Number.isFinite(bestCost) || (best.x === target.def.workSpot.x && best.y === target.def.workSpot.y)) return false;
    target.def.workSpot = best;
    this.log("task", `${m.name} can't reach the work spot for ${target.def.name}; working from (${best.x},${best.y}) instead.`, m.id);
    return true;
  }

  private runClear(m: Machine, job: Extract<Job, { type: "clear" }>): boolean {
    const target = this.clearTarget(job.targetId);
    if (!target || target.cleared) {
      m.job = null;
      return false;
    }
    if (job.phase === "to_spot") {
      const r = this.drive(m, target.def.workSpot);
      if (r === "arrived") {
        job.phase = "digging";
        m.thought = `Digging out ${target.def.name}.`;
        this.log("task", `${m.name} started clearing ${target.def.name}.`, m.id);
      } else if (r === "nopath" && this.moveWorkSpot(m, target)) {
        m.thought = `Work spot for ${target.def.name} is cut off; working from (${target.def.workSpot.x},${target.def.workSpot.y}) instead.`;
      } else if (r === "nopath") {
        m.thought = `Cannot reach ${target.def.name}; waiting for a route.`;
        const t = this.task(job.taskId);
        if (t && !t.note.startsWith("stalled")) t.note = `waiting: ${m.id} has no known route to ${target.def.name}`;
      } else {
        const t = this.task(job.taskId);
        if (t?.note.startsWith("waiting:")) t.note = "";
      }
      return true;
    }
    // Digging: bucket by bucket into a truck, which carries the rock to the spoil dump.
    if (target.sideCast && (job.carry || (job.held ?? 0) > 0)) return this.carryRock(m, job, target);
    m.speed = 0;
    const rockCells = target.def.cells.filter((c) => this.truth.get(c.x, c.y) === Terrain.Rock);
    const center = centroid(rockCells.length ? rockCells : target.def.cells);
    const truck = this.muckTruckAt(m, target);
    if (!truck && !target.sideCast) {
      // No truck under the bucket yet: break up the rock at the face meanwhile.
      m.state = "waiting_load";
      job.timer = 0;
      this.turnToward(m, center, 2);
      const cyc = (this.tick % 60) / 60;
      m.art.arm = 0.4 + 0.3 * Math.sin(cyc * Math.PI * 2);
      m.art.bucket = 0.3 + 0.3 * Math.sin(cyc * Math.PI * 2 + 1);
      m.art.swing += (0 - m.art.swing) * 0.1;
      const coming = this.machines.find((t) => t.job?.type === "muck" && t.job.targetId === target.def.id && (t.job.phase === "to_exc" || t.job.phase === "loading"));
      m.thought = coming ? `Breaking up the rock while ${coming.id} comes to carry it away.` : `Waiting for a truck to carry the rock from ${target.def.name} to the spoil dump.`;
      return true;
    }
    m.state = "digging";
    if (truck) truck.state = "loading";
    const cycle = Math.round(DEBRIS_CYCLE_S * TICK_HZ);
    job.timer++;
    const phase = job.timer / cycle;
    // Scoop at the face, swing round, tip into the truck.
    this.turnToward(m, center, 2);
    m.art.swing += ((phase < 0.45 || !truck ? 0 : 1) - m.art.swing) * 0.15;
    m.art.arm = phase < 0.45 ? 0.2 + phase : 0.9 - (phase - 0.45) * 0.5;
    m.art.bucket = phase < 0.45 ? Math.min(1, phase * 2.2) : truck ? Math.max(0, 1 - (phase - 0.75) * 4) : 1;
    m.thought = truck
      ? `Loading rock from ${target.def.name} into ${truck.id} (${(truck.load?.tonnes ?? 0).toFixed(0)} t).`
      : `No truck can reach me: carrying the rock from ${target.def.name} off the road myself.`;
    if (job.timer < cycle) return true;
    job.timer = 0;
    const room = truck ? truck.spec.capacity - (truck.load?.tonnes ?? 0) : Infinity;
    const scoop = Math.max(0, Math.min(m.spec.capacity, target.rock, room));
    target.rock -= scoop;
    job.progress = 1 - target.rock / target.total;
    m.stats.tonnes += scoop;
    if (truck) truck.load = { material: "rock", tonnes: (truck.load?.tonnes ?? 0) + scoop, debris: true };
    else job.held = scoop;
    this.digOut(m, target);
    if (target.rock <= 0.01) target.rock = 0;
    if (target.rock === 0 && !(job.held ?? 0)) this.finishClearing(m, target);
    return true;
  }

  private finishClearing(m: Machine, target: ClearTargetState): void {
    target.cleared = true;
    m.job = null;
    m.art.swing = 0;
    m.thought = `${target.def.name} cleared. Route open.`;
    this.log("task", `${m.name} cleared ${target.def.name}; route reopened for the fleet.`, m.id);
  }

  /**
   * No truck can come: drive the bucketful to a heap on open ground off the road, tip it, and
   * come back for the next. Slow, but the road opens and the rock goes somewhere real.
   */
  private carryRock(m: Machine, job: Extract<Job, { type: "clear" }>, target: ClearTargetState): boolean {
    m.art.bucket = 1;
    if (!job.carry) {
      const heap = this.heapSpot(m, target);
      if (!heap) {
        m.state = "waiting_load";
        m.speed = 0;
        m.thought = `No open ground near ${target.def.name} to put the rock; waiting for a truck.`;
        if (this.tick % 100 === 0) {
          target.sideCast = false;
          target.noTruckTicks = 0;
        }
        return true;
      }
      job.carry = { ...heap, back: false };
      this.log("task", `${m.name} carrying ${(job.held ?? 0).toFixed(0)} t of rock from ${target.def.name} to (${heap.heap.x},${heap.heap.y}), off the road.`, m.id);
    }
    const c = job.carry;
    if (!c.back) {
      const r = this.drive(m, c.stand);
      m.thought = `No truck can reach me: carrying ${(job.held ?? 0).toFixed(0)} t of rock from ${target.def.name} off the road.`;
      if (r === "nopath" && m.waitTicks % 50 === 0) job.carry = null;
      if (r !== "arrived") return true;
      // Tip it on the heap (the heap cell may have been taken meanwhile: pick another).
      const k = cellKey(c.heap.x, c.heap.y);
      if (!this.spoilHeaps.has(k) && (this.traffic.ownerOf(c.heap.x, c.heap.y) || this.machines.some((o) => !o.spec.flies && o.cell.x === c.heap.x && o.cell.y === c.heap.y))) {
        job.carry = null;
        return true;
      }
      this.turnToward(m, cellCenter(c.heap), 3);
      m.state = "dumping";
      m.speed = 0;
      job.timer++;
      m.art.arm = 0.6;
      m.art.bucket = Math.max(0, 1 - job.timer / 20);
      if (job.timer < 20) return true;
      job.timer = 0;
      if (!this.spoilHeaps.has(k)) {
        this.truth.set(c.heap.x, c.heap.y, Terrain.Rock);
        this.world.known.set(c.heap.x, c.heap.y, Terrain.Rock);
        this.world.version++;
        this.spoilHeaps.add(k);
        target.heap = c.heap;
        target.heapFill = 0;
      }
      target.heapFill += job.held ?? 0;
      if (target.heapFill >= DEBRIS_TONNES_PER_CELL - 0.01) target.heap = null;
      job.held = 0;
      c.back = true;
    }
    if (target.rock === 0) {
      this.finishClearing(m, target);
      return true;
    }
    const r = this.drive(m, target.def.workSpot);
    m.thought = `Going back to ${target.def.name} for the next bucket of rock.`;
    if (r === "arrived") job.carry = null;
    else if (r === "nopath" && this.moveWorkSpot(m, target)) m.thought = `Working ${target.def.name} from (${target.def.workSpot.x},${target.def.workSpot.y}) instead.`;
    return true;
  }

  /** The truck under this excavator's bucket for a clearing job, if one stands ready with room. */
  private muckTruckAt(exc: Machine, target: ClearTargetState): Machine | undefined {
    return this.machines.find(
      (t) =>
        t.job?.type === "muck" &&
        t.job.targetId === target.def.id &&
        t.job.phase === "loading" &&
        t.cell.x === t.job.spot.x &&
        t.cell.y === t.job.spot.y &&
        Math.max(Math.abs(t.cell.x - exc.cell.x), Math.abs(t.cell.y - exc.cell.y)) <= 2 &&
        (t.load?.tonnes ?? 0) < t.spec.capacity - 0.01,
    );
  }

  /** Open up the cells whose rock has been dug out, nearest the excavator first. */
  private digOut(m: Machine, target: ClearTargetState): void {
    const left = target.def.cells
      .filter((c) => this.truth.get(c.x, c.y) === Terrain.Rock)
      .sort((a, b) => Math.hypot(a.x - m.cell.x, a.y - m.cell.y) - Math.hypot(b.x - m.cell.x, b.y - m.cell.y) || a.y - b.y || a.x - b.x);
    const keep = target.rock <= 0.01 ? 0 : Math.ceil(target.rock / DEBRIS_TONNES_PER_CELL - 1e-6);
    const open = left.slice(0, Math.max(0, left.length - keep));
    if (!open.length) return;
    for (const c of open) {
      this.truth.set(c.x, c.y, target.def.restoreTo);
      this.placedDebris.delete(cellKey(c.x, c.y));
    }
    this.world.clearCells(open, target.def.restoreTo);
  }

  /**
   * Where to pile rock when no truck can come: the heap already started, or the nearest cell
   * of open ground or pit floor the excavator can drive next to. Never road, a ramp, anyone's
   * work, loading or parking spot, or a cell someone stands on. Returns the heap and where to
   * stand to tip onto it.
   */
  private heapSpot(m: Machine, target: ClearTargetState): { heap: Cell; stand: Cell } | null {
    const reserved = new Set<number>();
    const add = (c: Cell) => reserved.add(cellKey(c.x, c.y));
    for (const p of this.site.piles) [p.loaderSpot, p.truckSpot, ...p.altTruckSpots].forEach(add);
    for (const d of this.site.dumps) add(d.dumpSpot);
    for (const t of this.clearTargets) if (!t.cleared) [t.def.workSpot, ...t.def.cells].forEach(add);
    for (const c of this.site.corridors) c.cells.forEach(add);
    for (const k of this.corridorMouths) reserved.add(k);
    [...this.site.parking, ...this.site.fuelBay, this.site.serviceBay].forEach(add);
    const usable = (c: Cell) => {
      const k = cellKey(c.x, c.y);
      if (!this.truth.inBounds(c.x, c.y) || reserved.has(k) || this.placedDebris.has(k) || this.noGoHas(k) || this.blastCells.has(k)) return false;
      const t = this.truth.get(c.x, c.y);
      if (t !== Terrain.Ground && t !== Terrain.PitFloor) return false;
      return !this.traffic.ownerOf(c.x, c.y) && !this.machines.some((o) => !o.spec.flies && o.cell.x === c.x && o.cell.y === c.y);
    };
    // Breadth-first over the drivable map from the excavator, up to 30 cells out.
    const start = m.cell;
    const seen = new Set<number>([cellKey(start.x, start.y)]);
    let frontier: Cell[] = [start];
    const heapNow = target.heap;
    for (let depth = 0; depth < 30 && frontier.length; depth++) {
      const next: Cell[] = [];
      for (const c of frontier) {
        for (const [dx, dy] of NEIGHBORS8) {
          const n = { x: c.x + dx, y: c.y + dy };
          if (heapNow && n.x === heapNow.x && n.y === heapNow.y && this.spoilHeaps.has(cellKey(n.x, n.y))) return { heap: n, stand: c };
          if (!heapNow && usable(n)) return { heap: n, stand: c };
        }
        for (const [dx, dy] of NEIGHBORS8) {
          const n = { x: c.x + dx, y: c.y + dy };
          const k = cellKey(n.x, n.y);
          if (seen.has(k) || !this.world.believedPassable(n.x, n.y) || this.noGoHas(k)) continue;
          seen.add(k);
          next.push(n);
        }
      }
      frontier = next;
    }
    if (heapNow) {
      target.heap = null; // can't get back to it: start another
      return this.heapSpot(m, target);
    }
    return null;
  }

  /**
   * Each excavator digging out a rockfall gets one truck at a time to carry the rock to the
   * spoil dump: the nearest free truck that can reach a spot beside it. Only once the excavator
   * is at the face: a truck sent earlier could park in its way on a one-lane ramp. If no
   * truck in the fleet could come at all (all broken, cut off), after a while the excavator
   * piles the rock beside the road instead, so a road is never blocked for want of a truck.
   */
  private assignMuckTrucks(): void {
    for (const exc of this.machines) {
      const j = exc.job;
      if (j?.type !== "clear") continue;
      const target = this.clearTarget(j.targetId);
      if (!target || target.cleared || target.rock <= 0.01 || j.phase !== "digging") continue;
      const busy = this.machines.some((t) => t.job?.type === "muck" && t.job.targetId === target.def.id && (t.job.phase === "to_exc" || t.job.phase === "loading"));
      if (busy) {
        target.noTruckTicks = 0;
        continue;
      }
      const from = exc.cell;
      let best: { truck: Machine; spot: Cell; cost: number } | null = null;
      for (const tr of this.machines) {
        if (tr.kind !== "truck" || tr.load) continue;
        // A free truck, or an empty one still on its way to a pile (its trip goes back to the
        // auction): a rockfall usually holds up the hauling anyway, so it comes first.
        const preempt = !this.isAvailable(tr);
        if (preempt && !(tr.job?.type === "haul" && tr.job.phase === "to_pile" && !this.offline(tr) && !tr.pendingDecision && !tr.stay && !this.needsUpkeep(tr))) continue;
        const spot = this.muckSpot(tr, from, target);
        if (!spot) continue;
        const cost = this.cost(tr.cell, spot) + (preempt ? 15 : 0);
        if (!best || cost < best.cost || (cost === best.cost && tr.id < best.truck.id)) best = { truck: tr, spot, cost };
      }
      if (best) {
        if (best.truck.job) this.abortJob(best.truck, `called to carry rock from ${target.def.name}`);
        const dump = this.spoilDump();
        best.truck.job = { type: "muck", taskId: j.taskId, targetId: target.def.id, dumpId: dump.def.id, phase: "to_exc", spot: best.spot, timer: 0 };
        best.truck.thought = `Sent to ${exc.id} to carry rock from ${target.def.name} to ${dump.def.name}.`;
        this.log("auction", `${best.truck.id} assigned to carry rock from ${target.def.name} to ${dump.def.name}.`, best.truck.id);
        target.noTruckTicks = 0;
        continue;
      }
      if (target.sideCast) continue;
      // Busy trucks will come after their trip. Side-cast only if no truck could ever come.
      // (A loaded truck counts only if it can get rid of its load first.)
      const couldCome = this.machines.some((tr) => {
        if (tr.kind !== "truck" || tr.broken || this.offline(tr) || tr.manual) return false;
        const dest = tr.load ? this.jobDestination(tr) : null;
        if (tr.load && (!dest || !Number.isFinite(this.cost(tr.cell, dest)))) return false;
        return this.muckSpot(tr, from, target) !== null;
      });
      if (couldCome) {
        target.noTruckTicks = 0;
        continue;
      }
      target.noTruckTicks += 10; // the auction runs every 10 ticks
      if (target.noTruckTicks >= SIDE_CAST_AFTER_TICKS) {
        target.sideCast = true;
        this.log("task", `No truck can reach ${exc.name} at ${target.def.name}: it carries the rock off the road itself, bucket by bucket.`, exc.id);
      }
    }
  }

  /** Where a truck can stand to be loaded beside an excavator at `at`: free, passable, reachable. */
  private muckSpot(tr: Machine, at: Cell, target: ClearTargetState): Cell | null {
    let best: Cell | null = null;
    let bestCost = Infinity;
    for (let dy = -2; dy <= 2; dy++)
      for (let dx = -2; dx <= 2; dx++) {
        if (dx === 0 && dy === 0) continue;
        const c = { x: at.x + dx, y: at.y + dy };
        const k = cellKey(c.x, c.y);
        if (!this.world.known.inBounds(c.x, c.y) || !this.world.believedPassable(c.x, c.y) || this.noGoHas(k) || this.blastCells.has(k)) continue;
        if (target.def.cells.some((d) => d.x === c.x && d.y === c.y)) continue;
        if (this.machines.some((o) => o !== tr && (o.broken || this.offline(o)) && o.cell.x === c.x && o.cell.y === c.y)) continue;
        if (this.machines.some((o) => o !== tr && o.job?.type === "muck" && o.job.spot.x === c.x && o.job.spot.y === c.y)) continue;
        const cost = this.cost(tr.cell, c) + (Math.abs(dx) === 2 || Math.abs(dy) === 2 ? 1 : 0);
        if (cost < bestCost) {
          best = c;
          bestCost = cost;
        }
      }
    return Number.isFinite(bestCost) ? best : null;
  }

  private spoilDump(): DumpState {
    return this.dumps.find((d) => d.def.id === "spoil") ?? this.dumps.find((d) => d.def.accepts.includes("rock")) ?? this.dumps[0]!;
  }

  /** A truck on a clearing job: to the excavator, loaded bucket by bucket, then to the spoil dump. */
  private runMuck(m: Machine, job: Extract<Job, { type: "muck" }>): boolean {
    const target = this.clearTarget(job.targetId);
    const exc = this.machines.find((x) => x.job?.type === "clear" && x.job.targetId === job.targetId);
    const dump = this.dump(job.dumpId)!;
    if (job.phase === "to_exc" || job.phase === "loading") {
      const loaded = m.load?.tonnes ?? 0;
      const done = !target || target.cleared || target.rock <= 0.01 || !exc;
      if (loaded >= m.spec.capacity - 0.01 || (done && loaded > 0)) {
        job.phase = "to_dump";
        m.thought = `Loaded ${loaded.toFixed(0)} t of rock from ${target?.def.name ?? "the rockfall"}; taking it to ${dump.def.name}.`;
        return true;
      }
      if (done) {
        m.job = null;
        m.thought = exc || !target || target.cleared ? "The rock is all gone; nothing to carry." : "The excavator was called away; standing by.";
        return false;
      }
      if (job.phase === "to_exc") {
        // The excavator may have moved to another work spot: stand where it can reach.
        if (exc.job?.type === "clear" && exc.job.phase === "digging" && Math.max(Math.abs(job.spot.x - exc.cell.x), Math.abs(job.spot.y - exc.cell.y)) > 2) {
          const spot = this.muckSpot(m, exc.cell, target);
          if (spot) job.spot = spot;
        }
        const r = this.drive(m, job.spot);
        if (r === "arrived") {
          job.phase = "loading";
          m.thought = `Beside ${exc.id}, waiting for rock.`;
        } else if (r === "nopath" && m.waitTicks % 50 === 0) {
          const spot = this.muckSpot(m, exc.cell, target);
          if (spot) job.spot = spot;
          else {
            this.abortJob(m, `no way to reach ${exc.id}`);
            return false;
          }
        }
        return true;
      }
      m.speed = 0;
      if (m.state !== "loading") m.state = "waiting_load";
      return true;
    }
    if (job.phase === "to_dump") {
      if (this.drive(m, dump.def.dumpSpot) === "arrived") {
        job.phase = "dumping";
        job.timer = Math.round(m.spec.cycleSeconds * TICK_HZ);
        m.thought = `Tipping the rock at ${dump.def.name}.`;
      }
      return true;
    }
    m.state = "dumping";
    m.speed = 0;
    const total = Math.round(m.spec.cycleSeconds * TICK_HZ);
    job.timer--;
    m.art.bed = Math.sin(Math.min(1, 1 - job.timer / total) * Math.PI);
    if (job.timer <= 0) {
      const load = m.load;
      m.art.bed = 0;
      if (load) {
        dump.received.rock += load.tonnes;
        m.stats.trips++;
        this.log("task", `${m.id} tipped ${load.tonnes.toFixed(0)} t of rock from ${target?.def.name ?? "a rockfall"} at ${dump.def.name}.`, m.id);
      }
      m.load = null;
      m.job = null;
      m.thought = "Rock tipped. Ready for the next job.";
    }
    return true;
  }

  private runFlight(m: Machine, job: Extract<Job, { type: "survey" | "patrol" }>): boolean {
    const wp = job.waypoints[job.index];
    if (!wp) {
      if (job.type === "survey") {
        const t = this.task(job.taskId);
        if (t && t.status !== "done") this.finishTask(t, "zone surveyed");
        m.job = null;
        m.thought = "Survey complete.";
      } else job.index = 0;
      return true;
    }
    if (this.fly(m, wp, 6)) job.index++;
    m.state = "flying";
    return true;
  }

  /** Straight-line flight for drones. Returns true when at the waypoint. */
  private fly(m: Machine, target: Vec2, altitude: number): boolean {
    m.altitude += (altitude - m.altitude) * 0.05;
    const dx = target.x - m.pos.x;
    const dy = target.y - m.pos.y;
    const d = Math.hypot(dx, dy);
    const v = (m.spec.speed / CELL_METERS) * DT;
    if (d > 0.05) m.heading = Math.atan2(dy, dx);
    if (d <= v) {
      m.pos.x = target.x;
      m.pos.y = target.y;
      m.speed = 0;
      m.cell = { x: Math.floor(m.pos.x), y: Math.floor(m.pos.y) };
      return altitude > 0 || m.altitude < 0.1;
    }
    m.pos.x += (dx / d) * v;
    m.pos.y += (dy / d) * v;
    m.speed = m.spec.speed;
    m.stats.distance += v * CELL_METERS;
    m.cell = { x: Math.floor(m.pos.x), y: Math.floor(m.pos.y) };
    return false;
  }

  private turnToward(m: Machine, p: Vec2, rate: number): void {
    const want = Math.atan2(p.y - m.pos.y, p.x - m.pos.x);
    const diff = wrapAngle(want - m.heading);
    const step = rate * DT;
    m.heading = wrapAngle(m.heading + Math.max(-step, Math.min(step, diff)));
  }

  /** Drop a machine's current job and give back what it held. */
  private abortJob(m: Machine, reason: string): void {
    const job = m.job;
    if (!job) return;
    if (job.type === "haul") {
      const t = this.task(job.taskId);
      if (t && (job.phase === "to_pile" || job.phase === "loading")) t.inFlight = Math.max(0, t.inFlight - job.timer);
      if (t && (job.phase === "to_dump" || job.phase === "dumping")) t.inFlight = Math.max(0, t.inFlight - job.timer);
    }
    if (job.type === "serve") {
      const p = this.pile(job.pileId);
      if (p?.servedBy === m.id) p.servedBy = null;
    }
    m.job = null;
    m.path = [];
    m.goal = null;
    m.art.bed = 0;
    m.thought = `Stopped: ${reason}.`;
  }

  // ------------------------------------------------------------------ motion

  private pathBlocked(m: Machine, goal: Cell): (x: number, y: number) => boolean {
    const cur = m.cell;
    return (x, y) => {
      if (x === goal.x && y === goal.y) return !this.world.believedPassable(x, y) || (this.blastCells.has(cellKey(x, y)) && !this.blastCells.has(cellKey(cur.x, cur.y)));
      if (!this.world.believedPassable(x, y)) return true;
      const k = cellKey(x, y);
      if (this.noGoHas(k) && !this.noGoHas(cellKey(cur.x, cur.y))) return true;
      if (m.avoid.has(k) || m.berth.has(k)) return true;
      // Broken machines are fixed obstacles everyone knows about (fleet telemetry).
      const owner = this.traffic.ownerOf(x, y);
      if (owner && owner !== m.id && this.offline(this.machine(owner)!)) return true;
      return false;
    };
  }

  private plan(m: Machine, goal: Cell): boolean {
    const isBlocked = this.pathBlocked(m, goal);
    const extraCost = (x: number, y: number): number => {
      let c = 0;
      const owner = this.traffic.ownerOf(x, y);
      if (owner && owner !== m.id) {
        const o = this.machine(owner)!;
        c += o.speed < 0.05 ? 6 : 1.5;
      }
      for (const t of this.world.tracks) {
        if (t.cls !== "person") continue;
        const d = Math.hypot(t.pos.x - (x + 0.5), t.pos.y - (y + 0.5));
        if (d < 4) c += (4 - d) * 3;
      }
      return c;
    };
    const stepCost = m.spec.flies ? undefined : this.passingCost(m);
    // Driving straight is cheaper than weaving: no jinks left and right for nothing.
    const turning = m.spec.flies ? {} : { turnCost: TURN_COST, startHeading: m.heading };
    let res = findPath(this.world.known, m.cell, goal, { isBlocked, extraCost, stepCost, ...turning });
    if (!res && m.berth.size > 0) {
      // Temporary berths around people are a preference, not a wall: if they
      // cut every route, drop them and let the safety layer do its job.
      m.berth.clear();
      res = findPath(this.world.known, m.cell, goal, { isBlocked: this.pathBlocked(m, goal), extraCost, stepCost, ...turning });
    }
    if (!res && (this.noGo.size > 0 || this.userNoGo.size > 0)) {
      // Boxed in by a no-go zone (an operator drove it there, or the zone was drawn around it):
      // cross the zone by the shortest way rather than stay put for good. Blast zones stay walls.
      const strict = this.pathBlocked(m, goal);
      const escape = findPath(this.world.known, m.cell, goal, {
        isBlocked: (x, y) => {
          const k = cellKey(x, y);
          if (this.blastCells.has(k) || !(this.noGo.has(k) || this.userNoGo.has(k))) return strict(x, y);
          return !this.world.believedPassable(x, y) || m.avoid.has(k);
        },
        extraCost: (x, y) => extraCost(x, y) + (this.noGo.has(cellKey(x, y)) || this.userNoGo.has(cellKey(x, y)) ? 25 : 0),
      });
      if (escape) {
        res = escape;
        const last = this.escapeLogged.get(m.id) ?? -Infinity;
        if (this.tick - last > 600) {
          this.escapeLogged.set(m.id, this.tick);
          this.log("warning", `${m.id} is boxed in by a no-go zone: crossing it by the shortest way to (${goal.x},${goal.y}).`, m.id);
        }
        m.thought = "Boxed in by a no-go zone: crossing it by the shortest way out.";
      }
    }
    // Waiting time survives a replan toward the same goal (map updates must not reset patience).
    if (!m.goal || m.goal.x !== goal.x || m.goal.y !== goal.y) m.waitTicks = 0;
    m.goal = { ...goal };
    m.mapVersion = this.world.version;
    if (!res) {
      m.path = [];
      m.pathIndex = 0;
      return false;
    }
    m.path = res.cells;
    m.pathIndex = 0;
    this.metrics.replans++;
    return true;
  }

  /** Drive a ground machine toward `goal` along a reserved path. */
  private drive(m: Machine, goal: Cell): "arrived" | "moving" | "waiting" | "nopath" {
    if (m.yieldTarget) {
      const y = m.yieldTarget;
      if (this.traffic.ownerOf(y.x, y.y) !== m.id && !this.traffic.tryReserve(m.id, y)) {
        m.yieldTarget = null;
        return "waiting";
      }
      m.state = "driving";
      if (this.moveToward(m, cellCenter(y))) {
        this.traffic.release(m.id, m.cell);
        m.cell = { ...y };
        m.yieldTarget = null;
        m.path = [];
        m.replanCooldown = 40;
        this.traffic.updateCorridorOccupancy(m.id);
      }
      return "moving";
    }
    if (m.hold && !this.holding) {
      const hold = m.hold;
      if (this.tick >= hold.until) {
        m.hold = null;
        m.path = [];
      } else {
        m.thought = hold.why;
        this.holding = true;
        const r = this.drive(m, hold.cell);
        this.holding = false;
        if (r === "nopath") m.hold = null;
        if (r === "arrived" || r === "nopath") {
          m.state = "queued";
          return "waiting";
        }
        return r;
      }
    }
    const atGoal = m.cell.x === goal.x && m.cell.y === goal.y;
    const center = cellCenter(m.cell);
    if (atGoal && Math.hypot(m.pos.x - center.x, m.pos.y - center.y) < 0.02) {
      m.speed = 0;
      m.path = [];
      return "arrived";
    }
    const needPlan =
      !m.goal ||
      m.goal.x !== goal.x ||
      m.goal.y !== goal.y ||
      m.path.length === 0 ||
      (m.mapVersion !== this.world.version && this.atCellCenter(m));
    if (needPlan && this.atCellCenter(m)) {
      if (m.replanCooldown > 0 && m.path.length === 0) {
        m.state = "queued";
        return "waiting";
      }
      if (!this.plan(m, goal)) {
        m.replanCooldown = 20;
        if (this.holding) return "nopath";
        // Don't sit in (or at the mouth of) a one-lane corridor with nowhere to go.
        if (!m.hold && this.blocksCorridor(m)) {
          this.vacate(m, new Set(), "No route from here: backing out of the one-lane ramp so others can use it.", 400);
        }
        this.onNoPath(m, goal);
        m.state = "queued";
        return "nopath";
      }
      this.checkDetour(m, goal);
      if (m.pendingDecision) return "waiting";
    }

    // Between cells: keep moving toward the next centre.
    const next = m.path[m.pathIndex + 1];
    if (!next) {
      // Path ends here: glide to the cell centre. Only that counts as arriving if this cell is the goal;
      // otherwise the path is a leftover from an earlier job (e.g. after a mission was cancelled mid-drive)
      // and the next call, now at a centre, plans a fresh one.
      const end = cellCenter(m.cell);
      if (!this.moveToward(m, end, Math.hypot(end.x - m.pos.x, end.y - m.pos.y))) return "moving";
      if (atGoal) return "arrived";
      m.path = [];
      return "moving";
    }
    let holdsNext = this.traffic.ownerOf(next.x, next.y) === m.id;
    // A manual vehicle's body can reach into the next cell without holding it: give it room.
    const manned = this.mannedNear(m, next);
    if (manned && holdsNext) {
      if (this.atCellCenter(m)) {
        this.traffic.release(m.id, next);
        holdsNext = false;
      } else if (m.waitTicks > 20 && m.speed < 0.02) {
        // It isn't going away: back onto my own cell centre, where the usual re-routing takes over.
        this.traffic.release(m.id, next);
        m.thought = `Backing off to let ${manned.id} through.`;
        this.moveToward(m, cellCenter(m.cell));
        return "moving";
      } else {
        this.brake(m);
        m.state = "queued";
        m.waitTicks++;
        m.thought = `Giving ${manned.id} room: it isn't under fleet control.`;
        return "waiting";
      }
    }
    if (!holdsNext) {
      if (!this.atCellCenter(m)) {
        // Finish sliding onto the current cell centre first.
        const c = cellCenter(m.cell);
        this.moveToward(m, c, Math.hypot(c.x - m.pos.x, c.y - m.pos.y));
        return "moving";
      }
      // Request the next cell: physical obstacle, reservation and corridor checks.
      const physicallyFree = this.truth.passable(next.x, next.y);
      const free = this.traffic.isFreeFor(m.id, next.x, next.y) && !manned;
      // Heading into a ramp: claim it before stepping into its mouth, so nobody comes up the other
      // way while I stand there (and I never wait in the mouth, where whoever comes out needs to be).
      const after = m.path[m.pathIndex + 2];
      const intoRamp = !!after && !this.traffic.corridorOf(m.cell) && !this.traffic.corridorOf(next) && this.corridorMouths.has(cellKey(next.x, next.y)) && !!this.traffic.corridorOf(after);
      const corridorOk =
        physicallyFree &&
        free &&
        (intoRamp
          ? this.traffic.corridorAllows(m.id, next, after, m.path, m.pathIndex + 1, this.tick, this.stuckInCorridor)
          : this.traffic.corridorAllows(m.id, m.cell, next, m.path, m.pathIndex, this.tick, this.stuckInCorridor));
      if (!physicallyFree || !free || !corridorOk) {
        m.waitTicks++;
        this.brake(m);
        m.state = "queued";
        const blocker = manned?.id ?? this.traffic.ownerOf(next.x, next.y);
        if (!corridorOk && physicallyFree && free) {
          m.thought = "Holding at the one-lane ramp for oncoming traffic.";
          const corridor = this.traffic.corridorOf(intoRamp ? after! : next);
          // Standing where one of them comes out? Step aside now rather than meet it head-on.
          if (corridor && !m.yieldTarget && m.waitTicks % 10 === 1) {
            const mine = cellKey(m.cell.x, m.cell.y);
            const out = [...corridor.occupants].map((id) => this.machine(id)!).find((o) => o && o.path.slice(o.pathIndex, o.pathIndex + 6).some((c) => cellKey(c.x, c.y) === mine));
            if (out && this.pullAside(m, out)) {
              m.thought = `Stepping aside: ${out.id} is coming down the ramp through here.`;
              return "waiting";
            }
          }
          const stuck =
            corridor &&
            corridor.occupants.size > 0 &&
            [...corridor.occupants].every((id) => {
              const o = this.machine(id);
              if (!o || this.offline(o) || o.hold !== null || o.path.length === 0) return true;
              // Or it's trying to come out through the cell I'm standing on: a head-on at the mouth.
              const nxt = o.path[o.pathIndex + 1];
              return o.waitTicks > 40 && !!nxt && this.traffic.ownerOf(nxt.x, nxt.y) === m.id;
            });
          if (stuck && m.waitTicks > 120 && !m.hold && this.corridorMouths.has(cellKey(m.cell.x, m.cell.y))) {
            const keep = new Set<number>([...this.corridorMouths]);
            this.vacate(m, keep, "Backing off the ramp mouth so the machines inside can get out.", 200);
          }
        }
        else if (blocker) m.thought = `Waiting for ${blocker} to clear the way.`;
        else if (!physicallyFree) m.thought = "Something is in my way; checking sensors.";
        this.resolveWait(m, goal, next, blocker);
        return "waiting";
      }
      this.traffic.tryReserve(m.id, next);
      m.waitTicks = 0;
    }
    const ahead = this.clearAhead(m, next);
    if (this.moveToward(m, cellCenter(next), ahead.dist, ahead.leadSpeed, ahead.leadGap)) {
      this.traffic.release(m.id, m.cell);
      m.cell = { ...next };
      m.pathIndex++;
      this.traffic.updateCorridorOccupancy(m.id);
      if (m.cell.x === goal.x && m.cell.y === goal.y) {
        m.speed = 0;
        return "arrived";
      }
    }
    m.state = "driving";
    return "moving";
  }

  /**
   * A machine in a one-lane stretch that won't move on its own: broken, held, off the radio,
   * with no route, an excavator digging out rock there, or one queued behind any of those.
   * (A truck coming to carry the rock away must be let in, or the queue waits for ever.)
   */
  private readonly stuckInCorridor = (id: string): boolean => this.wontMove(id, 0);

  private wontMove(id: string, depth: number): boolean {
    const o = this.machine(id);
    if (!o || o.broken || this.offline(o) || o.hold !== null || (o.path.length === 0 && o.waitTicks === 0 && o.speed < 0.01)) return true;
    if (o.job?.type === "clear" && o.job.phase === "digging") return true;
    if (depth >= 4 || o.waitTicks < 100) return false;
    const nxt = o.path[o.pathIndex + 1];
    const ahead = nxt ? this.traffic.ownerOf(nxt.x, nxt.y) : null;
    return !!ahead && ahead !== id && this.wontMove(ahead, depth + 1);
  }

  private atCellCenter(m: Machine): boolean {
    const c = cellCenter(m.cell);
    return Math.hypot(m.pos.x - c.x, m.pos.y - c.y) < 0.02;
  }

  /**
   * How far (in cells, from where the machine is) it can count on driving: to the centre of
   * `next`, then on along its path while the cells are free, up to a few cells. It stops short
   * of a cell another machine holds, rock, a one-lane stretch locked the other way, or the end
   * of its path. Speed is kept low enough to stop there smoothly.
   * If the cell is held by a machine driving away along the same way, it also gives that
   * machine's speed (along my direction) and the gap to it: the follower matches its speed
   * instead of braking for the cell and speeding up again each time it frees.
   */
  private clearAhead(m: Machine, next: Cell): { dist: number; leadSpeed: number; leadGap: number } {
    const c0 = cellCenter(next);
    let dist = Math.hypot(c0.x - m.pos.x, c0.y - m.pos.y);
    let prev = next;
    for (let i = m.pathIndex + 2; i < m.path.length && i <= m.pathIndex + 1 + LOOKAHEAD_CELLS; i++) {
      const c = m.path[i]!;
      const owner = this.traffic.ownerOf(c.x, c.y);
      if (owner && owner !== m.id) {
        const lead = this.machine(owner);
        if (lead && !lead.spec.flies && !lead.manual && lead.speed > 0.01) {
          const gx = lead.pos.x - m.pos.x;
          const gy = lead.pos.y - m.pos.y;
          const gap = Math.hypot(gx, gy);
          // Its speed along the line from me to it: positive if it's pulling away.
          const along = gap > 1e-6 ? (lead.speed * (Math.cos(lead.heading) * gx + Math.sin(lead.heading) * gy)) / gap : 0;
          if (along > 0.01) return { dist, leadSpeed: along, leadGap: gap - FOLLOW_GAP };
        }
        break;
      }
      if (!this.truth.passable(c.x, c.y) || !this.world.believedPassable(c.x, c.y)) break;
      if (this.mannedNear(m, c)) break;
      if (!this.traffic.corridorOf(prev) && !this.traffic.corridorOpen(m.id, c, m.path, i, this.stuckInCorridor)) break;
      dist += Math.hypot(c.x - prev.x, c.y - prev.y);
      prev = c;
    }
    const open = m.pathIndex + 1 + LOOKAHEAD_CELLS < m.path.length && prev === m.path[m.pathIndex + 1 + LOOKAHEAD_CELLS];
    return { dist: open ? Infinity : dist, leadSpeed: 0, leadGap: Infinity };
  }

  /**
   * Move toward a point with speed limits; returns true on arrival. `stopIn`: the distance
   * (cells) within which it must be able to stop; it slows down gradually to keep that.
   */
  private moveToward(m: Machine, target: Vec2, stopIn = Infinity, leadSpeed = 0, leadGap = Infinity): boolean {
    const dx = target.x - m.pos.x;
    const dy = target.y - m.pos.y;
    const d = Math.hypot(dx, dy);
    if (d < 1e-4) {
      m.pos.x = target.x;
      m.pos.y = target.y;
      return true;
    }
    const want = Math.atan2(dy, dx);
    const diff = wrapAngle(want - m.heading);
    const turnRate = m.kind === "truck" ? 2.2 : m.kind === "excavator" ? 1.2 : 2.6;
    m.heading = wrapAngle(m.heading + Math.max(-turnRate * DT, Math.min(turnRate * DT, diff)));
    const terrain = this.truth.get(Math.floor(m.pos.x), Math.floor(m.pos.y));
    const terrainFactor = terrain === Terrain.Road ? 1 : 1 / Math.min(2.2, TERRAIN_COST[terrain] ?? 2);
    const loaded = m.load && m.load.tonnes > 0;
    const top = (loaded ? m.spec.speedLoaded : m.spec.speed) / CELL_METERS;
    const turnFactor = Math.abs(diff) > 1.2 ? 0.15 : Math.abs(diff) > 0.5 ? 0.5 : 1;
    const slow = (this.slowUntil.get(m.id) ?? 0) > this.tick ? 0.35 : 1;
    const target_v = top * terrainFactor * m.safetyFactor * turnFactor * slow * Math.min(this.sightSpeedFactor(m) * this.tractionFactor(), this.zoneSpeed(m.pos)); // a drawn speed limit caps; it doesn't stack with the weather
    const accel = 0.35 * DT;
    // Never faster than lets it stop, braking gently, where the way ahead ends (a slow creep remains).
    // Following a machine that is moving away: its speed plus what the gap allows, both where
    // the held cell begins and at the following distance. If it brakes, so can I in time.
    const room = (d: number) => Math.sqrt(leadSpeed * leadSpeed + 2 * COMFORT_DECEL * Math.max(0, d));
    const stopV = Number.isFinite(stopIn) ? Math.max(0.12, leadSpeed > 0 ? Math.min(room(stopIn - 0.05), room(leadGap)) : Math.sqrt(2 * COMFORT_DECEL * Math.max(0, stopIn - 0.05))) : Infinity;
    const want_v = Math.min(target_v, stopV);
    m.speed = m.speed < want_v ? Math.min(want_v, m.speed + accel) : Math.max(want_v, m.speed - accel * 3);
    const step = Math.max(m.speed * DT, 0.004);
    if (Math.abs(diff) > 1.2 && d > 0.05) {
      // Mostly turning on the spot (articulated steering): crawl.
      m.pos.x += (dx / d) * step * 0.2;
      m.pos.y += (dy / d) * step * 0.2;
      m.stats.distance += step * 0.2 * CELL_METERS;
      return false;
    }
    if (d <= step) {
      m.pos.x = target.x;
      m.pos.y = target.y;
      m.stats.distance += d * CELL_METERS;
      return true;
    }
    m.pos.x += (dx / d) * step;
    m.pos.y += (dy / d) * step;
    m.stats.distance += step * CELL_METERS;
    return false;
  }

  /** Handle a machine stuck waiting for a cell. */
  private resolveWait(m: Machine, goal: Cell, next: Cell, blocker: string | undefined): void {
    const rank = this.machines.indexOf(m);
    // Loaded trucks have right of way, as on real haul roads.
    const patience = 20 + rank * 6 + (m.load ? 40 : 0);
    if (blocker && next.x === goal.x && next.y === goal.y) {
      // Someone is on my destination (e.g. a truck being loaded): just queue.
      m.thought = `Queued behind ${blocker} for ${goal.x},${goal.y}.`;
      // Unless it's parked there with nothing to do (debris next to the depot puts a work spot on a
      // parking spot): then it moves aside, or this waits forever.
      const b = this.machine(blocker)!;
      const resting = (b.state === "parked" || b.state === "idle") && b.path.length === 0 && b.speed < 0.01;
      // Or it's stuck on my destination waiting for a route of its own (e.g. on the dump spot behind a broken ramp).
      const bGoal = b.goal;
      const noRoute = b.path.length === 0 && !b.pendingDecision;
      const stuckThere =
        b.state === "queued" &&
        b.speed < 0.01 &&
        !!bGoal &&
        (bGoal.x !== goal.x || bGoal.y !== goal.y) &&
        (b.waitTicks > 150 || noRoute || !Number.isFinite(this.cost(b.cell, bGoal)));
      if ((resting || stuckThere) && !this.offline(b) && !b.hold && !b.yieldTarget && m.waitTicks > patience * 3) {
        const moved = this.vacate(b, new Set([cellKey(goal.x, goal.y), cellKey(m.cell.x, m.cell.y)]), `Making room for ${m.id} at ${goal.x},${goal.y}.`, 300);
        // It has nowhere to go, perhaps because I am in its only way out (one behind the other on the ramp): I back off.
        if (!moved && stuckThere && !m.hold && m.waitTicks > patience * 4) {
          this.vacate(m, new Set([cellKey(goal.x, goal.y), cellKey(b.cell.x, b.cell.y)]), `${b.id} is boxed in on my destination; backing off so it can get out.`, 250);
        }
      }
      return;
    }
    if (blocker) {
      const b = this.machine(blocker)!;
      if (!this.offline(b) && !b.spec.flies && b.path.length === 0 && !b.hold && !b.yieldTarget && b.speed < 0.01 && !b.job?.type.match(/^(serve)$/) && b.state !== "loading" && m.waitTicks > patience) {
        // The blocker has nowhere to go: ask it to make room off my route.
        const keep = new Set<number>([cellKey(m.cell.x, m.cell.y)]);
        for (let i = m.pathIndex; i < Math.min(m.path.length, m.pathIndex + 14); i++) keep.add(cellKey(m.path[i]!.x, m.path[i]!.y));
        if (this.vacate(b, keep, `Making room for ${m.id}.`, 300)) return;
      }
      const bNext = b.path[b.pathIndex + 1];
      const headOn = bNext && bNext.x === m.cell.x && bNext.y === m.cell.y;
      const stationary = b.speed < 0.01 && (this.offline(b) || b.state === "loading" || b.state === "waiting_load" || b.state === "digging" || b.state === "parked" || b.state === "idle");
      if ((headOn || stationary) && m.waitTicks > patience && m.replanCooldown === 0) {
        m.avoid.set(cellKey(next.x, next.y), this.tick + 100);
        m.replanCooldown = 30;
        if (this.plan(m, goal)) {
          m.thought = headOn ? `Head-on with ${blocker}: I'm yielding and going around.` : `${blocker} is stationary; routing around it.`;
          this.log("traffic", m.thought, m.id);
        } else {
          m.avoid.delete(cellKey(next.x, next.y));
          this.plan(m, goal);
          if (headOn && this.pullAside(m, b)) {
            m.thought = `Head-on with ${blocker} and no way around: pulling aside to let it pass.`;
            this.log("traffic", m.thought, m.id);
          } else if (headOn && this.traffic.corridorOf(m.cell)) {
            // Head-on inside a one-lane corridor: whoever can back out does; ties go by fleet order.
            const keepFor = (o: Machine) => {
              const keep = new Set<number>([cellKey(o.cell.x, o.cell.y)]);
              for (let i = o.pathIndex; i < Math.min(o.path.length, o.pathIndex + 14); i++) keep.add(cellKey(o.path[i]!.x, o.path[i]!.y));
              return keep;
            };
            const iCan = this.vacate(m, keepFor(b), "", 0, true);
            const theyCan = this.vacate(b, keepFor(m), "", 0, true);
            if (iCan && (!theyCan || this.machines.indexOf(m) > this.machines.indexOf(b))) {
              this.vacate(m, keepFor(b), `Head-on with ${blocker} on the one-lane ramp: backing out to let it through.`, 250);
            }
          }
        }
      } else if (m.waitTicks > 200 && m.replanCooldown === 0) {
        m.replanCooldown = 50;
        m.avoid.set(cellKey(next.x, next.y), this.tick + 80);
        if (!this.plan(m, goal)) {
          m.avoid.clear();
          this.plan(m, goal);
        }
      }
    } else if (!this.truth.passable(next.x, next.y) && m.waitTicks > 30 && m.replanCooldown === 0) {
      // Physically blocked by something the fleet hasn't classified yet.
      m.replanCooldown = 30;
      this.plan(m, goal);
    }
  }

  /** Move one cell out of `other`'s way, if there is a free neighbour. */
  private pullAside(m: Machine, other: Machine): boolean {
    const otherPath = new Set<number>();
    for (let i = other.pathIndex; i < Math.min(other.path.length, other.pathIndex + 5); i++) {
      const c = other.path[i]!;
      otherPath.add(cellKey(c.x, c.y));
    }
    let best: Cell | null = null;
    let bestScore = -Infinity;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const c = { x: m.cell.x + dx, y: m.cell.y + dy };
        const k = cellKey(c.x, c.y);
        if (otherPath.has(k) || !this.world.believedPassable(c.x, c.y) || !this.truth.passable(c.x, c.y)) continue;
        if (!this.traffic.isFreeFor(m.id, c.x, c.y) || this.traffic.corridorOf(c) || this.noGoHas(k)) continue;
        if (dx !== 0 && dy !== 0 && (!this.truth.passable(m.cell.x + dx, m.cell.y) || !this.truth.passable(m.cell.x, m.cell.y + dy))) continue;
        let score = 0;
        for (const pk of otherPath) score += Math.hypot((pk % 4096) - c.x, Math.floor(pk / 4096) - c.y);
        if (score > bestScore) {
          bestScore = score;
          best = c;
        }
      }
    if (!best) return false;
    m.yieldTarget = best;
    m.path = [];
    return true;
  }

  private blocksCorridor(m: Machine): boolean {
    return !m.spec.flies && (!!this.traffic.corridorOf(m.cell) || this.corridorMouths.has(cellKey(m.cell.x, m.cell.y)));
  }

  /**
   * Send `m` to the nearest free cell that is outside corridors and their
   * mouths, off any working spot, and not in `keepClear`. Breadth-first over
   * the fleet's map; returns false if there is nowhere to go.
   */
  private vacate(m: Machine, keepClear: Set<number>, why: string, ticks: number, dryRun = false): boolean {
    if (m.spec.flies || this.offline(m)) return false;
    const spots = new Set<number>();
    for (const p of this.piles) for (const c of [p.def.loaderSpot, p.def.truckSpot, ...p.def.altTruckSpots]) spots.add(cellKey(c.x, c.y));
    for (const d of this.dumps) spots.add(cellKey(d.def.dumpSpot.x, d.def.dumpSpot.y));
    for (const t of this.clearTargets) if (!t.cleared) spots.add(cellKey(t.def.workSpot.x, t.def.workSpot.y));
    const startKey = cellKey(m.cell.x, m.cell.y);
    const seen = new Set<number>([startKey]);
    let frontier: Cell[] = [m.cell];
    for (let depth = 0; depth < 25 && frontier.length; depth++) {
      const nextFrontier: Cell[] = [];
      for (const c of frontier)
        for (const [dx, dy] of NEIGHBORS8) {
          const x = c.x + dx;
          const y = c.y + dy;
          const k = cellKey(x, y);
          if (seen.has(k)) continue;
          // A blocked corner cut doesn't make the cell unreachable: it may still be reached straight on.
          if (dx !== 0 && dy !== 0 && (!this.truth.passable(c.x + dx, c.y) || !this.truth.passable(c.x, c.y + dy))) continue;
          seen.add(k);
          if (!this.world.believedPassable(x, y) || !this.truth.passable(x, y) || this.noGoHas(k)) continue;
          if (!this.traffic.isFreeFor(m.id, x, y)) continue;
          const cell = { x, y };
          if (!keepClear.has(k) && !spots.has(k) && !this.traffic.corridorOf(cell) && !this.corridorMouths.has(k)) {
            if (dryRun) return true;
            m.hold = { cell, until: this.tick + ticks, why };
            m.path = [];
            m.waitTicks = 0;
            m.thought = why;
            this.log("traffic", `${m.id}: ${why}`, m.id);
            return true;
          }
          nextFrontier.push(cell);
        }
      frontier = nextFrontier;
    }
    return false;
  }

  // ----------------------------------------------------------------- safety

  /**
   * Deterministic safety layer. Uses only perceived tracks (own sensors + the
   * shared map), never ground truth. Can always override job logic.
   */
  private safetyLayer(m: Machine): void {
    let nearest = Infinity;
    let stop = false;
    let nearestTrack: Track | undefined;
    for (const t of this.world.tracks) {
      if (t.cls !== "person" || t.confidence < 0.3 || this.tick - t.lastTick > 8) continue;
      const dx = t.pos.x - m.pos.x;
      const dy = t.pos.y - m.pos.y;
      const d = Math.hypot(dx, dy);
      if (d < nearest) {
        nearest = d;
        nearestTrack = t;
      }
      const ang = Math.abs(wrapAngle(Math.atan2(dy, dx) - m.heading));
      // Hysteresis: once stopped, the zone must be clear by a 30% margin to resume.
      const k = m.estopTicks > 0 ? 1.3 : 1;
      if (d < SAFETY.closeStop * k || (d < this.stopDistance() * k && ang < SAFETY.frontArc * k)) stop = true;
    }
    const wasStopped = m.estopTicks > 0;
    let manned: Machine | undefined;
    for (const o of this.machines) {
      if (!o.manual || o === m) continue;
      const dx = o.pos.x - m.pos.x;
      const dy = o.pos.y - m.pos.y;
      const d = Math.hypot(dx, dy);
      const ang = Math.abs(wrapAngle(Math.atan2(dy, dx) - m.heading));
      const k = wasStopped ? 1.2 : 1;
      // Its position comes over the radio, so no sensing is needed; its intentions are unknown,
      // so a moving one ahead gets room. A parked one is just a cell to route around.
      const moving = Math.abs(o.speed) > 0.05;
      if (d < (moving ? 0.95 : 0.8) * k || (moving && d < 1.9 * k && ang < SAFETY.frontArc * k)) {
        if (!manned || d < nearest) manned = o;
        nearest = Math.min(nearest, d);
        stop = true;
      }
    }
    // The proximity ring sees all round, blind spots included; it can't tell what it is, so anything close counts.
    const close = m.proximity < SAFETY.closeStop * (wasStopped ? 1.3 : 1);
    if (close && !stop) {
      stop = true;
      nearest = Math.min(nearest, m.proximity);
    }
    if (stop) {
      if (!wasStopped) {
        m.stats.estops++;
        this.metrics.estops++;
        const what = manned ? `${manned.id} (${manned.manual!.by === "driver" ? "manned" : "remote-driven"})` : close && !nearestTrack ? "proximity sensor return" : "person detected";
        this.log("safety", `${m.id} EMERGENCY STOP: ${what} ${(nearest * CELL_METERS).toFixed(0)} m away.`, m.id);
        this.record(m, "estop", `Emergency stop: ${what} ${(nearest * CELL_METERS).toFixed(0)} m away.`, manned?.id ?? null);
        m.thought = manned
          ? `${manned.id} is ${manned.manual!.by === "driver" ? "driven by a person" : "driven by the operator"}, ${(nearest * CELL_METERS).toFixed(0)} m away: stopped until it's clear.`
          : close && !nearestTrack ? `Something ${(nearest * CELL_METERS).toFixed(0)} m away on the proximity sensor: stopped.` : `Person ${(nearest * CELL_METERS).toFixed(0)} m away: stopped.`;
      }
      m.estopTicks++;
      m.clearTicks = 0;
      m.safetyFactor = 0;
      if (m.estopTicks > SAFETY.hazardDecisionTicks && !m.decisionCooldown.hazard_response && nearestTrack) {
        this.requestHazardDecision(m, nearestTrack, nearest);
      }
      return;
    }
    if (wasStopped) {
      m.clearTicks++;
      if (m.clearTicks < SAFETY.resumeTicks) {
        m.safetyFactor = 0;
        return;
      }
      this.log("safety", `${m.id} resuming: area clear for ${(SAFETY.resumeTicks / TICK_HZ).toFixed(1)} s.`, m.id);
      m.thought = "Area clear, resuming.";
      m.estopTicks = 0;
      m.clearTicks = 0;
    }
    if (m.sensorFault === "camera" && !this.escorted(m)) {
      for (const t of this.world.tracks) {
        if (t.cls !== "unknown" || this.tick - t.lastTick > 8) continue;
        nearest = Math.min(nearest, Math.max(SAFETY.stopDistance, Math.hypot(t.pos.x - m.pos.x, t.pos.y - m.pos.y)));
      }
    }
    m.safetyFactor = nearest < SAFETY.slowDistance ? 0.3 + 0.7 * ((nearest - SAFETY.stopDistance) / (SAFETY.slowDistance - SAFETY.stopDistance)) : 1;
    m.safetyFactor = Math.max(0.3, Math.min(1, m.safetyFactor));
  }

  // -------------------------------------------------------------- decisions

  private newDecision(m: Machine, kind: DecisionKind, question: string, context: DecisionRequest["context"], subject: string | null): DecisionRequest {
    const req: DecisionRequest = {
      id: `dec-${this.nextDecisionId++}`,
      tick: this.tick,
      machineId: m.id,
      kind,
      question,
      options: DECISION_OPTIONS[kind],
      context: { machine: m.id, machineKind: m.kind, loaded: !!m.load, ...context },
      subject,
      status: "pending",
    };
    this.decisions.set(req.id, req);
    m.pendingDecision = req.id;
    m.decisionCooldown[kind] = 100;
    this.metrics.decisions++;
    this.log("decision", `${m.id} asks: ${question}`, m.id);
    return req;
  }

  /**
   * A question about a person or an unclassified object is moot once the fleet no longer
   * tracks it (the person walked off, a ghost detection faded). Waiting a few seconds first
   * keeps a flickering track from withdrawing and re-asking in a loop. The machine stays
   * stopped until then, so withdrawing never makes anything less safe: the safety layer
   * still runs on whatever is perceived next.
   */
  private decisionMoot(d: DecisionRequest): boolean {
    if (d.kind === "blocked_route" || !d.subject) return false;
    if (this.tick - d.tick < 3 * TICK_HZ) return false;
    return !this.world.tracks.some((t) => t.id === d.subject);
  }

  private requestHazardDecision(m: Machine, track: Track, d: number): void {
    const avoid = this.personAvoidSet(2.5);
    let detour = -1;
    if (m.goal) {
      const base = this.cost(m.cell, m.goal);
      const alt = findPath(this.world.known, m.cell, m.goal, {
        isBlocked: (x, y) => this.pathBlocked(m, m.goal!)(x, y) || avoid.has(cellKey(x, y)),
      });
      if (alt && Number.isFinite(base) && base > 0) detour = alt.cost / base;
    }
    const age = (this.tick - track.firstTick) / TICK_HZ;
    this.newDecision(
      m,
      "hazard_response",
      `A person is ${(d * CELL_METERS).toFixed(0)} m from me and I've been stopped ${(m.estopTicks / TICK_HZ).toFixed(0)} s. Wait, reroute, or call the operator?`,
      {
        personDistanceM: round(d * CELL_METERS),
        stoppedSeconds: round(m.estopTicks / TICK_HZ),
        trackConfidence: round(track.confidence),
        trackAgeSeconds: round(age),
        personsNearby: this.world.personTracks().filter((t) => Math.hypot(t.pos.x - m.pos.x, t.pos.y - m.pos.y) < 6).length,
        rerouteAvailable: detour > 0,
        detourRatio: detour > 0 ? round(detour) : -1,
      },
      track.id,
    );
  }

  private personAvoidSet(radius: number): Set<number> {
    const s = new Set<number>();
    for (const t of this.world.personTracks()) {
      const r = Math.ceil(radius);
      for (let dy = -r; dy <= r; dy++)
        for (let dx = -r; dx <= r; dx++) {
          const x = Math.floor(t.pos.x) + dx;
          const y = Math.floor(t.pos.y) + dy;
          if (Math.hypot(x + 0.5 - t.pos.x, y + 0.5 - t.pos.y) <= radius) s.add(cellKey(x, y));
        }
    }
    return s;
  }

  /** Called from perception: unknown objects near a machine's path. */
  private checkUnknownObjects(m: Machine): void {
    if (m.spec.flies || m.pendingDecision || m.decisionCooldown.unknown_object || this.offline(m)) return;
    if (m.path.length === 0) return;
    for (const t of this.world.tracks) {
      if (t.cls !== "unknown" || t.hits < 3 || t.confidence < 0.35) continue;
      if (this.dismissed.has(`${m.id}:${t.id}`)) continue;
      const d = Math.hypot(t.pos.x - m.pos.x, t.pos.y - m.pos.y);
      if (d > 4.5) continue;
      let onPath = false;
      for (let i = m.pathIndex; i < Math.min(m.path.length, m.pathIndex + 10); i++) {
        const c = m.path[i]!;
        if (Math.hypot(c.x + 0.5 - t.pos.x, c.y + 0.5 - t.pos.y) < 1.2) onPath = true;
      }
      if (!onPath) continue;
      this.newDecision(
        m,
        "unknown_object",
        `Unclassified object ${(d * CELL_METERS).toFixed(0)} m ahead on my path. Treat it as an obstacle, pass slowly, or call the operator?`,
        {
          distanceM: round(d * CELL_METERS),
          trackConfidence: round(t.confidence),
          hits: t.hits,
          seenByMachines: t.seenBy.length,
          personVotes: round(t.votes.person),
          debrisVotes: round(t.votes.debris),
          unknownVotes: round(t.votes.unknown),
          ageSeconds: round((this.tick - t.firstTick) / TICK_HZ),
        },
        t.id,
      );
      return;
    }
  }

  private onNoPath(m: Machine, goal: Cell): void {
    if (m.pendingDecision || m.decisionCooldown.blocked_route) {
      m.thought = "No route to my destination right now; holding.";
      return;
    }
    const debris = this.debrisOnIdealPath(m, goal);
    if (debris && this.clearingPlannedFor(debris)) {
      m.thought = "No route until the debris is cleared; clearing is under way.";
      return;
    }
    this.newDecision(
      m,
      "blocked_route",
      `No route to (${goal.x},${goal.y}) on the shared map${debris ? " because of detected debris" : ""}. What should I do?`,
      {
        routeExists: false,
        detourRatio: -1,
        debrisOnRoute: !!debris,
        debrisCells: debris?.length ?? 0,
        excavatorAvailable: this.machines.some((x) => x.kind === "excavator" && !x.broken),
        clearingAlreadyPlanned: debris ? this.clearingPlannedFor(debris) : false,
      },
      debris ? `cell:${debris[0]!.x},${debris[0]!.y}` : null,
    );
  }

  private checkDetour(m: Machine, goal: Cell): void {
    if (m.decisionCooldown.blocked_route || m.pendingDecision || m.path.length < 2) return;
    const debris = this.debrisOnIdealPath(m, goal);
    if (!debris || this.clearingPlannedFor(debris)) return;
    const ideal = findPath(this.world.known, m.cell, goal, {
      isBlocked: (x, y) => !this.world.known.passable(x, y) || (this.noGoHas(cellKey(x, y)) && !(x === goal.x && y === goal.y)),
    });
    // The detour on the fleet's map as it is now (the current path may predate the detection).
    const detour = findPath(this.world.known, m.cell, goal, { isBlocked: this.pathBlocked(m, goal) });
    if (!ideal || !detour || ideal.cost <= 0) return;
    const actual = detour.cost;
    if (actual < ideal.cost * 1.5) return;
    this.newDecision(
      m,
      "blocked_route",
      `Detected debris blocks my usual route; the detour is ${(actual / ideal.cost).toFixed(1)}x longer. Reroute, request clearing, wait, or call the operator?`,
      {
        routeExists: true,
        detourRatio: round(actual / ideal.cost),
        debrisOnRoute: true,
        debrisCells: debris.length,
        excavatorAvailable: this.machines.some((x) => x.kind === "excavator" && !x.broken),
        clearingAlreadyPlanned: false,
      },
      `cell:${debris[0]!.x},${debris[0]!.y}`,
    );
  }

  /** Debris cells on the path the machine would take if the debris weren't there. */
  private debrisOnIdealPath(m: Machine, goal: Cell): Cell[] | null {
    if (this.world.debrisCells.size === 0) return null;
    const ideal = findPath(this.world.known, m.cell, goal, {
      isBlocked: (x, y) => !this.world.known.passable(x, y) || (this.noGoHas(cellKey(x, y)) && !(x === goal.x && y === goal.y)),
    });
    if (!ideal) return null;
    for (const c of ideal.cells) {
      if (this.world.debrisCells.has(cellKey(c.x, c.y))) return this.debrisCluster(c);
    }
    return null;
  }

  private debrisCluster(start: Cell): Cell[] {
    const out: Cell[] = [];
    const seen = new Set<number>([cellKey(start.x, start.y)]);
    const stack = [start];
    while (stack.length) {
      const c = stack.pop()!;
      out.push(c);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const k = cellKey(c.x + dx, c.y + dy);
          if (seen.has(k) || !this.world.debrisCells.has(k)) continue;
          seen.add(k);
          stack.push({ x: c.x + dx, y: c.y + dy });
        }
    }
    return out.sort((a, b) => a.y - b.y || a.x - b.x);
  }

  private clearingPlannedFor(cells: Cell[]): boolean {
    const keys = new Set(cells.map((c) => cellKey(c.x, c.y)));
    return this.clearTargets.some(
      (t) =>
        !t.cleared &&
        t.def.cells.some((c) => keys.has(cellKey(c.x, c.y))) &&
        this.tasks.some((task) => task.spec.kind === "clear" && task.spec.target === t.def.id && task.status !== "cancelled" && task.status !== "failed"),
    );
  }

  /** Create (or find) a clear target for a debris cluster and schedule it. */
  private requestClearing(m: Machine, cells: Cell[]): void {
    const keys = new Set(cells.map((c) => cellKey(c.x, c.y)));
    let target = this.clearTargets.find((t) => !t.cleared && t.def.cells.some((c) => keys.has(cellKey(c.x, c.y))));
    if (!target) {
      // Work spot: a believed-passable neighbour, closest to the excavator.
      const exc = this.machines.find((x) => x.kind === "excavator" && !x.broken);
      const spots: Cell[] = [];
      for (const c of cells)
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const s = { x: c.x + dx, y: c.y + dy };
            if (keys.has(cellKey(s.x, s.y)) || !this.world.believedPassable(s.x, s.y)) continue;
            spots.push(s);
          }
      spots.sort((a, b) => (exc ? this.cost(exc.cell, a) - this.cost(exc.cell, b) : 0) || a.y - b.y || a.x - b.x);
      const workSpot = spots.find((s) => !exc || Number.isFinite(this.cost(exc.cell, s))) ?? spots[0];
      if (!workSpot) {
        this.log("warning", `No place for an excavator to work on the debris near ${m.id}.`, m.id);
        return;
      }
      const id = `debris-${this.nextDebrisTarget++}`;
      const restore = this.placedDebris.get(cellKey(cells[0]!.x, cells[0]!.y)) ?? Terrain.Road;
      target = clearTargetState({ id, name: `Debris ${id.split("-")[1]} at (${cells[0]!.x},${cells[0]!.y})`, cells, restoreTo: restore, workSpot }, true);
      this.clearTargets.push(target);
    }
    const id = target.def.id;
    if (!this.tasks.some((t) => t.spec.kind === "clear" && t.spec.target === id && t.status !== "cancelled")) {
      this.addTask({ id: `clear-${id}`, kind: "clear", target: id, dependsOn: [] }, `requested by ${m.id}`);
    }
  }

  private resolveDecision(result: DecisionResult): void {
    const req = this.decisions.get(result.requestId);
    if (!req || req.status === "resolved") return;
    const m = this.machine(req.machineId);
    if (!m) return;
    const valid = (req.options as readonly string[]).includes(result.choice);
    const threshold = this.thresholdFor(req.kind);
    const lowConfidence = result.provider !== "operator" && result.confidence < threshold;
    if (!valid || result.choice === "request_operator" || lowConfidence) {
      if (result.provider === "operator" && !valid) return;
      const reason = !valid
        ? `invalid choice "${result.choice}"`
        : lowConfidence
          ? `confidence ${result.confidence.toFixed(2)} < ${threshold.toFixed(2)}`
          : "requested";
      if (req.status !== "operator") {
        req.status = "operator";
        this.metrics.operatorCalls++;
        this.decisionLog.push({ request: req, result, escalated: true });
        this.log("operator", `${m.id} hands over to the remote operator (${reason}). ${result.provider}: ${result.rationale}`, m.id);
        m.thought = `Not confident enough (${reason}); asking the remote operator.`;
      }
      return;
    }
    req.status = "resolved";
    m.pendingDecision = null;
    this.decisionLog.push({ request: req, result, escalated: false });
    const pct = Math.round(result.confidence * 100);
    this.log("decision", `${m.id} → ${result.choice} (${result.provider}, ${pct}%, ${result.latencyMs} ms): ${result.rationale}`, m.id);
    m.thought = `Decided to ${result.choice.replace(/_/g, " ")} (${result.provider} ${pct}%). ${result.rationale}`;

    switch (req.kind) {
      case "hazard_response":
        if (result.choice === "reroute") {
          for (const k of this.personAvoidSet(2.8)) m.berth.set(k, this.tick + 300);
          m.estopTicks = 0;
          m.clearTicks = 0;
          if (m.goal && this.atCellCenter(m)) this.plan(m, m.goal);
          m.decisionCooldown.hazard_response = 120;
        } else {
          m.decisionCooldown.hazard_response = 200;
        }
        break;
      case "unknown_object":
        if (req.subject) this.dismissed.add(`${m.id}:${req.subject}`);
        if (result.choice === "treat_as_obstacle" && req.subject) {
          const t = this.world.tracks.find((x) => x.id === req.subject);
          if (t && t.votes.person > t.votes.debris) {
            // Possibly a person: everyone keeps a temporary berth instead of mapping it as debris.
            for (const o of this.machines) {
              if (o.spec.flies) continue;
              for (let dy = -1; dy <= 1; dy++)
                for (let dx = -1; dx <= 1; dx++) o.berth.set(cellKey(Math.floor(t.pos.x) + dx, Math.floor(t.pos.y) + dy), this.tick + 300);
              o.mapVersion = -1;
            }
          } else this.world.promoteToDebris(req.subject);
        } else if (result.choice === "proceed_slowly") {
          this.slowUntil.set(m.id, this.tick + 100);
        }
        break;
      case "blocked_route": {
        const cellRef = req.subject?.startsWith("cell:") ? req.subject.slice(5).split(",").map(Number) : null;
        if (result.choice === "request_clearing" && cellRef) {
          const [x, y] = cellRef as [number, number];
          if (this.world.debrisCells.has(cellKey(x, y))) this.requestClearing(m, this.debrisCluster({ x, y }));
          m.decisionCooldown.blocked_route = 300;
        } else if (result.choice === "reroute") {
          m.decisionCooldown.blocked_route = 400;
        } else {
          m.decisionCooldown.blocked_route = 150;
        }
        m.replanCooldown = 0;
        m.mapVersion = -1;
        break;
      }
    }
  }

  // ------------------------------------------------------- people & debris

  private spawnPerson(cell: Cell): void {
    if (!this.truth.passable(cell.x, cell.y)) return;
    // People walk in; they don't appear underneath a machine.
    const c = cellCenter(cell);
    const near = this.machines.find((m) => !m.spec.flies && Math.hypot(m.pos.x - c.x, m.pos.y - c.y) < 1.5);
    if (near) {
      this.log("warning", `Can't put a person at (${cell.x},${cell.y}): ${near.id} is right there.`);
      return;
    }
    const p: Person = {
      id: `P${this.nextPersonId++}`,
      pos: cellCenter(cell),
      heading: 0,
      target: cellCenter(cell),
      pause: 20,
      speed: 1.3 / CELL_METERS,
      ttl: PERSON_TTL_TICKS,
      leaving: false,
    };
    this.people.push(p);
    this.log("info", `A person (${p.id}) walked onto the site at (${cell.x},${cell.y}). The fleet doesn't know yet.`);
  }

  private updatePeople(): void {
    const gone: Person[] = [];
    for (const p of this.people) {
      if (!p.leaving && --p.ttl <= 0) {
        p.leaving = true;
        p.pause = 0;
        const exit = this.nearestOffRoad({ x: Math.floor(p.pos.x), y: Math.floor(p.pos.y) });
        p.target = exit ? cellCenter(exit) : { ...p.pos };
      }
      if (p.leaving) {
        const d = Math.hypot(p.target.x - p.pos.x, p.target.y - p.pos.y);
        const step = Math.min(d, p.speed * DT);
        const nx = d > 0 ? p.pos.x + ((p.target.x - p.pos.x) / d) * step : p.pos.x;
        const ny = d > 0 ? p.pos.y + ((p.target.y - p.pos.y) / d) * step : p.pos.y;
        if (d < 0.05 || !this.truth.passable(Math.floor(nx), Math.floor(ny))) gone.push(p);
        else {
          p.heading = Math.atan2(p.target.y - p.pos.y, p.target.x - p.pos.x);
          p.pos.x = nx;
          p.pos.y = ny;
        }
        continue;
      }
      if (p.pause > 0) {
        p.pause--;
        continue;
      }
      const dx = p.target.x - p.pos.x;
      const dy = p.target.y - p.pos.y;
      const d = Math.hypot(dx, dy);
      if (d < 0.05) {
        // Pick a new nearby target.
        for (let tries = 0; tries < 10; tries++) {
          const tx = Math.floor(p.pos.x) + this.rng.int(-4, 5);
          const ty = Math.floor(p.pos.y) + this.rng.int(-4, 5);
          if (this.truth.passable(tx, ty) && !this.blastCells.has(cellKey(tx, ty))) {
            p.target = { x: tx + this.rng.range(0.2, 0.8), y: ty + this.rng.range(0.2, 0.8) };
            break;
          }
        }
        p.pause = this.rng.int(10, 60);
        continue;
      }
      const step = Math.min(d, p.speed * DT);
      const nx = p.pos.x + (dx / d) * step;
      const ny = p.pos.y + (dy / d) * step;
      if (this.truth.passable(Math.floor(nx), Math.floor(ny))) {
        p.pos.x = nx;
        p.pos.y = ny;
        p.heading = Math.atan2(dy, dx);
      } else p.target = { ...p.pos };
    }
    for (const p of gone) {
      this.people.splice(this.people.indexOf(p), 1);
      this.log("info", `${p.id} walked off the haul roads and left the work area.`);
    }
  }

  /** Closest open ground cell that is not a road, for people leaving the work area. */
  private nearestOffRoad(from: Cell): Cell | null {
    let best: Cell | null = null;
    let bestD = Infinity;
    for (let dy = -8; dy <= 8; dy++)
      for (let dx = -8; dx <= 8; dx++) {
        const x = from.x + dx;
        const y = from.y + dy;
        if (this.truth.get(x, y) !== Terrain.Ground) continue;
        const d = dx * dx + dy * dy;
        if (d < bestD && lineCells(from, { x, y }).every((c) => this.truth.passable(c.x, c.y))) {
          bestD = d;
          best = { x, y };
        }
      }
    return best;
  }

  private placeDebris(cell: Cell): void {
    const { x, y } = cell;
    if (!this.truth.passable(x, y)) return;
    if (this.traffic.ownerOf(x, y)) {
      this.log("warning", `Can't drop debris on a machine at (${x},${y}).`);
      return;
    }
    this.placedDebris.set(cellKey(x, y), this.truth.get(x, y));
    this.truth.set(x, y, Terrain.Rock);
    this.log("info", `Debris fell at (${x},${y}). The fleet will only know once a sensor sees it.`);
  }

  private breakMachine(id: string): void {
    const m = this.machine(id);
    if (!m || m.broken || m.kind === "water") return;
    if (m.manual) this.takeControl(m.id, false);
    if (m.pendingDecision) {
      const d = this.decisions.get(m.pendingDecision);
      if (d) d.status = "resolved";
      m.pendingDecision = null;
    }
    this.abortJob(m, "breakdown");
    m.commsLost = null;
    m.broken = true;
    m.state = "broken";
    m.speed = 0;
    // Keep only the cell it stands on.
    const keep = this.atCellCenter(m) ? m.cell : this.nearestHeldCell(m);
    m.cell = keep;
    m.pos = cellCenter(keep);
    this.traffic.releaseAllExcept(m.id, keep);
    this.traffic.tryReserve(m.id, keep);
    this.traffic.updateCorridorOccupancy(m.id);
    m.thought = "Hydraulic failure. Out of service until repaired.";
    this.log("warning", `${m.name} broke down at (${keep.x},${keep.y}). Its work goes back to the pool.`, m.id);
    for (const o of this.machines) o.mapVersion = -1;
  }

  /**
   * Drop reservations a machine no longer needs. A machine holds the cell it stands on, the next cell
   * of its path (or its yield target) and any cell its body still overlaps. A reservation can be left
   * behind when a path is replaced after the next cell was reserved; left alone it blocks the ramp forever.
   */
  private pruneReservations(): void {
    for (const m of this.machines) {
      if (m.spec.flies || m.broken || m.manual) continue;
      const next = m.path[m.pathIndex + 1];
      for (const k of this.traffic.heldBy(m.id)) {
        const x = k % 4096;
        const y = Math.floor(k / 4096);
        if (x === m.cell.x && y === m.cell.y) continue;
        if (next && next.x === x && next.y === y) continue;
        if (m.yieldTarget && m.yieldTarget.x === x && m.yieldTarget.y === y) continue;
        if (m.commsLost && m.commsLost.stop.x === x && m.commsLost.stop.y === y) continue;
        if (Math.abs(m.pos.x - (x + 0.5)) < 1 && Math.abs(m.pos.y - (y + 0.5)) < 1) continue;
        this.traffic.release(m.id, { x, y });
      }
    }
  }

  // ------------------------------------------------------------- manual control

  /** The manned water truck: on (drives its loop along the main road) or off (leaves). */
  private setManned(on: boolean): void {
    const w = this.machine("W1");
    if (!on) {
      if (!w) return;
      this.traffic.releaseAllExcept(w.id, null);
      this.traffic.updateCorridorOccupancy(w.id);
      this.machines.splice(this.machines.indexOf(w), 1);
      this.log("info", "The manned water truck left the haul road.");
      for (const o of this.machines) o.mapVersion = -1;
      return;
    }
    if (w) return;
    // Start at the first waypoint nobody is near.
    const start = this.site.waterRoute.findIndex((p) => this.machines.every((m) => m.spec.flies || Math.hypot(m.pos.x - p.x, m.pos.y - p.y) > 1.6) && this.people.every((q) => Math.hypot(q.pos.x - p.x, q.pos.y - p.y) > 1.6));
    if (start < 0) {
      this.log("warning", "No clear spot on the main road for the water truck right now.");
      return;
    }
    const p = this.site.waterRoute[start]!;
    const next = this.site.waterRoute[(start + 1) % this.site.waterRoute.length]!;
    const m = createMachine({ id: "W1", name: "Water truck (manned)", kind: "water" }, { x: Math.floor(p.x), y: Math.floor(p.y) });
    m.heading = Math.atan2(next.y - p.y, next.x - p.x);
    m.manual = { by: "driver", throttle: 1, steer: 0, wp: (start + 1) % this.site.waterRoute.length, blocked: null, stuckTicks: 0 };
    m.state = "manual";
    m.thought = "Wetting the haul road against dust. I drive myself; the fleet only sees my GPS.";
    this.machines.push(m);
    this.traffic.tryReserve(m.id, m.cell);
    this.log("info", "A manned water truck (W1) joined the main road. The fleet can't plan for it; it only knows where it is.", m.id);
  }

  /** The remote operator takes a machine over (its job goes back to the auction), or hands it back. */
  private takeControl(id: string, on: boolean): void {
    const m = this.machine(id);
    if (!m || m.spec.flies || m.kind === "water") return;
    if (on) {
      if (m.broken || m.manual) return;
      if (m.pendingDecision) {
        const d = this.decisions.get(m.pendingDecision);
        if (d) d.status = "resolved";
        m.pendingDecision = null;
      }
      // A truck already tipping finishes the tip first: the load is in the dump, not back on the road.
      if (m.job?.type === "haul" && m.job.phase === "dumping") {
        m.job.timer = 1;
        this.runJob(m);
      }
      if (m.job) this.abortJob(m, "remote operator took control");
      m.commsLost = null;
      m.hold = null;
      m.yieldTarget = null;
      m.estopTicks = 0;
      m.manual = { by: "operator", throttle: 0, steer: 0, wp: 0, blocked: null, stuckTicks: 0 };
      m.state = "manual";
      m.thought = "Remote operator driving. The fleet treats me as a vehicle it can't predict.";
      // Machines already this close (a normal convoy gap) aren't a new hazard; only closing in counts.
      for (const a of this.machines) if (a !== m && Math.hypot(a.pos.x - m.pos.x, a.pos.y - m.pos.y) < 0.85) this.closeAtTakeover.add(`${a.id}:${m.id}`);
      this.log("operator", `The remote operator took manual control of ${m.name}. Its work goes back to the auction.`, m.id);
    } else {
      if (!m.manual) return;
      m.manual = null;
      m.speed = 0;
      m.state = "idle";
      m.idleTicks = 0;
      m.path = [];
      m.cell = { x: Math.floor(m.pos.x), y: Math.floor(m.pos.y) };
      this.traffic.releaseAllExcept(m.id, m.cell);
      this.traffic.tryReserve(m.id, m.cell);
      this.traffic.updateCorridorOccupancy(m.id);
      m.thought = "Back under autonomous control.";
      this.log("operator", `${m.name} handed back to the fleet at (${m.cell.x},${m.cell.y}).`, m.id);
    }
    for (const o of this.machines) o.mapVersion = -1;
  }

  /**
   * Continuous driving outside the cell grid. A person (or the operator) steers; the vehicle's
   * own assist refuses to drive into a machine or a person ahead, as on real remote-driving kits.
   * It holds the cell it is in and the one it is heading into, so the fleet routes around it.
   */
  private driveManual(m: Machine): void {
    const c = m.manual!;
    m.state = "manual";
    let throttle = c.throttle;
    if (c.by === "driver") {
      const wp = this.site.waterRoute[c.wp]!;
      const dx = wp.x - m.pos.x;
      const dy = wp.y - m.pos.y;
      if (Math.hypot(dx, dy) < 0.35) c.wp = (c.wp + 1) % this.site.waterRoute.length;
      const want = Math.atan2(dy, dx);
      const diff = wrapAngle(want - m.heading);
      m.heading = wrapAngle(m.heading + Math.max(-1.6 * DT, Math.min(1.6 * DT, diff)));
      throttle = Math.abs(diff) > 1 ? 0.3 : 1;
      // A person stuck nose to nose with a machine that isn't moving backs up a little and
      // gives it time to pass. Once started, the manoeuvre runs its course.
      if (c.stuckTicks > 40) c.stuckTicks++;
      else if (c.blocked && c.blocked !== "a person ahead") c.stuckTicks++;
      else c.stuckTicks = 0;
      if (c.stuckTicks > 40 && c.stuckTicks <= 70) throttle = -0.6;
      else if (c.stuckTicks > 70 && c.stuckTicks <= 170) throttle = 0;
      else if (c.stuckTicks > 170) c.stuckTicks = 0;
    } else {
      const dir = m.speed < -0.01 ? -1 : 1;
      m.heading = wrapAngle(m.heading + c.steer * 1.3 * DT * dir);
    }
    const top = m.spec.speed / CELL_METERS;
    let target = throttle >= 0 ? throttle * top : throttle * top * 0.4;
    // Look where it is going: other ground machines and people.
    const fwd = target >= 0 ? m.heading : wrapAngle(m.heading + Math.PI);
    c.blocked = null;
    if (Math.abs(target) > 0.001) {
      for (const o of this.machines) {
        if (o === m || o.spec.flies) continue;
        const dx = o.pos.x - m.pos.x;
        const dy = o.pos.y - m.pos.y;
        const d = Math.hypot(dx, dy);
        const ang = Math.abs(wrapAngle(Math.atan2(dy, dx) - fwd));
        if ((d < 1.7 && ang < 0.8) || (d < 1.0 && ang < Math.PI / 2)) c.blocked = `${o.id} ahead`;
      }
      for (const p of this.people) {
        const dx = p.pos.x - m.pos.x;
        const dy = p.pos.y - m.pos.y;
        const d = Math.hypot(dx, dy);
        const ang = Math.abs(wrapAngle(Math.atan2(dy, dx) - fwd));
        if ((d < 2 && ang < 0.9) || d < 0.9) c.blocked = "a person ahead";
      }
      const ax = m.pos.x + Math.cos(fwd) * 0.6;
      const ay = m.pos.y + Math.sin(fwd) * 0.6;
      if (!this.truth.passable(Math.floor(ax), Math.floor(ay))) c.blocked = "rock or a wall ahead";
      else if (this.blastCells.has(cellKey(Math.floor(ax), Math.floor(ay))) && !this.blastCells.has(cellKey(Math.floor(m.pos.x), Math.floor(m.pos.y))))
        c.blocked = "the blast barrier";
      if (c.blocked) target = 0;
    }
    const accel = (target === 0 ? 1.2 : 0.4) * DT;
    m.speed = m.speed < target ? Math.min(target, m.speed + accel) : Math.max(target, m.speed - accel);
    // Whatever the input, the body can't go onto rock, water or off the site.
    const nx = m.pos.x + Math.cos(m.heading) * m.speed * DT;
    const ny = m.pos.y + Math.sin(m.heading) * m.speed * DT;
    const lead = Math.sign(m.speed) * 0.45;
    const ok = (x: number, y: number) => this.truth.passable(Math.floor(x), Math.floor(y));
    if (ok(nx, ny) && ok(nx + Math.cos(m.heading) * lead, ny + Math.sin(m.heading) * lead)) {
      m.pos.x = nx;
      m.pos.y = ny;
    } else {
      m.speed = 0;
      c.blocked ??= "rock or a wall ahead";
    }
    m.stats.distance += Math.abs(m.speed) * DT * CELL_METERS;
    if (c.by === "operator") m.thought = c.blocked ? `Remote operator driving. Assist holding: ${c.blocked}.` : "Remote operator driving. The fleet treats me as a vehicle it can't predict.";
    else
      m.thought =
        c.stuckTicks > 40
          ? "Backing up to let the other machine through. (Driven by a person; the fleet only sees my GPS.)"
          : c.blocked
            ? `Waiting: ${c.blocked}. (Driven by a person; the fleet only sees my GPS.)`
            : "Wetting the haul road. Driven by a person; the fleet only sees my GPS.";
    // Reservations: where it is, and the cell it's heading into.
    m.cell = { x: Math.floor(m.pos.x), y: Math.floor(m.pos.y) };
    this.traffic.releaseAllExcept(m.id, null);
    this.traffic.tryReserve(m.id, m.cell);
    // Its body isn't centred in a cell: hold every cell it overlaps, or a truck may stop at the next centre beside it.
    const half = 0.45;
    for (const x of new Set([Math.floor(m.pos.x - half), Math.floor(m.pos.x + half)]))
      for (const y of new Set([Math.floor(m.pos.y - half), Math.floor(m.pos.y + half)])) this.traffic.tryReserve(m.id, { x, y });
    if (Math.abs(m.speed) > 0.05) {
      const dir = m.speed < 0 ? Math.PI : 0;
      this.traffic.tryReserve(m.id, { x: Math.floor(m.pos.x + Math.cos(m.heading + dir) * 0.9), y: Math.floor(m.pos.y + Math.sin(m.heading + dir) * 0.9) });
    }
    this.traffic.updateCorridorOccupancy(m.id);
  }

  // ------------------------------------------------------------------- upkeep

  /** Fuel the machine needs in hand before it takes another job: a reserve plus one typical job. */
  private needsFuel(m: Machine): boolean {
    if (m.spec.flies || m.kind === "water") return false;
    // Charging takes longer than filling a tank, so an electric truck keeps a bigger reserve,
    // except during a grid peak, when it works down to the minimum rather than charge at peak price.
    // A peak less than a minute away counts too: it would arrive at the charger in it.
    if (m.electric) return m.fuel < (this.gridPeak() || this.ticksToPeak() < 60 * TICK_HZ ? EV.peakReserve : EV.reserve);
    return m.fuel < (m.kind === "truck" ? 0.25 : 0.2);
  }

  // -------------------------------------------------------------- electric

  /** The site's grid peak: power costs more and the connection is capped. Repeats every 10 min. */
  gridPeak(tick = this.tick): boolean {
    return tick % EV.period >= EV.peakStart && tick % EV.period < EV.peakStart + EV.peakTicks;
  }

  /** Ticks until the next peak starts (0 during one). */
  ticksToPeak(tick = this.tick): number {
    if (this.gridPeak(tick)) return 0;
    const t = tick % EV.period;
    return t < EV.peakStart ? EV.peakStart - t : EV.period - t + EV.peakStart;
  }

  /** Ticks until the current peak ends (0 outside one). */
  ticksLeftInPeak(tick = this.tick): number {
    return this.gridPeak(tick) ? EV.peakStart + EV.peakTicks - (tick % EV.period) : 0;
  }

  private setElectric(on: boolean): void {
    const trucks = this.machines.filter((m) => m.kind === "truck");
    if (trucks.every((m) => m.electric === on)) return;
    for (const m of trucks) m.electric = on;
    this.log(
      "info",
      on
        ? `Trucks switched to battery-electric: ${EV.packKwh} kWh packs charged at the ${this.site.fuelBay.length} chargers by the fuel bay, regenerative braking on the way down into the pit. Grid peak for ${EV.peakTicks / 600} min in every ${EV.period / 600}: power costs ${EV.peakPriceFactor}× and the chargers share less of the connection.`
        : "Trucks back on diesel.",
    );
  }

  /** Worth going to charge before the peak: it can get there with at least 30 s of cheap power left. */
  private canChargeBeforePeak(m: Machine): boolean {
    const spot = this.chooseFuelSpot(m);
    const etaTicks = ((this.cost(m.cell, spot) * CELL_METERS) / m.spec.speed) * TICK_HZ * 1.5;
    return etaTicks + 30 * TICK_HZ <= this.ticksToPeak();
  }

  /** +1 climbing a ramp, -1 going down one, 0 on the flat. */
  private rampDirection(m: Machine): number {
    if (Math.abs(m.speed) < 0.01) return 0;
    for (const r of this.site.look.ramps) {
      if (m.pos.x < r.x0 || m.pos.x > r.x1 || m.pos.y < r.y0 || m.pos.y > r.y1) continue;
      const along = (r.axis === "y" ? Math.sin(m.heading) : Math.cos(m.heading)) * m.speed;
      return along > 0.01 ? 1 : along < -0.01 ? -1 : 0;
    }
    return 0;
  }

  /** Takes no new work: low fuel, or oil running hot. */
  needsUpkeep(m: Machine): boolean {
    if (m.spec.flies || m.kind === "water") return false;
    // A bay it can't reach is no reason to stand idle: it keeps working (an excavator may be the
    // one that has to clear the way to it).
    return m.job?.type === "refuel" || m.job?.type === "service" || (this.needsFuel(m) && this.canReachBay(m, "fuel")) || (m.hydTemp >= HYD_WATCH && this.canReachBay(m, "service"));
  }

  /** Whether the fleet's map has a route from `m` to its fuel bay (or charger) or the workshop. */
  private canReachBay(m: Machine, bay: "fuel" | "service"): boolean {
    const to = bay === "fuel" ? this.chooseFuelSpot(m) : this.site.serviceBay;
    return Number.isFinite(this.cost(m.cell, to));
  }

  /** Burn fuel and move the oil temperature toward what the machine is doing. */
  private wear(m: Machine): void {
    if (m.spec.flies || m.kind === "water" || m.broken) return;
    const top = m.spec.speed / CELL_METERS;
    const moving = Math.abs(m.speed) > 0.01;
    const working = m.state === "loading" || m.state === "digging" || m.state === "dumping" || (m.job?.type === "serve" && m.job.phase === "working" && m.state !== "waiting_load");
    const parked = m.state === "parked" || m.state === "servicing" || m.state === "refueling";
    const rate = m.electric ? EV.drain : { truck: 1e-4, loader: 1.2e-4, excavator: 1.1e-4, drone: 0, water: 0 }[m.kind];
    let burn = parked ? 0 : moving ? rate * (0.4 + 0.6 * Math.min(1, Math.abs(m.speed) / top)) * (m.load ? 1.4 : 1) : working ? rate * 0.8 : rate * 0.15;
    if (m.electric && moving) {
      // Climbing out of the pit loaded takes the most; rolling down, the motors brake and recharge.
      const dir = this.rampDirection(m);
      if (dir > 0) burn *= 2.2;
      else if (dir < 0) burn = -burn * EV.regen;
    }
    m.fuel = Math.max(0.02, Math.min(1, m.fuel - burn));
    let target = parked ? 40 : working ? 72 : moving ? 62 + (m.load ? 8 : 0) : 50;
    if (m.fault) target += 55;
    // On its way to the workshop it is driven gently, empty: the oil stops climbing.
    if (m.job?.type === "service") target = Math.min(target, 80);
    m.hydTemp += (target - m.hydTemp) * 0.002;
    if (m.hydTemp >= HYD_FAIL) {
      this.log("warning", `${m.name}: hydraulic failure at ${m.hydTemp.toFixed(0)} °C. It should have gone to the workshop sooner.`, m.id);
      this.breakMachine(m.id);
    }
  }

  /** Seconds until the oil reaches the failure temperature at the current trend (null: it won't). */
  private secondsToFailure(m: Machine): number | null {
    const target = 72 + (m.fault ? 55 : 0);
    if (target <= HYD_FAIL) return null;
    return Math.log((target - m.hydTemp) / (target - HYD_FAIL)) / 0.002 / TICK_HZ;
  }

  /** Send machines that need it to the fuel bay or the workshop, before they take more work. */
  private upkeep(): void {
    for (const m of this.machines) {
      if (m.spec.flies || m.kind === "water" || this.offline(m) || m.pendingDecision) continue;
      if (m.job?.type === "refuel" || m.job?.type === "service") continue;
      const free = !m.job || m.job.type === "park";
      // A failed sensor: finish the haul trip under way (it's cautious anyway), then the workshop.
      if (m.sensorFault && (free || m.job?.type === "serve" || m.job?.type === "clear") && this.canReachBay(m, "service")) {
        const reason = `${m.sensorFault} replacement`;
        if (m.job) this.abortJob(m, `${m.sensorFault} failed`);
        m.job = { type: "service", phase: "to_bay", timer: 0, reason };
        m.thought = `My ${m.sensorFault} is out: driving to the workshop slowly${this.machines.some((d) => d.spec.flies && !this.offline(d)) ? ", the drone watching the road ahead" : ""}.`;
        this.log("auction", `${m.id} goes to the workshop for a ${reason}; it takes no new work until it's fixed.`, m.id);
        continue;
      }
      // A loader running warm hands its pile over if another loader is free to take it.
      const relief =
        m.job?.type === "serve" &&
        this.machines.some((o) => o !== m && o.kind === "loader" && this.isAvailable(o) && Number.isFinite(this.cost(o.cell, (m.job as { spot: Cell }).spot)));
      if ((m.hydTemp >= HYD_PULL || (m.hydTemp >= HYD_WATCH && (free || relief))) && this.canReachBay(m, "service")) {
        const eta = this.secondsToFailure(m);
        const reason = `hydraulic oil at ${m.hydTemp.toFixed(0)} °C and rising`;
        if (m.job) this.abortJob(m, reason);
        m.job = { type: "service", phase: "to_bay", timer: 0, reason };
        m.thought = `My ${reason} (normal is about 70). Going to the workshop before it fails${eta !== null ? ` (in about ${Math.round(eta)} s at this rate)` : ""}.`;
        this.log("warning", `${m.id}: ${reason}${eta !== null ? `, failure predicted in ~${Math.round(eta)} s` : ""}. Taken off work and sent to the workshop.`, m.id);
        continue;
      }
      // Ahead of a grid peak, an electric truck with no job tops up while power is cheap.
      if (m.electric && free && !this.gridPeak() && this.ticksToPeak() <= EV.prePeakTicks && m.fuel < EV.prePeakBelow && this.canChargeBeforePeak(m)) {
        const spot = this.chooseFuelSpot(m);
        m.job = { type: "refuel", phase: "to_bay", spot, from: m.fuel, why: "ahead of the grid peak" };
        m.thought = `Battery at ${Math.round(m.fuel * 100)}% and the grid peak starts in ${Math.ceil(this.ticksToPeak() / TICK_HZ)} s: charging now while power is cheap.`;
        this.log("auction", `${m.id} charges ahead of the grid peak (${Math.round(m.fuel * 100)}%).`, m.id);
        continue;
      }
      const lowWorking = (m.job?.type === "serve" || m.job?.type === "clear") && m.fuel < 0.1;
      if (((free && this.needsFuel(m)) || lowWorking) && this.canReachBay(m, "fuel")) {
        if (m.job) this.abortJob(m, "low on fuel");
        const spot = this.chooseFuelSpot(m);
        m.job = { type: "refuel", phase: "to_bay", spot, from: m.fuel };
        m.thought = m.electric
          ? `Battery at ${Math.round(m.fuel * 100)}%: not enough for another full trip and a reserve. Charging first.`
          : `Fuel at ${Math.round(m.fuel * 100)}%: not enough for another full job and a reserve. Refuelling first.`;
        this.log("auction", `${m.id} goes to ${m.electric ? "charge" : "refuel"} (${Math.round(m.fuel * 100)}%); it takes no new work until it's done.`, m.id);
      }
    }
  }

  private chooseFuelSpot(m: Machine): Cell {
    const spots = this.site.fuelBay;
    const taken = (c: Cell) =>
      this.machines.some((o) => o !== m && ((o.job?.type === "refuel" && o.job.spot.x === c.x && o.job.spot.y === c.y) || (o.cell.x === c.x && o.cell.y === c.y)));
    return spots.find((c) => !taken(c)) ?? spots[this.machines.indexOf(m) % spots.length]!;
  }

  private runRefuel(m: Machine, job: Extract<Job, { type: "refuel" }>): boolean {
    if (job.phase === "to_bay" && this.tick % 10 === 0 && !this.canReachBay(m, "fuel")) return this.bayCutOff(m, "fuel");
    if (job.phase === "to_bay") {
      // Set off to charge ahead of a peak but didn't make it: not worth peak power, back to work.
      if (m.electric && job.why && this.gridPeak() && m.fuel >= EV.peakReserve) {
        this.log("auction", `${m.id}: the grid peak started before it reached the charger. Back to work at ${Math.round(m.fuel * 100)}%; it charges after the peak.`, m.id);
        m.job = null;
        m.thought = `Too late to charge before the peak: working on ${Math.round(m.fuel * 100)}% until it's over.`;
        return true;
      }
      const r = this.drive(m, job.spot);
      if (r === "arrived") {
        job.phase = "fueling";
        m.thought = "Filling up at the fuel bay.";
      }
      return true;
    }
    m.state = "refueling";
    this.brake(m);
    if (m.electric) return this.charge(m, job);
    m.fuel = Math.min(1, m.fuel + 0.005);
    if (m.fuel >= 1) {
      this.log("info", `${m.id} refuelled: ${Math.round(job.from * 100)}% → 100%. Back in the auction.`, m.id);
      m.job = null;
      m.thought = "Tank full; ready for work.";
    }
    return true;
  }

  /** The way to the bay is blocked (debris, a blast zone): drop the trip and go back to work until it opens. */
  private bayCutOff(m: Machine, bay: "fuel" | "service"): boolean {
    const what = bay === "service" ? "the workshop" : m.electric ? "the chargers" : "the fuel bay";
    this.log("warning", `${m.id}: no route to ${what} on the fleet's map. Back to work until it's cleared.`, m.id);
    m.job = null;
    m.thought = `No route to ${what}: working on until the way is clear.`;
    return true;
  }

  /** One tick at a charger. Chargers share the site's grid connection, which is capped during a peak. */
  private charge(m: Machine, job: Extract<Job, { type: "refuel" }>): boolean {
    const peak = this.gridPeak();
    if (peak && m.fuel >= EV.stopAtPeakAbove) {
      this.log("auction", `${m.id} stops charging for the grid peak at ${Math.round(m.fuel * 100)}% (from ${Math.round(job.from * 100)}%). Back in the auction.`, m.id);
      m.job = null;
      m.thought = `Grid peak: stopped charging at ${Math.round(m.fuel * 100)}%, enough to keep working until it's over.`;
      return true;
    }
    const charging = this.machines.filter((o) => o.electric && o.job?.type === "refuel" && o.job.phase === "fueling").length;
    const share = Math.min(1, (peak ? EV.peakConnection : EV.connection) / Math.max(1, charging));
    const add = Math.min(1 - m.fuel, EV.chargeRate * share);
    m.fuel += add;
    this.metrics.chargedKwh += add * EV.packKwh;
    if (peak) this.metrics.chargedPeakKwh += add * EV.packKwh;
    m.thought = `Charging at ${Math.round(EV.chargerKw * share)} kW${share < 1 ? ` (${charging} trucks share the connection${peak ? ", capped for the grid peak" : ""})` : ""}: ${Math.round(m.fuel * 100)}%.`;
    if (m.fuel >= EV.full) {
      this.log("info", `${m.id} charged: ${Math.round(job.from * 100)}% → ${Math.round(m.fuel * 100)}%${job.why ? ` (${job.why})` : ""}. Back in the auction.`, m.id);
      m.job = null;
      m.thought = "Battery charged; ready for work.";
    }
    return true;
  }

  private runService(m: Machine, job: Extract<Job, { type: "service" }>): boolean {
    if (job.phase === "to_bay" && this.tick % 10 === 0 && !this.canReachBay(m, "service")) return this.bayCutOff(m, "service");
    if (job.phase === "to_bay") {
      const r = this.drive(m, this.site.serviceBay);
      if (r === "arrived") {
        job.phase = "servicing";
        job.timer = 30 * TICK_HZ;
        m.thought = `In the workshop: ${job.reason}.`;
      }
      return true;
    }
    m.state = "servicing";
    this.brake(m);
    if (--job.timer > 0) return true;
    const found = [m.sensorFault && `a failed ${m.sensorFault}, replaced and calibrated`, m.fault && "a failing hydraulic pump seal, replaced"].filter(Boolean).join(" and ") || "nothing wrong; the oil was hot from hard work";
    m.fault = false;
    m.sensorFault = null;
    m.hydTemp = 50;
    m.job = null;
    m.thought = `Serviced: ${found}. Back in service.`;
    this.log("info", `${m.id} serviced: ${found}. Back in the auction.`, m.id);
    return true;
  }

  // ------------------------------------------------------------------ blasting

  private scheduleBlast(cell: Cell, radius: number, seconds: number): void {
    if (this.blast) {
      this.log("warning", "A blast is already scheduled; call it off first.");
      return;
    }
    if (!this.truth.passable(cell.x, cell.y) && this.truth.get(cell.x, cell.y) !== Terrain.Rock) {
      this.log("warning", `Can't blast at (${cell.x},${cell.y}).`);
      return;
    }
    const r = Math.max(1, Math.min(6, Math.round(radius)));
    this.blast = {
      center: { ...cell },
      radius: r,
      phase: "clearing",
      declaredTick: this.tick,
      fireTick: this.tick + Math.max(5, Math.round(seconds * TICK_HZ)),
      firedTick: null,
      allClearTick: null,
      heldBy: null,
    };
    for (let y = cell.y - r; y <= cell.y + r; y++)
      for (let x = cell.x - r; x <= cell.x + r; x++) if ((x - cell.x) ** 2 + (y - cell.y) ** 2 <= r * r + 0.5) this.blastCells.add(cellKey(x, y));
    this.zoneChanged();
    const inside = this.machines.filter((m) => this.inBlastZone(m)).map((m) => m.id);
    this.log(
      "warning",
      `Blast declared at (${cell.x},${cell.y}), radius ${r * CELL_METERS} m, firing in ${Math.round(seconds)} s at the earliest. Exclusion zone set${inside.length ? `; clearing ${inside.join(", ")}` : ""}.`,
    );
    // The shot-firer's guards walk anyone inside out of the zone.
    for (const p of this.people) {
      if (!this.blastCells.has(cellKey(Math.floor(p.pos.x), Math.floor(p.pos.y)))) continue;
      const out = this.nearestOutside({ x: Math.floor(p.pos.x), y: Math.floor(p.pos.y) }, (x, y) => this.truth.passable(x, y));
      if (out) {
        p.target = cellCenter(out);
        p.pause = 0;
      }
    }
  }

  /** The zone appeared or lifted: every cached route and plan is stale. */
  private zoneChanged(): void {
    this.blastSerial++;
    this.pathCostCache.clear();
    this.routeStallCache.clear();
    for (const m of this.machines) if (!m.spec.flies && !m.manual) m.mapVersion = -1;
  }

  private endBlast(text: string): void {
    this.blast = null;
    this.blastCells.clear();
    this.zoneChanged();
    for (const m of this.machines) if (m.hold?.why.startsWith("Blast")) m.hold = null;
    this.log("info", text);
  }

  /** A machine's body is in the zone (by GPS: this is the shot-firer's check, not the planner's). */
  private inBlastZone(m: Machine): boolean {
    if (m.spec.flies) return false;
    const b = this.blast;
    if (!b) return false;
    if (this.blastCells.has(cellKey(m.cell.x, m.cell.y))) return true;
    // Any part of its body over a zone cell.
    const half = 0.4;
    for (const x of [Math.floor(m.pos.x - half), Math.floor(m.pos.x + half)])
      for (const y of [Math.floor(m.pos.y - half), Math.floor(m.pos.y + half)]) if (this.blastCells.has(cellKey(x, y))) return true;
    return false;
  }

  private updateBlast(): void {
    const b = this.blast;
    if (!b) return;
    if (b.phase === "fired") {
      if (this.tick >= b.allClearTick!) this.endBlast(`All clear at (${b.center.x},${b.center.y}): the dust has settled and the zone is open. The fleet resumes.`);
      return;
    }
    if (this.tick < b.fireTick) return;
    const machine = this.machines.find((m) => this.inBlastZone(m));
    const person = this.people.find((p) => Math.hypot(p.pos.x - (b.center.x + 0.5), p.pos.y - (b.center.y + 0.5)) < b.radius + 1);
    const held = machine ? `${machine.id} is still inside` : person ? "a person is inside the zone" : null;
    if (held) {
      if (b.heldBy !== held) {
        b.heldBy = held;
        this.log("warning", `Blast held: ${held}.`);
      }
      // Nobody waits forever: after three minutes past the countdown, the shot is postponed.
      if (this.tick - b.fireTick > 180 * TICK_HZ) this.endBlast(`Blast at (${b.center.x},${b.center.y}) postponed: the zone could not be cleared (${held}).`);
      return;
    }
    b.phase = "fired";
    b.heldBy = null;
    b.firedTick = this.tick;
    b.allClearTick = this.tick + 15 * TICK_HZ;
    this.log("warning", `💥 Blast fired at (${b.center.x},${b.center.y}). Waiting 15 s for the dust and fumes before the all-clear.`);
    // Fresh broken rock for a pile in range.
    for (const p of this.piles) {
      if (Math.hypot(p.def.truckSpot.x - b.center.x, p.def.truckSpot.y - b.center.y) > b.radius + 3) continue;
      p.tonnes += 120;
      this.log("info", `The blast broke 120 t of fresh ${p.def.material} for ${p.def.name}.`);
    }
    // Fly-rock: one boulder lands on a road inside the zone. The fleet finds it after the all-clear.
    const spots = new Set<number>();
    for (const p of this.piles) for (const c of [p.def.loaderSpot, p.def.truckSpot, ...p.def.altTruckSpots]) spots.add(cellKey(c.x, c.y));
    for (const d of this.dumps) spots.add(cellKey(d.def.dumpSpot.x, d.def.dumpSpot.y));
    const roads = [...this.blastCells]
      .sort((a, c) => a - c)
      .filter((k) => {
        const { x, y } = keyToCell(k);
        return this.truth.get(x, y) === Terrain.Road && !spots.has(k) && !this.traffic.ownerOf(x, y) && !this.traffic.corridorOf({ x, y });
      });
    if (roads.length) {
      const { x, y } = keyToCell(roads[this.rng.int(0, roads.length)]!);
      this.placedDebris.set(cellKey(x, y), this.truth.get(x, y));
      this.truth.set(x, y, Terrain.Rock);
      this.log("info", `Fly-rock landed on the road at (${x},${y}).`);
    }
  }

  /** Nearest cell outside the zone that `ok` accepts, breadth-first from `from` (through the zone). */
  private nearestOutside(from: Cell, ok: (x: number, y: number) => boolean): Cell | null {
    const seen = new Set<number>([cellKey(from.x, from.y)]);
    let frontier: Cell[] = [from];
    for (let depth = 0; depth < 30 && frontier.length; depth++) {
      const next: Cell[] = [];
      for (const c of frontier)
        for (const [dx, dy] of NEIGHBORS8) {
          const x = c.x + dx;
          const y = c.y + dy;
          const k = cellKey(x, y);
          if (seen.has(k)) continue;
          if (dx !== 0 && dy !== 0 && (!this.truth.passable(c.x + dx, c.y) || !this.truth.passable(c.x, c.y + dy))) continue;
          seen.add(k);
          if (!this.truth.passable(x, y) || !this.world.believedPassable(x, y)) continue;
          if (!this.blastCells.has(k) && ok(x, y)) return { x, y };
          next.push({ x, y });
        }
      frontier = next;
    }
    return null;
  }

  /** Where the machine's current job needs it to be. */
  private jobDestination(m: Machine): Cell | null {
    const j = m.job;
    if (!j) return null;
    switch (j.type) {
      case "haul":
        return j.phase === "to_pile" || j.phase === "loading" ? j.spot : this.dump(j.dumpId)!.def.dumpSpot;
      case "dispose":
        return this.dump(j.dumpId)!.def.dumpSpot;
      case "serve":
        return j.spot;
      case "clear":
        return j.carry && !j.carry.back ? j.carry.stand : this.clearTarget(j.targetId)!.def.workSpot;
      case "muck":
        return j.phase === "to_exc" || j.phase === "loading" ? j.spot : this.dump(j.dumpId)!.def.dumpSpot;
      case "park":
        return j.spot;
      case "refuel":
        return j.spot;
      case "service":
        return this.site.serviceBay;
      default:
        return null;
    }
  }

  /**
   * Blast rules for one machine, before its job runs. Inside the zone: drop work that
   * keeps it there and drive out. Outside, with work inside: wait (off the ramp) for the all-clear.
   * Returns true when it handled the machine this tick.
   */
  private blastHold(m: Machine): boolean {
    if (m.spec.flies) return false;
    const b = this.blast!;
    const here = cellKey(m.cell.x, m.cell.y);
    if (this.blastCells.has(here)) {
      const dest = this.jobDestination(m);
      if (m.job && (!dest || this.blastCells.has(cellKey(dest.x, dest.y)))) {
        this.abortJob(m, "leaving the blast zone");
        this.log("traffic", `${m.id} drops its work and leaves the blast zone at (${b.center.x},${b.center.y}).`, m.id);
      }
      if (m.job) return false; // its work is outside: driving there takes it out
      if (!m.hold || this.blastCells.has(cellKey(m.hold.cell.x, m.hold.cell.y))) {
        const out = this.nearestOutside(m.cell, (x, y) => this.traffic.isFreeFor(m.id, x, y) && !this.traffic.corridorOf({ x, y }) && !this.corridorMouths.has(cellKey(x, y)));
        if (!out) {
          m.thought = "Blast declared, but I see no way out of the zone. Waiting for help.";
          m.state = "queued";
          this.brake(m);
          return true;
        }
        m.hold = { cell: out, until: this.tick + 600, why: "Blast declared: leaving the exclusion zone." };
        m.path = [];
        m.thought = m.hold.why;
      }
      this.drive(m, m.hold.cell);
      return true;
    }
    const dest = this.jobDestination(m);
    if (!dest || !this.blastCells.has(cellKey(dest.x, dest.y))) {
      if (!m.job && m.thought.startsWith("Blast declared: leaving")) m.thought = "Out of the blast zone; waiting for the all-clear.";
      return false;
    }
    // Work is behind the barrier. Finish the step to a cell centre, then wait; never on the ramp.
    if (!this.atCellCenter(m)) {
      this.moveToward(m, cellCenter(m.cell));
      m.state = "driving";
      return true;
    }
    if (!m.hold && this.blocksCorridor(m) && this.vacate(m, new Set(), "Blast: waiting for the all-clear off the ramp.", 600)) {
      this.drive(m, m.hold!.cell);
      return true;
    }
    if (m.hold?.why.startsWith("Blast")) {
      this.drive(m, m.hold.cell);
      return true;
    }
    this.traffic.releaseAllExcept(m.id, m.cell);
    m.path = [];
    m.state = "queued";
    this.brake(m);
    const left = b.phase === "fired" ? Math.ceil((b.allClearTick! - this.tick) / TICK_HZ) : null;
    m.thought = left !== null ? `Blast fired; all-clear in ${left} s. My work is inside the zone.` : `Waiting for the blast at (${b.center.x},${b.center.y}): my work is inside the exclusion zone.`;
    return true;
  }

  /** Task note while a blast holds it up: its pile, dump or route is behind the barrier. */
  private blastNote(t: TaskRuntime): string | null {
    const b = this.blast;
    if (!b || t.status === "done") return null;
    const where = `blast at (${b.center.x},${b.center.y})`;
    const when = b.phase === "fired" ? `all-clear in ${Math.max(0, Math.ceil((b.allClearTick! - this.tick) / TICK_HZ))} s` : b.heldBy ? `held: ${b.heldBy}` : "zone being cleared";
    const inZone = (c: Cell) => this.blastCells.has(cellKey(c.x, c.y));
    if (t.spec.kind === "haul") {
      const pile = this.pile(t.spec.from);
      const dump = this.dump(t.spec.to);
      if (!pile || !dump) return null;
      if (inZone(pile.def.truckSpot) || inZone(dump.def.dumpSpot) || !Number.isFinite(this.cost(pile.def.truckSpot, dump.def.dumpSpot)))
        return `waiting: ${where}, ${when}`;
    }
    if (t.spec.kind === "clear") {
      const target = this.clearTarget(t.spec.target);
      if (target && inZone(target.def.workSpot)) return `waiting: ${where}, ${when}`;
    }
    return null;
  }

  /** A manual vehicle whose body is close to the centre of `c` (another machine than `m`). */
  private mannedNear(m: Machine, c: Cell): Machine | undefined {
    for (const o of this.machines) {
      if (!o.manual || o === m) continue;
      if (Math.hypot(o.pos.x - (c.x + 0.5), o.pos.y - (c.y + 0.5)) < 1.15) return o;
    }
    return undefined;
  }

  /** Out of the controller's reach: broken, or no radio link. Others plan around it; it takes no work. */
  offline(m: Machine): boolean {
    return m.broken || m.commsLost !== null || m.manual !== null;
  }

  /**
   * Radio loss. The machine can't get reservations or jobs from the site controller, so it does what
   * real autonomous haulers do: finish the one cell it already holds, stop, and wait for the link.
   * Its job goes back to the auction. `seconds` 0 restores the link.
   */
  private setComms(id: string, seconds: number): void {
    const m = this.machine(id);
    if (!m || m.broken || m.manual) return;
    if (seconds <= 0) {
      if (m.commsLost) m.commsLost.until = this.tick;
      return;
    }
    const until = this.tick + Math.round(seconds * TICK_HZ);
    if (m.commsLost) {
      m.commsLost.until = Math.max(m.commsLost.until, until);
      return;
    }
    if (m.pendingDecision) {
      const d = this.decisions.get(m.pendingDecision);
      if (d) d.status = "resolved";
      m.pendingDecision = null;
    }
    this.abortJob(m, "radio link lost");
    m.hold = null;
    m.yieldTarget = null;
    const stop = m.spec.flies || this.atCellCenter(m) ? m.cell : this.nearestHeldCell(m);
    m.commsLost = { until, stop: { ...stop } };
    m.thought = "Radio link lost: stopping in the cell I hold until the link is back.";
    this.log("warning", `${m.name} lost its radio link. It stops in place; its work goes back to the auction.`, m.id);
    for (const o of this.machines) o.mapVersion = -1;
  }

  /** Each tick while the link is down. Returns false once the link is back (normal control resumes). */
  private holdForLink(m: Machine): boolean {
    const c = m.commsLost!;
    if (this.tick >= c.until) {
      m.commsLost = null;
      m.state = "idle";
      m.idleTicks = 0;
      m.thought = "Radio link restored. Back under the site controller.";
      this.log("info", `${m.name}'s radio link is back. It rejoins the auction.`, m.id);
      for (const o of this.machines) o.mapVersion = -1;
      return false;
    }
    m.state = "nolink";
    const secs = Math.ceil((c.until - this.tick) / TICK_HZ);
    m.thought = `Radio link lost (${secs} s): holding position, own sensors still on.`;
    if (m.spec.flies) {
      m.speed = 0; // hovers in place
      return true;
    }
    // Roll into the cell it holds, unless its own proximity ring says someone is right there.
    if (m.proximity < SAFETY.closeStop) {
      this.brake(m);
      return true;
    }
    if (this.moveToward(m, cellCenter(c.stop))) {
      if (m.cell.x !== c.stop.x || m.cell.y !== c.stop.y) {
        this.traffic.release(m.id, m.cell);
        m.cell = { ...c.stop };
        this.traffic.updateCorridorOccupancy(m.id);
      }
      m.speed = 0;
    }
    return true;
  }

  private nearestHeldCell(m: Machine): Cell {
    let best = m.cell;
    let bestD = Infinity;
    for (const k of this.traffic.heldBy(m.id)) {
      const c = { x: k % 4096, y: Math.floor(k / 4096) };
      const d = Math.hypot(c.x + 0.5 - m.pos.x, c.y + 0.5 - m.pos.y);
      if (d < bestD) {
        best = c;
        bestD = d;
      }
    }
    return best;
  }

  // -------------------------------------------------------------------- dust

  private setDust(level: number): void {
    const d = Math.max(0, Math.min(1, Math.round(level * 100) / 100));
    if (d === this.dust) return;
    this.dust = d;
    const truck = this.machines.find((m) => m.kind === "truck");
    if (d === 0) this.log("info", "The dust settled. Sensors are back to full range and the fleet to full speed.");
    else if (truck) {
      const reach = truck.spec.sensorRange * this.sensorFactor(truck) * CELL_METERS;
      this.log(
        "warning",
        `Dust ${Math.round(d * 100)}%: truck sensors now reach ${reach.toFixed(0)} m of ${truck.spec.sensorRange * CELL_METERS} m. ` +
          `The fleet slows to ${Math.round(this.sightSpeedFactor(truck) * 100)}% so it can always stop within what it can see.`,
      );
    }
  }

  /** How far a machine's sensors reach in the dust, as a fraction of their clear-air range. The drone flies above most of it. */
  sensorFactor(m: Machine): number {
    return this.weatherFactor(m) * (m.sensorFault === "lidar" ? 0.5 : m.sensorFault === "camera" ? 0.8 : 1);
  }

  /** What the weather leaves of a healthy machine's sensor reach. */
  weatherFactor(m: Machine): number {
    const dust = (m.spec.flies ? 0.3 : 0.6) * this.dust;
    // Rain scatters lidar and blurs cameras; at night the cameras lose most of their reach (lidar doesn't).
    const rain = (m.spec.flies ? 0.3 : 0.15) * this.rain;
    const dark = this.night ? (m.spec.flies ? 0.15 : 0.2) : 0;
    return Math.max(0.2, 1 - dust - rain - dark);
  }

  /** Wet roads: braking takes longer, so the stop zone grows with the rain. */
  stopDistance(): number {
    return SAFETY.stopDistance * (1 + 0.3 * this.rain);
  }

  /** Noise in what the sensors report: ghosts and unclassified objects. */
  private sensorNoise(): number {
    return Math.max(this.dust, this.rain * 0.6, this.night ? 0.3 : 0);
  }

  private setWeather(rain: number | undefined, night: boolean | undefined): void {
    const r = rain === undefined ? this.rain : Math.max(0, Math.min(1, Math.round(rain * 100) / 100));
    const n = night === undefined ? this.night : night;
    if (r === this.rain && n === this.night) return;
    const was = { rain: this.rain, night: this.night };
    this.rain = r;
    this.night = n;
    const truck = this.machines.find((m) => m.kind === "truck");
    const reach = truck ? ` Truck sensors reach ${(truck.spec.sensorRange * this.sensorFactor(truck) * CELL_METERS).toFixed(0)} m of ${truck.spec.sensorRange * CELL_METERS} m` : "";
    const speed = truck ? `; the fleet runs at ${Math.round(this.sightSpeedFactor(truck) * this.tractionFactor() * 100)}% speed` : "";
    if (n !== was.night) this.log(n ? "warning" : "info", n ? `Night: headlights on, cameras lose reach.${reach}${speed}.` : `Daylight.${reach}${speed}.`);
    if (r !== was.rain)
      this.log(
        r > was.rain ? "warning" : "info",
        r === 0 ? `The rain stopped.${reach}${speed}.` : `Rain ${Math.round(r * 100)}%: wet roads, stop zone ${(this.stopDistance() * CELL_METERS).toFixed(0)} m.${reach}${speed}.`,
      );
  }

  private setSensorFault(id: string, sensor: SensorKind | null): void {
    const m = this.machine(id);
    if (!m || m.spec.flies || m.kind === "water" || m.broken || m.sensorFault === sensor) return;
    const was = m.sensorFault;
    m.sensorFault = sensor;
    if (!sensor) {
      this.log("info", `${m.id}: ${was} working again.`, m.id);
      return;
    }
    const reach = Math.round(m.spec.sensorRange * this.sensorFactor(m) * CELL_METERS);
    const what =
      sensor === "lidar"
        ? `lidar failed. Cameras only: it sees ${reach} m instead of ${m.spec.sensorRange * CELL_METERS} m`
        : `camera failed. Lidar only: it sees shapes but can't tell a person from a post, so it treats every unknown as a person and keeps under 60% speed`;
    m.thought = `My ${sensor} failed. Driving on what's left, slowly, and going to the workshop as soon as this trip is done.`;
    this.log("warning", `${m.id}: ${what}. Cautious mode until the workshop replaces it.`, m.id);
    this.record(m, "sensor_fault", `${sensor === "lidar" ? "Lidar" : "Camera"} failed.`, null);
  }

  /**
   * The drone flies a few cells ahead of a machine with a failed sensor on its way to the
   * workshop: what the drone sees goes on the shared map, and the safety layer reads that map.
   */
  private escort(): void {
    const drone = this.machines.find((m) => m.spec.flies && !this.offline(m));
    if (!drone) return;
    const ward = this.machines.find((m) => m.sensorFault && !m.broken && m.job?.type === "service" && m.job.phase === "to_bay");
    const free = !drone.job || drone.job.type === "park" || drone.job.type === "patrol";
    if (ward && free) {
      const ahead = ward.path[Math.min(ward.path.length - 1, ward.pathIndex + 3)] ?? ward.cell;
      drone.job = { type: "patrol", waypoints: [cellCenter(ahead)], index: 0 };
      if (this.escortOf !== ward.id) {
        drone.thought = `Flying ahead of ${ward.id} (${ward.sensorFault} out) to the workshop: what I see goes on the map it drives by.`;
        this.log("auction", `${drone.id} escorts ${ward.id} to the workshop: its ${ward.sensorFault} is out, the drone watches the road ahead.`, drone.id);
      }
      this.escortOf = ward.id;
    } else if (this.escortOf) {
      if (drone.job?.type === "patrol") drone.job = null; // the auction hands out the usual patrol
      this.escortOf = null;
    }
  }

  // ------------------------------------------------------- drawn on the map

  /** Speed limit at a position from the slow zones drawn there (1 = none). */
  zoneSpeed(p: Vec2): number {
    let f = 1;
    for (const z of this.userZones) {
      if (z.kind !== "slow") continue;
      if (p.x >= z.rect.x0 && p.x < z.rect.x1 + 1 && p.y >= z.rect.y0 && p.y < z.rect.y1 + 1) f = Math.min(f, z.speed);
    }
    return f;
  }

  private addZone(z: UserZone): void {
    const r = {
      x0: Math.max(0, Math.min(z.rect.x0, z.rect.x1)),
      y0: Math.max(0, Math.min(z.rect.y0, z.rect.y1)),
      x1: Math.min(this.truth.width - 1, Math.max(z.rect.x0, z.rect.x1)),
      y1: Math.min(this.truth.height - 1, Math.max(z.rect.y0, z.rect.y1)),
    };
    if (this.userZones.some((o) => o.id === z.id) || r.x1 < r.x0 || r.y1 < r.y0) return;
    const zone: UserZone = { id: z.id, kind: z.kind, rect: r, speed: Math.max(0.2, Math.min(0.9, z.speed || 0.5)) };
    this.userZones.push(zone);
    this.syncUserNoGo();
    const size = `${(r.x1 - r.x0 + 1) * CELL_METERS} × ${(r.y1 - r.y0 + 1) * CELL_METERS} m at (${r.x0},${r.y0})`;
    this.log(
      "plan",
      zone.kind === "nogo"
        ? `No-go zone ${zone.id} drawn: ${size}. Routes plan around it; machines inside drive out.`
        : `Speed limit ${zone.id} drawn: ${size}, ${Math.round(zone.speed * 100)}% of top speed.`,
    );
  }

  private removeZone(id: string): void {
    const i = this.userZones.findIndex((z) => z.id === id);
    if (i < 0) return;
    const [z] = this.userZones.splice(i, 1);
    this.syncUserNoGo();
    this.log("plan", `${z!.kind === "nogo" ? "No-go zone" : "Speed limit"} ${id} removed.`);
  }

  private syncUserNoGo(): void {
    this.userNoGo = new Set();
    for (const z of this.userZones) {
      if (z.kind !== "nogo") continue;
      for (let y = z.rect.y0; y <= z.rect.y1; y++) for (let x = z.rect.x0; x <= z.rect.x1; x++) this.userNoGo.add(cellKey(x, y));
    }
    this.noGoVersion++;
    for (const m of this.machines) m.mapVersion = -1; // replan around (or through) it
  }

  /**
   * A road drawn on the map. Open ground and pit floor are graded at once (cheaper to drive
   * than rough ground, so routes change). Rock has to be dug out: it becomes a clearing job
   * for the excavator, and a road once it's done.
   */
  private buildRoad(cells: readonly Cell[]): void {
    const occupied = new Set<number>();
    for (const p of this.piles) for (const c of p.def.cells) occupied.add(cellKey(c.x, c.y));
    for (const d of this.dumps) for (const c of d.def.cells) occupied.add(cellKey(c.x, c.y));
    const graded: Cell[] = [];
    const rock: Cell[] = [];
    const seen = new Set<number>();
    for (const c of cells.slice(0, 80)) {
      const k = cellKey(c.x, c.y);
      if (seen.has(k) || !this.truth.inBounds(c.x, c.y) || occupied.has(k)) continue;
      seen.add(k);
      const t = this.truth.get(c.x, c.y);
      if (t === Terrain.Ground || t === Terrain.PitFloor) graded.push({ x: c.x, y: c.y });
      else if (t === Terrain.Rock && !this.placedDebris.has(k) && !this.clearTargets.some((ct) => !ct.cleared && ct.def.cells.some((cc) => cc.x === c.x && cc.y === c.y))) rock.push({ x: c.x, y: c.y });
    }
    if (graded.length) {
      for (const c of graded) this.truth.set(c.x, c.y, Terrain.Road);
      this.world.clearCells(graded, Terrain.Road);
      this.log("plan", `New road graded: ${graded.length} cell${graded.length > 1 ? "s" : ""} (${graded.length * CELL_METERS} m) from (${graded[0]!.x},${graded[0]!.y}). Routes that save time move onto it.`);
    }
    if (rock.length) this.cutThrough(rock.slice(0, 8));
    if (!graded.length && !rock.length) this.log("warning", "Nothing to build there: roads go on open ground, the pit floor, or through rock (dug out by the excavator).");
  }

  /** Rock on a drawn road: a clearing job that leaves road behind. */
  private cutThrough(cells: Cell[]): void {
    const keys = new Set(cells.map((c) => cellKey(c.x, c.y)));
    const exc = this.machines.find((x) => x.kind === "excavator" && !x.broken);
    const spots: Cell[] = [];
    for (const c of cells)
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const s = { x: c.x + dx, y: c.y + dy };
        if (keys.has(cellKey(s.x, s.y)) || !this.world.believedPassable(s.x, s.y)) continue;
        spots.push(s);
      }
    spots.sort((a, b) => (exc ? this.cost(exc.cell, a) - this.cost(exc.cell, b) : 0) || a.y - b.y || a.x - b.x);
    const workSpot = spots.find((s) => !exc || Number.isFinite(this.cost(exc.cell, s)));
    if (!workSpot) {
      this.log("warning", `Can't cut a road through the rock at (${cells[0]!.x},${cells[0]!.y}): the excavator has nowhere to stand. Start the road from open ground.`);
      return;
    }
    const id = `cut-${this.nextDebrisTarget++}`;
    this.clearTargets.push(clearTargetState({ id, name: `Road cut at (${cells[0]!.x},${cells[0]!.y})`, cells, restoreTo: Terrain.Road, workSpot }, true));
    this.addTask({ id: `clear-${id}`, kind: "clear", target: id, dependsOn: [] }, "road drawn through rock");
    this.log("plan", `Road through rock at (${cells[0]!.x},${cells[0]!.y}): ${cells.length} cell${cells.length > 1 ? "s" : ""} for the excavator to dig out, about ${cells.length * DEBRIS_TONNES_PER_CELL} t of rock for the trucks to carry to the spoil dump.`);
  }

  /** Send a machine somewhere and keep it there (null: release it back to the fleet). */
  private sendMachine(id: string, cell: Cell | null): void {
    const m = this.machine(id);
    if (!m || m.kind === "water" || m.broken || m.manual) return;
    if (!cell) {
      if (!m.stay) return;
      m.stay = null;
      if (m.job?.type === "park" && !m.job.taskId) m.job = null;
      m.thought = "Released: back in the auction.";
      this.log("auction", `${m.id} released by the operator; it rejoins the auction.`, m.id);
      return;
    }
    if (!this.truth.inBounds(cell.x, cell.y) || (!m.spec.flies && !this.world.believedPassable(cell.x, cell.y))) {
      this.log("warning", `${m.id} can't be sent to (${cell.x},${cell.y}): it isn't open ground on the fleet's map.`, m.id);
      return;
    }
    if (m.job && m.job.type !== "park" && m.job.type !== "patrol") this.abortJob(m, "sent elsewhere by the operator");
    m.stay = { x: cell.x, y: cell.y };
    m.job = { type: "park", taskId: null, spot: m.stay };
    m.thought = m.spec.flies ? `Sent to (${cell.x},${cell.y}) by the operator: flying there to watch.` : `Sent to (${cell.x},${cell.y}) by the operator: driving there and staying until released.`;
    this.log("auction", `${m.id} sent to (${cell.x},${cell.y}) by the operator; out of the auction until released.`, m.id);
  }

  /** Grip on wet roads: top speed drops with the rain. */
  tractionFactor(): number {
    return 1 - 0.15 * this.rain;
  }

  /**
   * Sight-distance speed rule: speed scales with how far a machine can see beyond its
   * stop zone, so a person who steps out of the dust is always inside braking range.
   */
  sightSpeedFactor(m: Machine): number {
    if (m.spec.flies) return 1;
    // With the drone overhead, a machine with a failed sensor sees through the drone's eyes.
    const escorted = this.escorted(m);
    const f = escorted ? this.weatherFactor(m) : this.sensorFactor(m);
    // Cautious mode: without its camera it can't tell people from objects, so it never goes fast.
    if (m.sensorFault === "camera" && !escorted) return Math.min(0.6, this.speedForReach(m, f));
    return this.speedForReach(m, f);
  }

  /** The drone is flying ahead of `m` and close enough to see what's in front of it. */
  escorted(m: Machine): boolean {
    if (this.escortOf !== m.id) return false;
    const d = this.machines.find((o) => o.spec.flies && !this.offline(o));
    return !!d && Math.hypot(d.pos.x - m.pos.x, d.pos.y - m.pos.y) < 4;
  }

  private speedForReach(m: Machine, f: number): number {
    if (f >= 1 && this.rain === 0) return 1;
    const range = m.spec.sensorRange;
    const reach = range * f;
    const stop = this.stopDistance();
    return Math.max(0.25, Math.min(1, (reach - stop) / (range - SAFETY.stopDistance)));
  }

  // -------------------------------------------------------------- perception

  private updatePerception(): void {
    this.machines.forEach((m, i) => {
      // A machine without a radio link still sees, but nothing it sees reaches the shared map.
      if (m.broken || m.commsLost || m.kind === "water") return;
      if ((this.tick + i) % 2 !== 0) return;
      this.world.scan(m, this.truth, this.people, this.tick, this.rng, this.sensorFactor(m), this.sensorNoise());
    });
    this.world.expire(this.tick);
    for (const m of this.machines) {
      m.proximity = m.broken || m.spec.flies || m.kind === "water" ? Infinity : this.world.proximity(m, this.people, this.rng);
    }
    for (const m of this.machines) this.checkUnknownObjects(m);
  }

  /** Flight recorder: what `m` knew and did at this moment. */
  private record(m: Machine, kind: BlackBoxKind, text: string, other: string | null): void {
    const range = m.spec.sensorRange;
    const near = (p: Vec2) => Math.hypot(p.x - m.pos.x, p.y - m.pos.y);
    const tracks = this.world.tracks.filter((t) => near(t.pos) <= range).sort((a, b) => near(a.pos) - near(b.pos));
    const otherPos = other ? (this.people.find((p) => p.id === other)?.pos ?? this.machine(other)?.pos ?? null) : null;
    const last = [...this.decisionLog].reverse().find((d) => d.request.machineId === m.id && !d.escalated);
    this.blackbox.push({
      id: ++this.blackboxSerial,
      tick: this.tick,
      kind,
      machineId: m.id,
      other,
      text,
      trueDistanceM: otherPos ? Math.round(near(otherPos) * CELL_METERS * 10) / 10 : null,
      machine: {
        state: m.state,
        speedKmh: Math.round(Math.abs(m.speed) * CELL_METERS * 3.6),
        headingDeg: Math.round(((m.heading * 180) / Math.PI + 360) % 360),
        safetyFactor: Math.round(m.safetyFactor * 100) / 100,
        thought: m.thought,
        job: m.job ? `${m.job.type}${"phase" in m.job ? ` (${m.job.phase})` : ""}` : "none",
        radio: !m.commsLost,
        manual: m.manual ? m.manual.by : null,
        sensorFault: m.sensorFault,
      },
      perceived: tracks.slice(0, 8).map((t) => ({ cls: t.cls, distanceM: Math.round(near(t.pos) * CELL_METERS), confidence: Math.round(t.confidence * 100) / 100, seenBy: [...t.seenBy] })),
      unseen: this.people
        .filter((p) => near(p.pos) <= range && !this.world.tracks.some((t) => Math.hypot(t.pos.x - p.pos.x, t.pos.y - p.pos.y) < 1.5))
        .map((p) => ({ id: p.id, distanceM: Math.round(near(p.pos) * CELL_METERS) })),
      dust: this.dust,
      rain: this.rain,
      night: this.night,
      lastDecision: last ? `${last.request.kind}: ${last.result.choice} (${last.result.provider}, ${Math.round(last.result.confidence * 100)}%) at ${(last.request.tick / 10).toFixed(0)} s` : null,
    });
    if (this.blackbox.length > 300) this.blackbox.shift();
  }

  /** Ground truth check: did a moving machine get too close to a person? */
  private checkIncidents(): void {
    for (const a of this.machines) {
      if (a.manual || a.spec.flies || a.speed < 0.05) continue;
      for (const b of this.machines) {
        if (!b.manual || b === a) continue;
        const d = Math.hypot(a.pos.x - b.pos.x, a.pos.y - b.pos.y);
        const key = `${a.id}:${b.id}`;
        if (this.closeAtTakeover.has(key)) {
          if (d > 0.85) this.closeAtTakeover.delete(key);
          continue;
        }
        if (d > 0.75) continue;
        if ((this.incidentCooldown.get(key) ?? -1) > this.tick) continue;
        this.incidentCooldown.set(key, this.tick + 100);
        this.metrics.incidents++;
        this.log("safety", `SAFETY INCIDENT: ${a.id} came within ${(d * CELL_METERS).toFixed(1)} m of ${b.id} while moving.`, a.id);
        this.record(a, "incident", `Came within ${(d * CELL_METERS).toFixed(1)} m of ${b.id} while moving.`, b.id);
      }
    }
    for (const p of this.people) {
      for (const m of this.machines) {
        if (m.spec.flies || m.speed < 0.05) continue;
        const d = Math.hypot(p.pos.x - m.pos.x, p.pos.y - m.pos.y);
        if (d > 0.7) {
          // A near miss: passing a person within 7 m at speed, even if nothing touched.
          if (d < 1.4 && m.speed > 0.3 && !m.manual) {
            const nk = `near:${p.id}:${m.id}`;
            if ((this.incidentCooldown.get(nk) ?? -1) <= this.tick) {
              this.incidentCooldown.set(nk, this.tick + 300);
              this.metrics.nearMisses++;
              this.log("safety", `Near miss: ${m.id} passed ${p.id} at ${(d * CELL_METERS).toFixed(1)} m, doing ${(m.speed * CELL_METERS * 3.6).toFixed(0)} km/h.`, m.id);
              this.record(m, "near_miss", `Passed ${p.id} at ${(d * CELL_METERS).toFixed(1)} m, doing ${(m.speed * CELL_METERS * 3.6).toFixed(0)} km/h.`, p.id);
            }
          }
          continue;
        }
        const key = `${p.id}:${m.id}`;
        if ((this.incidentCooldown.get(key) ?? -1) > this.tick) continue;
        this.incidentCooldown.set(key, this.tick + 100);
        this.metrics.incidents++;
        this.log("safety", `SAFETY INCIDENT: ${m.id} came within ${(d * CELL_METERS).toFixed(1)} m of ${p.id} while moving.`, m.id);
        this.record(m, "incident", `Came within ${(d * CELL_METERS).toFixed(1)} m of ${p.id} while moving.`, p.id);
      }
    }
  }
}

// ------------------------------------------------------------------ helpers

/** Hydraulic oil thresholds, °C: no new work, pulled off work, failure. */
export const HYD_WATCH = 85;
export const HYD_PULL = 95;
export const HYD_FAIL = 110;

export function jobTaskId(job: Job | null): string | null {
  if (!job) return null;
  if (job.type === "haul" || job.type === "clear" || job.type === "muck" || job.type === "survey") return job.taskId;
  if (job.type === "park") return job.taskId;
  return null;
}

export function describeTask(t: TaskSpec): string {
  switch (t.kind) {
    case "haul":
      return `haul ${t.tonnes} t from pile ${t.from} to ${t.to} (priority ${t.priority}, max ${t.maxTrucks} trucks)`;
    case "clear":
      return `clear ${t.target}`;
    case "survey":
      return `survey ${t.zone}`;
    case "park":
      return "park all machines at the depot";
  }
}

function centroid(cells: readonly Cell[]): Vec2 {
  let x = 0;
  let y = 0;
  for (const c of cells) {
    x += c.x + 0.5;
    y += c.y + 0.5;
  }
  return { x: x / cells.length, y: y / cells.length };
}

function lawnmower(r: { x0: number; y0: number; x1: number; y1: number }): Vec2[] {
  const pts: Vec2[] = [];
  const spacing = 6;
  let flip = false;
  for (let y = r.y0 + 1; y <= r.y1 + 0.5; y += spacing) {
    const a = { x: r.x0 + 0.5, y: Math.min(y, r.y1) + 0.5 };
    const b = { x: r.x1 + 0.5, y: Math.min(y, r.y1) + 0.5 };
    pts.push(...(flip ? [b, a] : [a, b]));
    flip = !flip;
  }
  if (pts.length === 0) pts.push({ x: (r.x0 + r.x1) / 2 + 0.5, y: (r.y0 + r.y1) / 2 + 0.5 });
  return pts;
}

const round = (v: number): number => Math.round(v * 100) / 100;

export { rectContains };
