/**
 * The application shell: owns the simulation loop, the AI host, the 3D view
 * and all DOM panels. Panels are refreshed at ~5 Hz; the 3D view every frame.
 */
import { planOffline } from "../ai/offlinePlanner";
import { decideByRules } from "../ai/providers/rules";
import { AiHost, type DecisionEngine, type PlannerMode, type PlannerTrace } from "../ai/host";
import { CASES, type CalibrationPoint, type CalibrationResult, caseRequest, scoreAnswer, summarize } from "../ai/calibration";
import type { Explanation } from "../ai/explain";
import { learnFromOperator } from "../ai/learning";
import { type Assumptions, DEFAULT_ASSUMPTIONS, businessCase } from "../sim/businessCase";
import type { AskAnswer } from "../ai/ask";
import { SITE_IDS, SITE_NAMES, type SiteId, isSiteId } from "../sim/site";
import { type ShiftReport, reportMarkdown } from "../ai/report";
import type { MissionPlan } from "../ai/schema";
import { Director, type DirectorApi, SHOWCASE } from "../director";
import { type Recording, downloadJson, makeRecording, parseRecording } from "../recording";
import { decodeRun, encodeRun } from "../share";
import { type EyeBox, SceneView, STATE_COLORS } from "../render/scene";
import {
  BUDGET,
  budgetUsed,
  CHALLENGE_LIMIT_TICKS,
  CHALLENGE_PROMPT,
  CHALLENGE_SEED,
  dueRepairs,
  SABOTAGE_ICON,
  type SabotageKind,
  scoreChallenge,
} from "../sim/challenge";
import { fingerprint } from "../sim/fingerprint";
import { CURVE_STEP, type ForecastResult, type PlanVariant, planVariants, rebuild } from "../sim/fork";
import { CELL_METERS, type Cell } from "../sim/grid";
import { productivity, TIME_GROUPS } from "../sim/productivity";
import { describeTask, HYD_FAIL, HYD_PULL, HYD_WATCH, jobTaskId, Simulation } from "../sim/simulation";
import { DT, TICK_HZ, type DecisionKind, type DecisionRequest, type EventKind, type Machine, type SimEvent, type TimedCommand, type BlackBoxEntry, type BlackBoxKind } from "../sim/types";
import { clear, fmtTime, h, renderIf } from "./dom";
import { type LiveUpdate, renderAboutTab, renderGuide, Tour } from "./guide";
import { runForecasts } from "./forecastPool";
import { Timeline } from "./timeline";

type Tool = "select" | "person" | "debris" | "break" | "radio" | "sensor" | "blast" | "nogo" | "slow" | "road" | "erase";
/** Tools that draw on the map with a drag (instead of being dragged onto it). */
type DrawTool = "nogo" | "slow" | "road" | "erase";
const DRAW_TOOLS: readonly Tool[] = ["nogo", "slow", "road", "erase"];
const isDrawTool = (t: Tool): t is DrawTool => DRAW_TOOLS.includes(t);
const DRAW_COLOR: Record<DrawTool, number> = { nogo: 0xff4d4f, slow: 0xffb020, road: 0xd9d2c3, erase: 0xffffff };

/** Cells on a 4-connected line from a to b (a road stroke must not skip diagonally). */
function lineCells(a: Cell, b: Cell): Cell[] {
  const out: Cell[] = [];
  let { x, y } = a;
  out.push({ x, y });
  while (x !== b.x || y !== b.y) {
    const dx = b.x - x;
    const dy = b.y - y;
    if (Math.abs(dx) >= Math.abs(dy)) x += Math.sign(dx);
    else y += Math.sign(dy);
    out.push({ x, y });
  }
  return out;
}

function rectCells(a: Cell, b: Cell): Cell[] {
  const out: Cell[] = [];
  for (let y = Math.min(a.y, b.y); y <= Math.max(a.y, b.y); y++) for (let x = Math.min(a.x, b.x); x <= Math.max(a.x, b.x); x++) out.push({ x, y });
  return out;
}
type Tab = "events" | "ask" | "blackbox" | "decisions" | "productivity" | "business" | "about";

/** Event log filters: which event kinds each one shows (null = everything). */
const EVENT_FILTERS = {
  all: null,
  mission: ["plan", "task", "auction"],
  decisions: ["decision", "operator"],
  traffic: ["traffic"],
  safety: ["safety", "perception", "warning"],
} satisfies Record<string, EventKind[] | null>;
type EventFilter = keyof typeof EVENT_FILTERS;

const PRESETS: Record<SiteId, string[]> = {
  quarry: [
    "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.",
    "Clear the rockfall on the north road and haul 180 t of gravel from pile A to the crusher, then park.",
    "Move 120 t of sand from pile B to the spoil dump and 90 t of rock from pile C to the crusher.",
    "Survey the pit with the drone, then haul 3 truck loads of gravel to the crusher. Avoid the main road.",
    "End of shift: park everything.",
  ],
  mine: [
    "Haul 120 t of gravel from pile A to the crusher and 120 t of sand from pile B to the spoil dump, then park.",
    "Clear the rockfall on the main road and haul 180 t of gravel from pile A to the crusher, then park.",
    "Haul 150 t of rock from pile C to the crusher with 4 trucks. Avoid the east ramp.",
    "Survey the pit with the drone, then haul 3 truck loads of gravel to the crusher. Avoid the west ramp.",
    "End of shift: park everything.",
  ],
};

const TOOL_HINTS: Record<Tool, string> = {
  select: "Click a machine to inspect it; drag it (or its card) to a spot to send it there. Drag empty ground to orbit, right-drag to pan, scroll to zoom. Drag 👷 🪨 🔧 📡 👁 onto the map.",
  person: "Click the ground (or drag 👷 onto the map) to put a worker on site. The fleet only knows once a sensor sees them.",
  debris: "Click a road (or drag 🪨 onto it) to drop a rock. Machines must detect it before they can plan around it.",
  break: "Click a machine (or drag 🔧 onto it) to break it down. Again to repair.",
  radio: "Click a machine (or drag 📡 onto it) to cut its radio link for 30 s. It stops in place; its job goes back to the auction.",
  sensor: "Click a machine (or drag 👁 onto it) to fail a sensor: first the lidar, then the camera, then fixed. It drives cautiously to the workshop; the drone flies ahead of it.",
  blast: "Click the ground (or drag 💥 onto it) to declare a blast: a 15 m exclusion zone is cleared and the shot fires after 30 s once nothing is inside.",
  nogo: "Drag a rectangle on the map: a no-go zone. Routes plan around it; machines inside drive out. ✖ Erase removes it.",
  slow: "Drag a rectangle on the map: a speed limit (half speed) for every machine inside it.",
  road: "Paint a road with the mouse. Open ground is graded at once; through rock it becomes a dig job for the excavator.",
  erase: "Click a zone you drew to remove it, or a machine's cyan pin to release it back to the fleet.",
};

const STATE_LABEL: Record<string, string> = {
  idle: "idle",
  parked: "parked",
  driving: "driving",
  queued: "queued",
  waiting_load: "waiting",
  loading: "loading",
  dumping: "tipping",
  digging: "digging",
  flying: "flying",
  estop: "E-STOP",
  awaiting_decision: "deciding…",
  awaiting_operator: "needs operator",
  broken: "broken",
  nolink: "no link",
  manual: "manual",
  refueling: "refuelling",
  servicing: "in workshop",
};

const CALIB_COLORS: Record<string, string> = { rules: "#9aa4af", claude: "#d97757", jev: "#4fb3ff" };

/** Reliability diagram: stated confidence (x) against how often it was right (y), per bin. */
function drawReliability(canvas: HTMLCanvasElement, results: CalibrationResult[]): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  const pad = { l: 60, r: 16, t: 16, b: 50 };
  const x0 = 0.4;
  const X = (v: number) => pad.l + ((Math.max(x0, v) - x0) / (1 - x0)) * (W - pad.l - pad.r);
  const Y = (v: number) => H - pad.b - v * (H - pad.t - pad.b);
  ctx.clearRect(0, 0, W, H);
  ctx.font = "20px system-ui, sans-serif";
  ctx.fillStyle = "#8a94a0";
  ctx.strokeStyle = "#2c3541";
  ctx.lineWidth = 1;
  for (let v = 0; v <= 1.001; v += 0.2) {
    ctx.beginPath();
    ctx.moveTo(pad.l, Y(v));
    ctx.lineTo(W - pad.r, Y(v));
    ctx.stroke();
    ctx.fillText(`${Math.round(v * 100)}%`, 4, Y(v) + 6);
  }
  for (let v = 0.4; v <= 1.001; v += 0.1) ctx.fillText(`${Math.round(v * 100)}`, X(v) - 12, H - pad.b + 26);
  ctx.fillText("stated confidence (%) → ; up: how often right", pad.l, H - 4);
  // Perfect calibration.
  ctx.setLineDash([8, 6]);
  ctx.strokeStyle = "#5b6673";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(X(x0), Y(x0));
  ctx.lineTo(X(1), Y(1));
  ctx.stroke();
  ctx.setLineDash([]);
  for (const r of results) {
    const color = CALIB_COLORS[r.engine] ?? "#ccc";
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 3;
    ctx.beginPath();
    r.bins.forEach((b, i) => (i ? ctx.lineTo(X(b.confidence), Y(b.accuracy)) : ctx.moveTo(X(b.confidence), Y(b.accuracy))));
    ctx.stroke();
    for (const b of r.bins) {
      ctx.beginPath();
      ctx.arc(X(b.confidence), Y(b.accuracy), 5 + Math.sqrt(b.n) * 3, 0, Math.PI * 2);
      ctx.globalAlpha = 0.85;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }
}

/** Changes when the fleet card's gauges would show something different. */
function gaugeKey(m: Machine): string {
  return `${Math.round(m.fuel * 100)}:${Math.round(m.hydTemp)}:${m.fault}:${m.sensorFault}:${m.electric}:${m.state === "refueling"}`;
}

const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;

export class App {
  sim: Simulation;
  readonly host: AiHost;
  readonly view: SceneView;
  readonly director = new Director(SHOWCASE);
  private paused = false;
  private speed = 1;
  private acc = 0;
  private last = performance.now();
  private tool: Tool = "select";
  private tab: Tab = "events";
  private eventFilter: EventFilter = "all";
  private replay: { rec: Recording; index: number } | null = null;
  private planning = false;
  /** After a rewind: the old future, replayed as time runs until the user intervenes. */
  private future: { commands: TimedCommand[]; index: number; end: number; events: SimEvent[]; branchedFrom: number } | null = null;
  /** Commands the rebuilt sim already holds for its current tick (not an intervention). */
  private expectQueued = 0;
  private readonly timeline = new Timeline((tick) => this.seek(tick));
  private challenge: {
    startTick: number;
    baseline: ForecastResult | null;
    cancel: () => void;
    /** The run the result card was shown for (tick), so a rewind can end it again. */
    shownAt: number | null;
    engineBefore: DecisionEngine;
  } | null = null;
  private lastPanel = 0;
  /** Last "Why?" answer: a snapshot at the tick it was asked. */
  private why: (Explanation & { note?: string; costUsd?: number; pending?: boolean }) | null = null;
  private showFacts = false;
  /** Calibration runs on the labelled cases, per engine; bumped version re-renders the tab. */
  private calib: Record<string, CalibrationResult & { running?: number }> = {};
  private calibVersion = 0;
  private toastTimer = 0;
  private readonly seed: number;
  /** The demo site new runs start on (?site=mine in the address). */
  private siteId: SiteId;

  // DOM refs
  private readonly el = {
    root: document.getElementById("app")!,
    clock: h("span.clock"),
    modeBadge: h("span.badge.live", "LIVE"),
    pauseBtn: h("button.btn.small", "Pause"),
    speedSeg: h("div.seg"),
    skipBtn: h("button.btn", { title: "Fast-forward one minute of site time now (stops early if the operator is needed)" }, "⏭ 1 min"),
    plannerSeg: h("div.seg"),
    engineSeg: h("div.seg"),
    prompt: h("textarea.prompt", { placeholder: "Tell the site what to do…", maxlength: 600, "aria-label": "Mission for the fleet" }) as HTMLTextAreaElement,
    sendBtn: h("button.btn.primary", { title: "Plan and send to the fleet (⌘/Ctrl + Enter)" }, "Plan & run") as HTMLButtonElement,
    compareBtn: h(
      "button.btn",
      { title: "Plan it, then fork the site and play each option to the end before anything moves" },
      "🔮 Compare options",
    ) as HTMLButtonElement,
    forecast: h("div.forecast"),
    challengeBar: h("div.challenge-bar", { style: { display: "none" } }),
    beliefNote: h(
      "div.belief-note",
      { style: { display: "none" } },
      h("b", "Fleet's belief. "),
      "No ground truth: only people and debris a sensor has reported (rings and red boxes), and the map dims where nobody has looked for a while. Press B for the real world.",
    ),
    plannerNote: h("div.small.muted"),
    trace: h("div"),
    tasks: h("div"),
    missionTitle: h("div.small"),
    fleet: h("div"),
    view: h("div.view"),
    toolBtns: h("div.tools"),
    dustBtn: h("button.dust-btn", { title: "Weather: airborne dust shortens every sensor's reach (key w)" }, "🌫 Clear"),
    rainBtn: h("button.dust-btn", { title: "Rain: wet roads need longer to stop, sensors see less (key g)" }, "🌧 Dry"),
    nightBtn: h("button.dust-btn", { title: "Night: cameras lose reach, headlights on (key k)" }, "☀ Day"),
    evBtn: h("button.dust-btn", { title: "Battery-electric trucks: they charge at the fuel bay and plan around grid peaks (key v)" }, "⛽ Diesel"),
    waterBtn: h("button.water-btn", { title: "A manned water truck on the main road: the fleet only knows its GPS position (key m)" }, "🚚 Manned truck"),
    driveHud: h("div.drive-hud", { style: { display: "none" } }),
    blastHud: h("div.blast-hud", { style: { display: "none" } }),
    toolHint: h("div.tool-hint"),
    layers: h("div.layers"),
    hud: h("div.hud"),
    operator: h("div.operator"),
    caption: h("div.tool-hint", { style: { display: "none", maxWidth: "560px", color: "#e6e9ee", fontSize: "13px" } }),
    tabs: h("div.tabs"),
    tabBody: h("div.tab-body"),
    toast: h("div.toast"),
    eye: h("div.eye", { "aria-live": "off" }),
    eyeTitle: h("div.eye-title"),
    eyeFrame: h("div.eye-frame"),
    eyeFoot: h("div.eye-foot"),
    healthNote: h("span.badge", "AI: checking…"),
    aiBtn: h("button.btn.small.ai-btn", { title: "Who plans missions and who answers the machines' quick questions" }),
  };

  constructor() {
    const params = new URLSearchParams(location.search);
    this.seed = Number(params.get("seed") ?? 7);
    const site = params.get("site");
    this.siteId = isSiteId(site) ? site : "quarry";
    this.sim = new Simulation({ seed: this.seed, site: this.siteId });
    this.host = new AiHost(this.sim);
    this.buildLayout();
    this.view = new SceneView(this.el.view, this.sim);
    this.view.onSelect = (id) => this.select(id);
    this.view.eyeFrame = this.el.eyeFrame;
    this.view.onEyeBoxes = (boxes) => this.drawEyeBoxes(boxes);
    this.bindViewport();
    this.bindKeys();
    this.host.listeners.push(() => this.refreshPlanner());
    this.host.listeners.push(() => (this.refreshHealth(), this.refreshKeyPanel()));
    setInterval(() => this.refreshKeyPanel(), 15_000);
    void this.host.refreshHealth().then(() => this.refreshHealth());
    this.refreshAll();
    void this.openSharedRun();
    requestAnimationFrame((t) => this.frame(t));
  }

  // ---------------------------------------------------------------- layout

  private buildLayout(): void {
    const el = this.el;
    const speeds = [0.5, 1, 2, 4, 8, 16, 32];
    for (const s of speeds) {
      const b = h("button", { on: { click: () => this.setSpeed(s) } }, `${s}×`);
      b.dataset.speed = String(s);
      el.speedSeg.append(b);
    }
    el.pauseBtn.addEventListener("click", () => this.togglePause());
    el.skipBtn.addEventListener("click", () => this.skip(60));

    const plannerModes: Array<[PlannerMode, string, string]> = [
      ["auto", "Auto", "Use the LLM planner if the server has an API key, otherwise the offline parser"],
      ["llm", "LLM", "Claude plans the mission (structured output, validated, self-correcting)"],
      ["offline", "Offline", "Deterministic keyword parser, no API calls"],
    ];
    for (const [mode, label, title] of plannerModes) {
      const b = h("button", { title, on: { click: () => this.setPlannerMode(mode) } }, label);
      b.dataset.mode = mode;
      el.plannerSeg.append(b);
    }
    const engines: Array<[DecisionEngine, string, string]> = [
      ["rules", "Rules", "Deterministic rule engine with hand-calibrated confidence"],
      ["claude", "Claude", "Claude Haiku with structured output (self-reported confidence)"],
      ["jev", "Jev", "TypeSafe AI's Jev System One model (typed decisions with confidence)"],
    ];
    for (const [engine, label, title] of engines) {
      const b = h("button", { title, on: { click: () => this.setEngine(engine) } }, label);
      b.dataset.engine = engine;
      el.engineSeg.append(b);
    }

    const top = h(
      "header.topbar",
      h("div.brand", h("div.hex"), "HIVEMIND", h("small", "autonomous site ops · demo")),
      el.modeBadge,
      h("div.spacer"),
      // The two AI choices sit behind one button that says what is chosen; the bar stays one line.
      this.dropdown(
        el.aiBtn,
        h(
          "div.menu-ai",
          { "data-tour": "brains" },
          h("div.menu-label", "Planner", h("span.muted", " · writes the to-do list for a mission")),
          el.plannerSeg,
          h("div.menu-label", "Decisions", h("span.muted", " · answers the machines' quick questions")),
          el.engineSeg,
          h("div.menu-label", "AI server"),
          el.healthNote,
          h("p.small.muted", "Without API keys everything runs offline: a keyword planner and a rule engine."),
          this.keyPanel,
        ),
        "brains",
      ),
      h("div.group", { "data-tour": "time" }, el.pauseBtn, el.speedSeg, el.skipBtn, el.clock),
      h(
        "div.group",
        { "data-tour": "extras" },
        h("button.btn.small", { title: "Guide: how it works, explained simply, and a tour of the dashboard (key ?)", on: { click: () => this.openGuide() } }, "❓", h("span.lbl", " Guide")),
        h("button.btn.small", { title: "Showcase: a scripted 5-minute tour with captions", on: { click: () => this.startShowcase() } }, "▶", h("span.lbl", " Showcase")),
        h("button.btn.small", { title: "Challenge: try to break the fleet with a sabotage budget", on: { click: () => this.startChallenge() } }, "🎯", h("span.lbl", " Challenge")),
        this.sitePicker(),
        this.dropdown(
          h("button.btn.small", { title: "Report, share, export, replay, reset" }, "⋯"),
          h(
            "div.menu-list",
            h("button", { title: "Shift report from the logged facts (key r)", on: { click: () => this.openReport() } }, "📋 Shift report"),
            h("button", { title: "Copy a link that replays this run exactly", on: { click: () => void this.shareRun() } }, "🔗 Copy share link"),
            h("button", { title: "Download this run (replays exactly)", on: { click: () => this.exportRun() } }, "⬇ Export run"),
            h("button", { title: "Replay a downloaded run", on: { click: () => this.importRun() } }, "⏯ Replay a run…"),
            h("hr"),
            h("button", { title: "Start over with a fresh site", on: { click: () => this.reset() } }, "↺ Reset the site"),
          ),
        ),
      ),
    );

    el.sendBtn.addEventListener("click", () => void this.submitPrompt());
    el.compareBtn.addEventListener("click", () => void this.compareOptions());
    el.prompt.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void this.submitPrompt();
      e.stopPropagation();
    });
    const chips = this.presetChips;
    this.fillPresets();
    const left = h(
      "aside.panel.left",
      h(
        "div.section",
        { "data-tour": "mission" },
        h("h3", "Mission", h("span.right-note.muted.small", "System 2 · slow, deliberate")),
        el.prompt,
        h("div.row", { style: { marginTop: "8px" } }, el.sendBtn, el.compareBtn, ),
        el.forecast,
        chips,
      ),
      h("div.section", { "data-tour": "trace" }, h("h3", "Planner trace"), el.plannerNote, el.trace),
      h("div.section", { "data-tour": "tasks" }, h("h3", "Tasks"), el.missionTitle, el.tasks),
    );

    const right = h(
      "aside.panel.right",
      { "data-tour": "fleet" },
      h("div.section", h("h3", "Fleet", h("span.right-note.muted.small", "System 1 · fast, typed")), h("div.small.muted", "Each machine's current reasoning. Click to inspect and follow.")),
      el.fleet,
    );

    const tools: Array<[Tool, string]> = [
      ["select", "Select"],
      ["person", "👷 Worker"],
      ["debris", "🪨 Rockfall"],
      ["break", "🔧 Breakdown"],
      ["radio", "📡 Radio loss"],
      ["sensor", "👁 Sensor"],
      ["blast", "💥 Blast"],
      ["nogo", "🚧 No-go"],
      ["slow", "🐢 Slow"],
      ["road", "🛣 Road"],
      ["erase", "✖ Erase"],
    ];
    for (const [t, label] of tools) {
      // Icon-only buttons keep the toolbar on two rows; the name is in the tooltip and the hint line.
      const b = h("button", { on: { click: () => this.setTool(t) } }, t === "select" ? label : label.split(" ")[0]!);
      b.dataset.tool = t;
      if (t !== "select") b.classList.add("icon");
      if (t === "nogo") el.toolBtns.append(h("span.sep"));
      if (isDrawTool(t)) b.title = `${label.split(" ").slice(1).join(" ")}: ${TOOL_HINTS[t]}`;
      if (t !== "select" && !isDrawTool(t)) {
        b.draggable = true;
        b.title = `${label.split(" ").slice(1).join(" ")}: click, then click the map, or drag it onto the map`;
        b.addEventListener("dragstart", (ev) => {
          const e = ev as DragEvent;
          this.dragging = t;
          e.dataTransfer?.setData("text/plain", t);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
          // A big emoji as the drag image reads better over the 3D view than the button.
          const ghost = h("div.drag-ghost", label.split(" ")[0]!);
          document.body.append(ghost);
          e.dataTransfer?.setDragImage(ghost, 22, 22);
          setTimeout(() => ghost.remove(), 0);
        });
        b.addEventListener("dragend", () => {
          this.dragging = null;
          this.view.hover(null);
        });
      }
      el.toolBtns.append(b);
    }
    el.dustBtn.addEventListener("click", () => this.cycleDust());
    el.rainBtn.addEventListener("click", () => this.cycleRain());
    el.nightBtn.addEventListener("click", () => this.toggleNight());
    el.evBtn.addEventListener("click", () => this.toggleElectric());
    el.waterBtn.addEventListener("click", () => this.toggleWater());
    el.toolBtns.append(
      h("span.sep"),
      h("button", { title: "Everyone leaves the site", on: { click: () => this.sim.enqueue({ type: "removePeople" }) } }, "Clear people"),
      el.dustBtn,
      el.rainBtn,
      el.nightBtn,
      el.evBtn,
      el.waterBtn,
    );
    const layerDefs: Array<[keyof SceneView["layers"], string]> = [
      ["paths", "paths"],
      ["sensors", "sensors"],
      ["tracks", "fleet beliefs"],
      ["freshness", "freshness"],
      ["reservations", "reservations"],
      ["labels", "labels"],
      ["eye", "👁 machine's eye"],
      ["belief", "🧠 fleet's belief"],
    ];
    for (const [k, label] of layerDefs) {
      const b = h("button", { on: { click: () => this.toggleLayer(k) } }, label);
      b.dataset.layer = k;
      el.layers.append(b);
    }
    const legend = h(
      "div.legend",
      ...(
        [
          ["driving", "moving"],
          ["queued", "waiting"],
          ["loading", "working"],
          ["estop", "e-stop / broken"],
          ["awaiting_decision", "deciding"],
          ["awaiting_operator", "needs operator"],
          ["nolink", "no radio link"],
          ["manual", "manual / manned"],
          ["refueling", "fuel / workshop"],
        ] as const
      ).map(([s, label]) => h("span", h("span.dot", { style: { background: hex(STATE_COLORS[s]) } }), label)),
      h("span", h("span.dot", { style: { background: "#5ce1e6" } }), "perceived person"),
      h("span", h("span.dot", { style: { background: "#f2c14e" } }), "unknown object"),
    );
    el.eye.append(
      h("div.eye-head", el.eyeTitle, h("button.eye-close", { title: "Close the machine's-eye view (E)", "aria-label": "Close", on: { click: () => this.toggleLayer("eye") } }, "×")),
      el.eyeFrame,
      h(
        "div.eye-key",
        h("span.k-correct", "detected"),
        h("span.k-misclassified", "misclassified"),
        h("span.k-ghost", "false positive"),
        h("span.k-missed", "missed / hidden"),
      ),
      el.eyeFoot,
    );
    el.view.append(h("div.toolbar", el.toolBtns, el.toolHint, el.caption, el.challengeBar, el.beliefNote, el.driveHud, el.blastHud), el.layers, el.eye, el.hud, legend, el.operator, el.toast);

    const tabs: Array<[Tab, string]> = [
      ["events", "Event log"],
      ["ask", "💬 Ask"],
      ["blackbox", "🛑 Black box"],
      ["decisions", "Decisions"],
      ["productivity", "Productivity"],
      ["business", "💰 Business case"],
      ["about", "How it works"],
    ];
    for (const [t, label] of tabs) {
      const b = h("button", { on: { click: () => this.setTab(t) } }, label);
      b.dataset.tab = t;
      el.tabs.append(b);
    }
    const bottom = h("section.bottom", this.timeline.el, el.tabs, el.tabBody);
    this.timeline.el.dataset.tour = "timeline";
    el.tabs.dataset.tour = "tabs";
    el.view.dataset.tour = "map";
    el.toolBtns.dataset.tour = "tools";
    el.layers.dataset.tour = "layers";
    el.hud.dataset.tour = "hud";

    el.root.append(top, left, el.view, right, bottom);
    if (!localStorage.getItem("hivemind.introSeen")) el.view.append(this.buildIntro());
  }

  /** First visit: a short welcome in plain words, and three ways in. */
  private buildIntro(): HTMLElement {
    const close = () => {
      localStorage.setItem("hivemind.introSeen", "1");
      intro.remove();
      window.removeEventListener("keydown", onKey);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    const step = (emoji: string, title: string, text: string) => h("div.welcome-step", h("span.lv-emoji", emoji), h("div", h("b", title), h("p", text)));
    const intro = h(
      "div.intro.welcome",
      h(
        "div.card",
        h("h1", "Welcome to Hivemind"),
        h("p", "A quarry where eight machines work by themselves. You're the boss: say what you want, and watch them sort out the rest."),
        h(
          "div.welcome-steps",
          step("🗣", "You ask", "“Haul 120 t of gravel to the crusher.”"),
          step("🐝", "They share the work", "Who goes, which road, who waits."),
          step("🛑", "They stay safe", "A person in the way? Everyone stops."),
        ),
        h(
          "div.row",
          h("button.btn.primary", { on: { click: () => (close(), this.startTour()) } }, "🧭 Show me around (1 min)"),
          h("button.btn", { on: { click: () => (close(), this.startShowcase()) } }, "▶ Watch the showcase (5 min)"),
          h("button.btn", { on: { click: close } }, "Just let me play"),
        ),
        h("p.small.muted", "New to autonomous machines? ", h("a", { href: "#", on: { click: (e: Event) => (e.preventDefault(), close(), this.openGuide()) } }, "How it works, explained simply"), ". You can open it any time with ❓ Guide."),
      ),
    );
    return intro;
  }

  private tour: Tour | null = null;
  /** Live "right now" lines in the guide and the How it works tab. */
  private guideLive: LiveUpdate[] = [];
  private guideLiveAt = -1;

  private startTour(): void {
    this.tour?.end();
    for (const c of document.querySelectorAll(".guide-modal")) c.remove();
    this.tour = new Tour(document, () => (this.tour = null));
    this.tour.start();
  }

  private openGuide(): void {
    for (const c of document.querySelectorAll(".guide-modal")) c.remove();
    const close = () => {
      card.remove();
      window.removeEventListener("keydown", onKey, true);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") (e.stopImmediatePropagation(), close());
    };
    window.addEventListener("keydown", onKey, true);
    const card = h(
      "div.intro.guide-modal",
      { on: { click: (e: Event) => e.target === card && close() } },
      h(
        "div.card",
        h("div.report-head", h("h1", "How Hivemind works, explained simply"), h("button.btn.small", { on: { click: close } }, "Close")),
        ...renderGuide(this.sim, this.guideLive, { tour: () => (close(), this.startTour()), showcase: () => (close(), this.startShowcase()) }),
      ),
    );
    document.body.append(card);
  }

  /** Refresh the live lines about once a simulated second, and forget those no longer on screen. */
  private refreshGuideLive(): void {
    const at = Math.floor(this.sim.tick / 10);
    if (at === this.guideLiveAt || !this.guideLive.length) return;
    this.guideLiveAt = at;
    this.guideLive = this.guideLive.filter((u) => u());
  }

  // -------------------------------------------------------------- controls

  private setSpeed(s: number): void {
    this.speed = s;
    this.paused = false;
    this.refreshControls();
  }

  private togglePause(): void {
    this.paused = !this.paused;
    this.refreshControls();
  }

  // -------------------------------------------------------------- forecast

  private fc: {
    trace: PlannerTrace;
    tick: number;
    queued: number;
    variants: PlanVariant[];
    trucks: number[];
    results: Array<ForecastResult | null>;
    cancel: () => void;
    wasPaused: boolean;
  } | null = null;
  /** The forecast behind the running mission, checked when it finishes. */
  private fcClaim: { missionId: string; label: string; finishTick: number; reported: boolean } | null = null;

  /**
   * Plan without applying, then fork the site and play every option to the end in
   * parallel workers. The site is paused meanwhile, so the forecast stays exact.
   */
  private async compareOptions(): Promise<void> {
    const prompt = this.el.prompt.value.trim();
    if (!prompt || this.planning) return;
    if (this.replay) return this.toast("Reset to leave replay mode first.");
    this.closeForecast();
    const wasPaused = this.paused;
    this.paused = true;
    this.refreshControls();
    this.planning = true;
    this.el.compareBtn.disabled = this.el.sendBtn.disabled = true;
    this.el.compareBtn.textContent = "Planning…";
    let trace: PlannerTrace;
    try {
      trace = await this.host.plan(prompt, { apply: false });
    } finally {
      this.planning = false;
      this.el.compareBtn.disabled = this.el.sendBtn.disabled = false;
      this.el.compareBtn.textContent = "🔮 Compare options";
      this.refreshPlanner();
    }
    if (!trace.final) {
      this.paused = wasPaused;
      this.refreshControls();
      return this.toast("Nothing to compare: the planner trace says why.");
    }
    const sim = this.sim;
    const working = sim.machines.filter((m) => m.kind === "truck" && !m.broken).length;
    const variants = planVariants(trace.final, Math.max(1, working));
    const trucksOf = (p: MissionPlan) => {
      const hauls = p.tasks.filter((t) => t.kind === "haul");
      return hauls.length ? Math.min(working, Math.max(...hauls.map((t) => t.maxTrucks))) : 0;
    };
    const fc = {
      trace,
      tick: sim.tick,
      queued: sim.queued().length,
      variants,
      trucks: variants.map((v) => trucksOf(v.plan)),
      results: variants.map(() => null as ForecastResult | null),
      cancel: () => {},
      wasPaused,
    };
    this.fc = fc;
    const handle = runForecasts({ seed: sim.seed, site: sim.site.id }, sim.history(), sim.tick, variants, 20 * 60 * 10, (i, r) => {
      if (this.fc !== fc) return;
      fc.results[i] = r;
      this.renderForecast();
    });
    fc.cancel = handle.cancel;
    this.renderForecast();
  }

  private closeForecast(note?: string, resume = true): void {
    const fc = this.fc;
    if (!fc) return;
    fc.cancel();
    this.fc = null;
    this.el.forecast.replaceChildren();
    if (resume) this.paused = fc.wasPaused;
    this.refreshControls();
    if (note) this.toast(note);
  }

  private runVariant(i: number): void {
    const fc = this.fc;
    if (!fc) return;
    const v = fc.variants[i]!;
    const r = fc.results[i];
    const missionId = this.host.applyPlan(fc.trace, v.plan, i === 0 ? "" : `option "${v.label}"`);
    this.fcClaim = r?.finishSeconds != null ? { missionId, label: v.label, finishTick: fc.tick + Math.round(r.finishSeconds / DT), reported: false } : null;
    this.closeForecast(undefined, false);
    this.paused = false;
    this.refreshControls();
    this.toast(r?.finishSeconds != null ? `Running "${v.label}". Forecast: done at ${fmtTime(fc.tick + Math.round(r.finishSeconds / DT))}.` : `Running "${v.label}".`);
  }

  private renderForecast(): void {
    const fc = this.fc;
    if (!fc) return;
    const done = fc.results.filter((r): r is ForecastResult => !!r);
    const finishes = done.map((r) => r.finishSeconds ?? Infinity);
    const best = Math.min(...finishes);
    const maxFinish = Math.max(1, ...done.map((r) => r.finishSeconds ?? 0));
    // Fewest trucks within 5% of the fastest: the efficient choice, if it isn't the fastest itself.
    let lean = -1;
    if (done.length === fc.results.length && Number.isFinite(best)) {
      fc.results.forEach((r, i) => {
        if (!r?.finishSeconds || r.finishSeconds > best * 1.05) return;
        if (lean < 0 || fc.trucks[i]! < fc.trucks[lean]!) lean = i;
      });
      if (lean >= 0 && fc.results[lean]!.finishSeconds === best) lean = -1;
    }
    const nameOf: Record<string, string> = { loader: "loader-bound", traffic: "traffic-bound", trucks: "truck-bound", balanced: "balanced", gathering: "" };
    const rows = fc.variants.map((v, i) => {
      const r = fc.results[i];
      const trucks = fc.trucks[i] ? `${fc.trucks[i]} truck${fc.trucks[i] === 1 ? "" : "s"}` : "";
      const label = h("div.fc-label", h("b", v.label), i === 0 && trucks ? h("span.muted", ` · ${trucks}`) : null);
      if (!r) return h("div.fc-row.pending", label, h("div.fc-bar", h("i")), h("div.small.muted", "simulating…"));
      const fastest = r.finishSeconds !== null && r.finishSeconds === best;
      const tags = [fastest ? h("span.fc-tag.best", "fastest") : null, i === lean ? h("span.fc-tag.lean", "same time, fewer trucks") : null];
      const stats = [
        `${Math.round(r.tonnesPerHour)} t/h`,
        r.estops ? `${r.estops} e-stop${r.estops === 1 ? "" : "s"}` : "",
        r.trafficShare > 0.02 ? `${Math.round(r.trafficShare * 100)}% in traffic` : "",
        nameOf[r.bottleneck] ?? "",
        r.incidents ? `${r.incidents} INCIDENTS` : "",
      ].filter(Boolean);
      return h(
        `div.fc-row${fastest ? ".best" : ""}`,
        label,
        h(
          "div.fc-bar",
          h("i", { style: { width: `${r.finishSeconds === null ? 100 : Math.max(4, (r.finishSeconds / maxFinish) * 100)}%` } }),
          h("span", r.finishSeconds === null ? "not done in 20 min" : `done at ${fmtTime(fc.tick + Math.round(r.finishSeconds / DT))} (+${fmtTime(Math.round(r.finishSeconds / DT))})`),
        ),
        h("div.fc-stats.small.muted", stats.join(" · "), ...tags),
        h("button.btn.small", { on: { click: () => this.runVariant(i) } }, "Run"),
      );
    });
    const exactNote =
      this.host.engine === "rules"
        ? "exact as long as nobody intervenes."
        : "machine decisions in the forecast use the rule engine, so the live run may differ.";
    this.el.forecast.replaceChildren(
      h(
        "div.fc-card",
        h("div.fc-head", h("b", "🔮 Forecast"), h("span.small.muted", ` forked at ${fmtTime(fc.tick)}, each option played to the end`)),
        ...rows,
        h(
          "div.fc-foot.small.muted",
          `${done.length}/${fc.variants.length} simulated in parallel. The site is paused meanwhile; ${exactNote}`,
          h("button.btn.small", { on: { click: () => this.closeForecast() } }, "Cancel"),
        ),
      ),
    );
  }

  private setPlannerMode(m: PlannerMode): void {
    this.host.plannerMode = m;
    this.refreshControls();
    this.refreshPlanner();
  }

  private setEngine(e: DecisionEngine): void {
    if (e !== "rules" && this.host.health && !this.host.health[e]) {
      this.toast(`${e === "claude" ? "Claude" : "Jev"} isn't configured on the server; decisions will fall back to rules.`);
    }
    this.host.engine = e;
    this.refreshControls();
  }

  private setTool(t: Tool): void {
    this.tool = t;
    this.el.toolHint.textContent = TOOL_HINTS[t];
    for (const b of this.el.toolBtns.querySelectorAll<HTMLButtonElement>("button[data-tool]")) b.classList.toggle("on", b.dataset.tool === t);
    this.view.renderer.domElement.style.cursor = t === "select" ? "default" : "crosshair";
  }

  private toggleLayer(k: keyof SceneView["layers"]): void {
    this.view.layers[k] = !this.view.layers[k];
    if (k === "eye" && this.view.layers.eye && !this.view.selected) {
      // Nothing selected: look through the busiest working truck.
      const pick = this.sim.machines.find((m) => m.spec.kind === "truck" && !m.broken && m.speed > 0.1) ?? this.sim.machines.find((m) => !m.broken);
      if (pick) this.select(pick.id);
    }
    this.refreshControls();
    this.refreshEye();
  }

  // ------------------------------------------------------- machine's eye

  private eyeBoxEls: HTMLDivElement[] = [];

  /** Show or hide the machine's-eye inset and refresh its caption. */
  private refreshEye(): void {
    const el = this.el;
    const m = this.view.layers.eye && this.view.selected ? this.sim.machine(this.view.selected) : undefined;
    el.eye.style.display = m ? "" : "none";
    if (!m) return;
    // Sit next to the layer chips, however many rows they wrap to: under them
    // when they are at the top of the view, above them when they are at the bottom (phones).
    const view = el.view as HTMLElement;
    const chipsLow = el.layers.offsetTop > view.clientHeight / 2;
    const top = chipsLow ? "auto" : `${el.layers.offsetTop + el.layers.offsetHeight + 8}px`;
    const bottom = chipsLow ? `${view.clientHeight - el.layers.offsetTop + 8}px` : "auto";
    if (el.eye.style.top !== top) el.eye.style.top = top;
    if (el.eye.style.bottom !== bottom) el.eye.style.bottom = bottom;
    const fov = m.spec.sensorFov >= Math.PI * 2 - 1e-6 ? "360°" : `${Math.round((m.spec.sensorFov * 180) / Math.PI)}°`;
    const full = m.spec.sensorRange * CELL_METERS;
    const reach = Math.round(full * this.sim.sensorFactor(m));
    const range = reach < full ? `${reach} of ${full} m (${[m.sensorFault && `${m.sensorFault} out`, this.sim.weatherFactor(m) < 1 && "weather"].filter(Boolean).join(", ")})` : `${full} m`;
    const title = `${m.id}'s eye · ${range} · ${fov}${m.spec.flies ? " · looking down" : " · needs line of sight"}`;
    if (el.eyeTitle.textContent !== title) el.eyeTitle.textContent = title;
    const rec = this.sim.world.lastScans.get(m.id);
    let foot: string;
    if (m.broken) foot = "Sensors offline: the machine is broken. The rest of the fleet keeps the shared map up to date.";
    else if (m.commsLost) foot = "Radio link lost: the machine still sees for its own safety, but nothing it sees reaches the shared map until the link is back.";
    else if (!rec) foot = "No scan yet.";
    else {
      const n = rec.detections.length;
      const ghosts = rec.detections.filter((d) => d.truth === "ghost").length;
      const wrong = rec.detections.filter((d) => d.truth !== "ghost" && d.det.cls === "unknown").length;
      const parts = [`${rec.visible.length} cells in view`, `${n} detection${n === 1 ? "" : "s"}`];
      if (wrong) parts.push(`${wrong} unsure`);
      if (ghosts) parts.push(`${ghosts} false positive`);
      if (rec.missed.length) parts.push(`${rec.missed.length} missed`);
      if (rec.occluded.length) parts.push(`${rec.occluded.length} hidden`);
      foot = `This scan: ${parts.join(" · ")}. Boxes sit where the sensor places things, noise included. Detections feed the shared map; repeated sightings by any machine build confidence.`;
    }
    if (el.eyeFoot.textContent !== foot) el.eyeFoot.textContent = foot;
  }

  /** Boxes over the inset, one per detection or missed person, from the scene's projection. */
  private drawEyeBoxes(boxes: EyeBox[]): void {
    const frame = this.el.eyeFrame;
    while (this.eyeBoxEls.length < boxes.length) {
      const d = h("div.eye-box") as HTMLDivElement;
      d.append(h("span"));
      frame.append(d);
      this.eyeBoxEls.push(d);
    }
    this.eyeBoxEls.forEach((d, i) => {
      const b = boxes[i];
      if (!b) {
        d.style.display = "none";
        return;
      }
      d.style.display = "";
      d.className = `eye-box k-${b.kind}`;
      // Edge markers carry their side as extra classes ("missed edge left").
      d.style.transform = `translate(${b.x.toFixed(1)}px, ${b.y.toFixed(1)}px)`;
      d.style.width = `${b.w.toFixed(1)}px`;
      d.style.height = `${b.h.toFixed(1)}px`;
      const label = d.firstChild as HTMLSpanElement;
      if (label.textContent !== b.text) label.textContent = b.text;
    });
  }

  private setTab(t: Tab): void {
    this.tab = t;
    for (const b of this.el.tabs.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", b.dataset.tab === t);
    (this.el.tabBody as HTMLElement & { _key?: string })._key = "";
    this.refreshTab();
    // The event log keeps itself scrolled to the newest entry; other tabs start at the top.
    if (t !== "events") this.el.tabBody.scrollTop = 0;
  }

  select(id: string | null): void {
    const changed = this.view.selected !== id;
    this.view.selected = id;
    this.view.follow = !!id;
    if (changed && id) this.view.zoomTo(22);
    else if (changed && !id) this.view.zoomTo(46);
    this.refreshFleet(true);
    this.refreshEye();
  }

  private toast(text: string): void {
    this.el.toast.textContent = text;
    this.el.toast.classList.add("show");
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.el.toast.classList.remove("show"), 3500);
  }

  private bindViewport(): void {
    const canvas = this.view.renderer.domElement;
    let down: { x: number; y: number } | null = null;
    // A drawing stroke (zone or road), or a machine being dragged to a new spot.
    let stroke: { tool: DrawTool; start: Cell; cells: Cell[] } | null = null;
    let moving: { id: string; cell: Cell | null } | null = null;
    const endGesture = () => {
      stroke = null;
      moving = null;
      this.view.preview = null;
      this.view.controls.enabled = true;
      this.view.hover(null);
    };
    const startMove = (id: string, _e: PointerEvent): boolean => {
      const m = this.sim.machine(id);
      if (this.tool !== "select" || this.challenge || this.replay || !m || m.kind === "water" || m.broken || m.manual) return false;
      moving = { id, cell: null };
      this.view.controls.enabled = false;
      return true;
    };
    // Grabbing a machine by its label: route the rest of the gesture to the canvas.
    this.view.onLabelDown = (id, e) => {
      if (e.button !== 0) return false;
      down = { x: e.clientX, y: e.clientY };
      if (!startMove(id, e)) return false;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      return true;
    };
    canvas.addEventListener("pointerdown", (e) => {
      down = { x: e.clientX, y: e.clientY };
      if (e.button !== 0 || this.replay || this.driving) return;
      e.preventDefault();
      const { cell, machineId } = this.view.pick(e.clientX, e.clientY);
      if (isDrawTool(this.tool) && this.tool !== "erase" && cell) {
        if (this.challenge) return this.toast("The site layout is fixed during the challenge.");
        stroke = { tool: this.tool, start: cell, cells: [cell] };
        this.view.controls.enabled = false;
        this.view.preview = { cells: [cell], color: DRAW_COLOR[this.tool] };
      } else if (machineId) startMove(machineId, e);
    });
    canvas.addEventListener("pointermove", (e) => {
      if (stroke) {
        const { cell } = this.view.pick(e.clientX, e.clientY);
        if (!cell) return;
        if (stroke.tool === "road") {
          const last = stroke.cells[stroke.cells.length - 1]!;
          if (last.x !== cell.x || last.y !== cell.y) stroke.cells.push(...lineCells(last, cell).slice(1));
        } else stroke.cells = rectCells(stroke.start, cell);
        this.view.preview = { cells: stroke.cells, color: DRAW_COLOR[stroke.tool] };
        return;
      }
      if (moving) {
        if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) <= 5) return;
        const { cell } = this.view.pick(e.clientX, e.clientY);
        const m = this.sim.machine(moving.id)!;
        moving.cell = cell;
        const ok = cell && (m.spec.flies || this.sim.world.believedPassable(cell.x, cell.y));
        this.view.hover(cell, ok ? 0x5ce1e6 : 0xff4d4f);
        canvas.style.cursor = "grabbing";
        return;
      }
      if (this.tool === "select") return this.view.hover(null);
      if (isDrawTool(this.tool)) {
        const { cell } = this.view.pick(e.clientX, e.clientY);
        return this.view.hover(cell, DRAW_COLOR[this.tool]);
      }
      const { cell } = this.view.pick(e.clientX, e.clientY);
      const ok = cell && this.sim.truth.passable(cell.x, cell.y);
      this.view.hover(cell, ok ? (this.tool === "person" ? 0xff6b1a : 0xffffff) : 0xff4d4f);
    });
    canvas.addEventListener("pointerleave", () => this.view.hover(null));
    canvas.addEventListener("pointerup", (e) => {
      if (stroke) {
        const s = stroke;
        endGesture();
        down = null;
        return this.finishStroke(s.tool, s.cells);
      }
      if (moving) {
        const mv = moving;
        endGesture();
        canvas.style.cursor = "default";
        const dragged = !!down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5;
        down = null;
        if (dragged && mv.cell) return this.sendMachineTo(mv.id, mv.cell);
        if (!dragged) this.select(mv.id); // a plain click on a machine (or its label)
        return;
      }
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
      down = null;
      if (this.replay) return this.toast("Replaying a recording: interaction is disabled. Reset to take control.");
      const { cell, machineId } = this.view.pick(e.clientX, e.clientY);
      if (this.tool === "select") this.select(machineId);
      else if (this.tool === "erase") this.eraseAt(cell);
      else if (!isDrawTool(this.tool)) this.applyTool(this.tool, cell, machineId);
    });
    canvas.addEventListener("pointercancel", endGesture);

    // Drag and drop from the toolbar: drag a rock onto a road, a worker onto the site,
    // or the wrench onto a machine. Same commands as clicking with the tool.
    // Listen on the whole view, not just the canvas: machine labels sit on top of it, and
    // a wrench dropped on a truck's label should still hit the truck.
    const view = this.el.view as HTMLElement;
    const overPanel = (e: Event) => !!(e.target as HTMLElement).closest?.(".toolbar, .layers, .hud, .legend, .operator, .eye");
    view.addEventListener("dragover", (e) => {
      if (this.draggingMachine && !overPanel(e)) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        const { cell } = this.view.pick(e.clientX, e.clientY);
        const m = this.sim.machine(this.draggingMachine);
        const ok = cell && m && (m.spec.flies || this.sim.world.believedPassable(cell.x, cell.y));
        this.view.hover(cell, ok ? 0x5ce1e6 : 0xff4d4f);
        return;
      }
      const tool = this.dragging;
      if (!tool || overPanel(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      const { cell, machineId } = this.view.pick(e.clientX, e.clientY);
      if (tool === "break" || tool === "radio" || tool === "sensor") {
        const m = machineId ? this.sim.machine(machineId) : undefined;
        this.view.hover(m ? m.cell : cell, m ? 0xffd34d : 0xff4d4f);
      } else {
        const ok = cell && this.sim.truth.passable(cell.x, cell.y);
        this.view.hover(cell, ok ? (tool === "person" ? 0xff6b1a : 0xffffff) : 0xff4d4f);
      }
    });
    view.addEventListener("dragleave", (e) => {
      if (e.target === canvas) this.view.hover(null);
    });
    view.addEventListener("drop", (e) => {
      const id = this.draggingMachine;
      if (id) {
        this.draggingMachine = null;
        this.view.hover(null);
        if (overPanel(e)) return;
        e.preventDefault();
        const { cell } = this.view.pick(e.clientX, e.clientY);
        if (cell) this.sendMachineTo(id, cell);
        return;
      }
      const tool = this.dragging;
      this.dragging = null;
      this.view.hover(null);
      if (!tool || overPanel(e)) return;
      e.preventDefault();
      if (this.replay) return this.toast("Replaying a recording: interaction is disabled. Reset to take control.");
      const { cell, machineId } = this.view.pick(e.clientX, e.clientY);
      this.applyTool(tool, cell, machineId);
    });
  }

  /** Tool being dragged from the toolbar, if any. */
  private dragging: Exclude<Tool, "select" | DrawTool> | null = null;
  /** Machine whose fleet card is being dragged onto the map. */
  private draggingMachine: string | null = null;

  /** Next id for a zone the operator draws: counted from the recorded commands, so a rewind or replay agrees. */
  private nextZoneId(): string {
    const used = new Set(this.sim.history().flatMap((c) => (c.command.type === "addZone" ? [c.command.zone.id] : [])));
    let n = used.size + 1;
    while (used.has(`z${n}`)) n++;
    return `z${n}`;
  }

  /** A zone rectangle or a road stroke is finished: send it as one command. */
  private finishStroke(tool: DrawTool, cells: Cell[]): void {
    if (this.replay) return this.toast("Replaying a recording: interaction is disabled. Reset to take control.");
    if (tool === "road") {
      if (cells.length > 80) this.toast("That's a long road: the first 80 cells (400 m) are built.");
      this.sim.enqueue({ type: "buildRoad", cells: cells.slice(0, 80) });
      return;
    }
    if (tool !== "nogo" && tool !== "slow") return;
    const xs = cells.map((c) => c.x);
    const ys = cells.map((c) => c.y);
    const rect = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    const id = this.nextZoneId();
    this.sim.enqueue({ type: "addZone", zone: { id, kind: tool, rect, speed: 0.5 } });
    this.toast(tool === "nogo" ? `No-go zone ${id}: routes plan around it. ✖ Erase to remove.` : `Speed limit ${id}: half speed inside. ✖ Erase to remove.`);
  }

  /** Erase: the newest zone under the cursor, or a parked machine's pin. */
  private eraseAt(cell: Cell | null): void {
    if (!cell) return;
    if (this.replay) return this.toast("Replaying a recording: interaction is disabled. Reset to take control.");
    const held = this.sim.machines.find((m) => m.stay && Math.abs(m.stay.x - cell.x) <= 1 && Math.abs(m.stay.y - cell.y) <= 1);
    if (held) {
      this.sim.enqueue({ type: "sendMachine", machineId: held.id, cell: null });
      this.toast(`${held.name} released: back in the auction.`);
      return;
    }
    const zone = [...this.sim.userZones].reverse().find((z) => cell.x >= z.rect.x0 && cell.x <= z.rect.x1 && cell.y >= z.rect.y0 && cell.y <= z.rect.y1);
    if (!zone) return this.toast("Nothing drawn here. Click inside a no-go or slow zone, or on a machine's cyan pin.");
    this.sim.enqueue({ type: "removeZone", id: zone.id });
  }

  /** Drag-and-drop of a machine: send it to the spot and keep it there until released. */
  private sendMachineTo(id: string, cell: Cell): void {
    if (this.replay) return this.toast("Replaying a recording: interaction is disabled. Reset to take control.");
    if (this.challenge) return this.toast("The fleet runs itself during the challenge.");
    const m = this.sim.machine(id);
    if (!m) return;
    if (m.kind === "water") return this.toast("The water truck is manned: its driver goes where they like.");
    if (m.broken) return this.toast(`${m.name} is broken down.`);
    if (!m.spec.flies && !this.sim.world.believedPassable(cell.x, cell.y)) return this.toast("It can't drive there: pick open ground or a road.");
    this.sim.enqueue({ type: "sendMachine", machineId: id, cell });
    this.toast(`${m.name} sent to (${cell.x},${cell.y}). It stays there until released (✖ Erase on its pin, or the card's button).`);
  }

  /** Put a worker, a rock or a breakdown where the user pointed. Returns false if the spot doesn't take it. */
  private applyTool(tool: Exclude<Tool, "select" | DrawTool>, cell: Cell | null, machineId: string | null): boolean {
    if (this.challenge && (tool === "radio" || tool === "blast" || tool === "sensor")) {
      this.toast(`${tool === "radio" ? "Radio loss" : tool === "sensor" ? "Sensor faults" : "Blasting"} isn't part of the challenge's sabotage budget.`);
      return false;
    }
    if (this.challenge && tool !== "radio" && tool !== "blast" && tool !== "sensor") {
      const kind: SabotageKind = tool === "person" ? "spawnPerson" : tool === "debris" ? "placeDebris" : "breakMachine";
      const broken = tool === "break" && machineId && this.sim.machine(machineId)?.broken;
      if (broken) {
        this.toast("Maintenance repairs sabotaged machines after a minute. No early repairs in the challenge!");
        return false;
      }
      if (this.challengeLeft()[kind] <= 0) {
        this.toast(`No ${SABOTAGE_ICON[kind]} left. Rewind on the timeline to spend it differently.`);
        return false;
      }
    }
    switch (tool) {
      case "person":
      case "debris": {
        if (!cell || !this.sim.truth.passable(cell.x, cell.y)) {
          this.toast(tool === "debris" ? "Drop the rock on open ground or a road." : "Put the worker on open ground or a road.");
          return false;
        }
        this.sim.enqueue(tool === "person" ? { type: "spawnPerson", cell } : { type: "placeDebris", cell });
        return true;
      }
      case "break": {
        if (!machineId) {
          this.toast("Drop the wrench on a machine to break it (or on a broken one to repair it).");
          return false;
        }
        const m = this.sim.machine(machineId)!;
        this.sim.enqueue({ type: m.broken ? "repairMachine" : "breakMachine", machineId });
        this.toast(m.broken ? `${m.name} repaired.` : `${m.name} broke down. Its work goes back to the auction.`);
        return true;
      }
      case "blast": {
        if (this.sim.blast) {
          this.toast("One blast at a time. Call this one off from the banner, or wait for the all-clear.");
          return false;
        }
        if (!cell) return false;
        this.sim.enqueue({ type: "scheduleBlast", cell, radius: 3, seconds: 30 });
        this.toast("Blast declared. The fleet clears the zone; the shot fires once nothing is inside.");
        return true;
      }
      case "radio": {
        if (!machineId) {
          this.toast("Drop the radio on a machine to cut its link for 30 s (again to restore it).");
          return false;
        }
        const m = this.sim.machine(machineId)!;
        if (m.broken) {
          this.toast(`${m.name} is broken down; its radio doesn't matter right now.`);
          return false;
        }
        this.sim.enqueue({ type: "setComms", machineId, seconds: m.commsLost ? 0 : 30 });
        this.toast(m.commsLost ? `${m.name}'s link restored.` : `${m.name} lost its radio link for 30 s. It stops where it is.`);
        return true;
      }
      case "sensor": {
        const m = machineId ? this.sim.machine(machineId) : undefined;
        if (!m || m.spec.flies || m.kind === "water") {
          this.toast("Drop the eye on a truck, loader or excavator to fail one of its sensors.");
          return false;
        }
        if (m.broken) {
          this.toast(`${m.name} is broken down; its sensors don't matter right now.`);
          return false;
        }
        const next = m.sensorFault === null ? "lidar" : m.sensorFault === "lidar" ? "camera" : null;
        this.sim.enqueue({ type: "sensorFault", machineId: m.id, sensor: next });
        this.toast(
          next === "lidar"
            ? `${m.name}'s lidar failed: cameras only, half the reach. It slows down and heads to the workshop after this trip.`
            : next === "camera"
              ? `${m.name}'s camera failed instead: lidar sees shapes but can't tell a person from a post, so it treats every unknown as a person.`
              : `${m.name}'s sensors fixed.`,
        );
        return true;
      }
    }
  }

  private bindKeys(): void {
    window.addEventListener("keyup", (e) => {
      if (this.keysDown.delete(e.key)) this.sendDrive();
    });
    window.addEventListener("blur", () => {
      this.keysDown.clear();
      this.sendDrive();
    });
    window.addEventListener("keydown", (e) => {
      if ((e.target as HTMLElement).tagName === "TEXTAREA") return;
      if (this.driving && e.key.startsWith("Arrow")) {
        e.preventDefault();
        this.keysDown.add(e.key);
        this.sendDrive();
        return;
      }
      if (this.driving && e.key === "Enter") {
        e.preventDefault();
        this.handBack();
        return;
      }
      if (e.key === "m") {
        this.toggleWater();
        return;
      }
      if (e.key === "r" && !e.metaKey && !e.ctrlKey) {
        this.openReport();
        return;
      }
      if (e.key === " ") {
        e.preventDefault();
        this.togglePause();
      } else if (e.key >= "1" && e.key <= "5") this.setTool((["select", "person", "debris", "break", "radio"] as Tool[])[Number(e.key) - 1]!);
      else if (e.key === "Escape") this.select(null);
      else if (e.key === "s") this.toggleLayer("sensors");
      else if (e.key === "f") this.toggleLayer("freshness");
      else if (e.key === "e") this.toggleLayer("eye");
      else if (e.key === "b") this.toggleLayer("belief");
      else if (e.key === "w") this.cycleDust();
      else if (e.key === "g") this.cycleRain();
      else if (e.key === "k") this.toggleNight();
      else if (e.key === "v") this.toggleElectric();
      else if (e.key === "y" && this.view.selected) this.askWhy(this.view.selected);
      else if (e.key === "n") this.skip(60);
      else if (e.key === "?") this.openGuide();
    });
  }

  // -------------------------------------------------------------- missions

  private async submitPrompt(text?: string): Promise<void> {
    const prompt = (text ?? this.el.prompt.value).trim();
    if (!prompt || this.planning) return;
    if (this.replay) return this.toast("Reset to leave replay mode first.");
    this.planning = true;
    this.el.sendBtn.disabled = true;
    this.el.sendBtn.textContent = "Planning…";
    try {
      const trace = await this.host.plan(prompt);
      if (!trace.final) this.toast("Nothing was sent to the fleet. The planner trace says why.");
    } finally {
      this.planning = false;
      this.el.sendBtn.disabled = false;
      this.el.sendBtn.textContent = "Plan & run";
      this.refreshPlanner();
    }
  }

  private startShowcase(): void {
    // The tour's script places people and debris on the quarry's roads.
    if (this.siteId !== "quarry") this.switchSite("quarry");
    this.reset();
    this.director.start();
    this.setSpeed(2);
    this.el.caption.style.display = "block";
  }

  // ------------------------------------------------------------------ sites

  /**
   * A button with a panel that drops down under it. A click outside, Escape, or a click on
   * one of the panel's plain buttons (a menu item, not a segmented choice) closes it.
   */
  private dropdown(button: HTMLElement, panel: HTMLElement, tour?: string): HTMLElement {
    const wrap = h("div.dropdown", button, h("div.menu-pop", panel));
    if (tour) wrap.dataset.tour = tour;
    const close = () => {
      wrap.classList.remove("open");
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", onKey, true);
    };
    const outside = (e: Event) => {
      if (!wrap.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") (e.stopImmediatePropagation(), close());
    };
    button.addEventListener("click", () => {
      if (wrap.classList.contains("open")) return close();
      for (const o of document.querySelectorAll(".dropdown.open")) o.classList.remove("open");
      wrap.classList.add("open");
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("keydown", onKey, true);
    });
    panel.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".menu-list > button")) close();
    });
    return wrap;
  }

  private sitePicker(): HTMLElement {
    const sel = h(
      "select.site-select",
      { title: "Which site the fleet works on (starts a fresh run)", on: { change: (e: Event) => this.switchSite((e.target as HTMLSelectElement).value) } },
      ...SITE_IDS.map((id) => h("option", { value: id }, SITE_NAMES[id])),
    ) as HTMLSelectElement;
    sel.value = this.siteId;
    this.siteSelect = sel;
    return sel;
  }

  private siteSelect: HTMLSelectElement | null = null;
  private readonly presetChips = h("div.chips");

  private fillPresets(): void {
    clear(this.presetChips);
    for (const p of PRESETS[this.sim.site.id])
      this.presetChips.append(h("button.chip", { on: { click: () => ((this.el.prompt.value = p), this.el.prompt.focus()) } }, p));
  }

  /** Start a fresh run on another site, and keep the choice in the address bar. */
  switchSite(id: string): void {
    if (!isSiteId(id)) return;
    this.siteId = id;
    if (this.siteSelect) this.siteSelect.value = id;
    const params = new URLSearchParams(location.search);
    if (id === "quarry") params.delete("site");
    else params.set("site", id);
    const q = params.toString();
    history.replaceState(null, "", location.pathname + (q ? `?${q}` : ""));
    this.reset();
    this.toast(`${SITE_NAMES[id]}: same fleet, same code, a different site.`);
  }

  private directorApi(): DirectorApi {
    return {
      plan: (p) => {
        this.el.prompt.value = p;
        void this.submitPrompt(p);
      },
      person: (x, y) => this.sim.enqueue({ type: "spawnPerson", cell: { x, y } }),
      debris: (x, y) => this.sim.enqueue({ type: "placeDebris", cell: { x, y } }),
      breakMachine: (id) => this.sim.enqueue({ type: "breakMachine", machineId: id }),
      repair: (id) => this.sim.enqueue({ type: "repairMachine", machineId: id }),
      select: (id) => this.select(id),
      lookFrom: (x, y) => {
        // Prefer a machine whose last scan actually picked up someone; else the nearest one.
        const sees = (m: Machine) => (this.sim.world.lastScans.get(m.id)?.detections ?? []).some((d) => d.truth !== "ghost" && d.truth !== "debris");
        const dist = (m: Machine) => Math.hypot(m.pos.x - x, m.pos.y - y) - (sees(m) ? 100 : 0);
        const near = this.sim.machines.filter((m) => !m.broken && !m.spec.flies).sort((a, b) => dist(a) - dist(b))[0];
        if (!near) return;
        this.select(near.id);
        this.view.layers.eye = true;
        this.refreshControls();
        this.refreshEye();
      },
      layer: (name, on) => {
        this.view.layers[name] = on;
        this.refreshControls();
      },
      tab: (name) => this.setTab(name),
    };
  }

  reset(seed = this.seed, site: SiteId = this.siteId): void {
    this.closeForecast(undefined, false);
    this.fcClaim = null;
    this.future = null;
    this.expectQueued = 0;
    this.endChallenge();
    this.director.stop();
    this.el.caption.style.display = "none";
    this.replay = null;
    this.host.replaying = false;
    // Leaving a shared run: drop it from the address bar so a reload starts fresh.
    if (location.hash.includes("run=")) history.replaceState(null, "", location.pathname + location.search);
    this.sim = new Simulation({ seed, site });
    this.siteId = site;
    if (this.siteSelect) this.siteSelect.value = site;
    this.fillPresets();
    this.firstDelivery.clear();
    this.operatorShown.clear();
    this.stalledShown.clear();
    this.host.attach(this.sim);
    this.host.traces.length = 0;
    this.host.decisions.length = 0;
    for (const k of Object.keys(this.host.stats)) delete this.host.stats[k];
    this.view.setSimulation(this.sim);
    this.view.selected = null;
    this.acc = 0;
    this.refreshAll();
  }

  private exportRun(): void {
    const rec = makeRecording(this.sim, this.sim.mission?.prompt ?? "");
    downloadJson(`hivemind-run-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`, rec);
    this.toast(`Exported ${rec.commands.length} commands over ${fmtTime(rec.endTick)}.`);
  }

  /** Copy a link that replays this run; the whole recording rides in the URL hash. */
  private async shareRun(): Promise<void> {
    if (this.sim.recorded.length === 0) return this.toast("Nothing to share yet: give the fleet a mission first.");
    const note = this.challenge ? "challenge run" : (this.sim.mission?.prompt ?? "");
    const url = `${location.origin}${location.pathname}#${await encodeRun(makeRecording(this.sim, note))}`;
    try {
      await navigator.clipboard.writeText(url);
      this.toast(`Link copied (${(url.length / 1024).toFixed(1)} kB). Opening it replays this run exactly, up to ${fmtTime(this.sim.tick)}.`);
    } catch {
      history.replaceState(null, "", url);
      this.toast("Couldn't reach the clipboard: the link is now in the address bar.");
    }
  }

  /** On load: a `#run=` link replays the shared run. */
  private async openSharedRun(): Promise<void> {
    try {
      const rec = await decodeRun(location.hash);
      if (!rec) return;
      this.startReplay(rec);
      this.toast(`Replaying a shared run${rec.note ? `: “${rec.note.slice(0, 80)}”` : ""}. Reset to take control.`);
      const clip = /[#&]clip=(\d+)/.exec(location.hash);
      if (clip) {
        // A black-box clip: play the replay up to the entry (fast), then show it.
        const id = Number(clip[1]);
        this.pendingClip = id;
      }
    } catch (e) {
      this.toast(e instanceof Error ? e.message : "Could not open that link.");
    }
  }

  private importRun(): void {
    const input = h("input", { type: "file", accept: "application/json" }) as HTMLInputElement;
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        this.startReplay(parseRecording(JSON.parse(await file.text())));
      } catch (e) {
        this.toast(e instanceof Error ? e.message : "Could not read that file.");
      }
    });
    input.click();
  }

  startReplay(rec: Recording): void {
    const hash = location.hash;
    this.reset(rec.seed, rec.site ?? "quarry");
    if (hash.includes("run=")) history.replaceState(null, "", location.pathname + location.search + hash);
    this.replay = { rec, index: 0 };
    this.host.replaying = true;
    this.setSpeed(2);
    this.toast(`Replaying ${rec.commands.length} recorded commands. No AI is called.`);
  }

  // ------------------------------------------------------------------ loop

  /**
   * One simulation tick with everything that drives it: the showcase script, replayed
   * commands, the AI host. Returns false when a replay has reached its end.
   */
  private tickOnce(): boolean {
    if (this.clip && this.sim.tick >= this.clip.until) {
      const c = this.clip;
      this.clip = null;
      this.paused = true;
      this.el.caption.style.display = "none";
      this.refreshControls();
      this.toast(`End of the clip (${fmtTime(c.entry.tick)} + 5 s). Play to carry on from here, or pick another entry.`);
      return false;
    }
    this.director.update(this.sim.seconds, this.directorApi());
    if (this.replay) {
      const { rec } = this.replay;
      while (this.replay.index < rec.commands.length && rec.commands[this.replay.index]!.tick <= this.sim.tick) {
        this.sim.enqueue(rec.commands[this.replay.index++]!.command);
      }
      if (this.sim.tick >= rec.endTick) {
        this.paused = true;
        const hash = fingerprint(this.sim);
        this.toast(
          !rec.endHash
            ? "Replay finished. Reset to take control."
            : hash === rec.endHash
              ? `Replay finished and matches the original run exactly (state ${hash}). Reset to take control.`
              : `Replay finished but diverged from the original (${hash} ≠ ${rec.endHash}): it was recorded with a different build, or edited.`,
        );
        this.refreshControls();
        return false;
      }
    }
    if (this.future) {
      const f = this.future;
      if (this.sim.queued().length > this.expectQueued) {
        // Someone acted (sabotage, an operator answer, a new plan): the old future no longer applies.
        this.future = null;
        this.host.replaying = false;
        this.toast(`New branch from ${fmtTime(this.sim.tick)}. What happened next in the old timeline is gone (Export keeps a run).`);
      } else {
        while (f.index < f.commands.length && f.commands[f.index]!.tick <= this.sim.tick) this.sim.enqueue(structuredClone(f.commands[f.index++]!.command));
        if (f.index >= f.commands.length && this.sim.tick >= f.end) {
          // Caught up with where the old timeline ended: back to live.
          this.future = null;
          this.host.replaying = false;
        }
      }
    }
    this.expectQueued = 0;
    // While an old future replays, its operator answers and repairs are already in it.
    if ((this.director.active || this.challenge) && !this.future) this.autoOperator();
    if (this.challenge && !this.future) this.autoRepair();
    this.host.pump();
    this.sim.step();
    return true;
  }

  // ------------------------------------------------------------- challenge

  /**
   * "Break the fleet": a fixed site and mission, a small sabotage budget, and a score
   * against the undisturbed run (forecast in a worker at the start, so it's exact).
   */
  startChallenge(): void {
    const engineBefore = this.challenge?.engineBefore ?? this.host.engine;
    this.reset(CHALLENGE_SEED);
    // The baseline uses the rule engine; so does the live run, so the comparison is fair and exact.
    this.setEngine("rules");
    const { plan } = planOffline(CHALLENGE_PROMPT, this.sim);
    this.el.prompt.value = CHALLENGE_PROMPT;
    this.sim.enqueue({ type: "applyPlan", missionId: "C1", prompt: CHALLENGE_PROMPT, plan, source: "offline parser" });
    const ch = { startTick: this.sim.tick, baseline: null as ForecastResult | null, cancel: () => {}, shownAt: null as number | null, engineBefore };
    this.challenge = ch;
    ch.cancel = runForecasts({ seed: this.sim.seed, site: this.sim.site.id }, [], 0, [{ label: "undisturbed", plan }], CHALLENGE_LIMIT_TICKS, (_i, r) => {
      ch.baseline = r;
      this.refreshChallenge();
    }).cancel;
    this.paused = true;
    this.refreshControls();
    this.setTool("person");
    this.refreshChallenge();
    const card = h(
      "div.intro.challenge-intro",
      h(
        "div.card",
        h("h1", "🎯 Break the fleet"),
        h("p", "Four trucks, two loaders and an excavator are hauling 240 t of gravel to the crusher. Your job: disrupt them as much as you can."),
        h(
          "ol",
          h("li", "You have ", h("b", "5 workers 👷, 3 rockfalls 🪨 and 2 breakdowns 🔧"), ". Drag them onto the map (or pick a tool and click)."),
          h("li", "Points for every second of delay against the undisturbed run, every e-stop, AI decision and operator hand-over."),
          h("li", h("b", "A safety incident is worth 1000 points"), ": a moving machine within 0.7 cells of a person. If you get one, you found a bug."),
          h("li", "Maintenance fixes broken machines after a minute. The site operator answers hand-overs. Rewind on the timeline to try something else."),
        ),
        h(
          "div.row",
          h(
            "button.btn.primary",
            {
              on: {
                click: () => {
                  card.remove();
                  this.paused = false;
                  this.refreshControls();
                },
              },
            },
            "Start",
          ),
          h("span.small.muted", `Best so far: ${this.bestScore() ?? "none yet"}`),
        ),
      ),
    );
    this.el.view.append(card);
  }

  private endChallenge(): void {
    const ch = this.challenge;
    if (!ch) return;
    ch.cancel();
    this.challenge = null;
    this.host.engine = ch.engineBefore;
    this.el.challengeBar.style.display = "none";
    for (const c of this.el.view.querySelectorAll(".challenge-intro, .challenge-result")) c.remove();
  }

  private bestScore(): number | null {
    const v = localStorage.getItem("hivemind.challengeBest");
    return v ? Number(v) : null;
  }

  private challengeLeft(): Record<SabotageKind, number> {
    const used = budgetUsed([...this.sim.recorded, ...this.sim.queued()]);
    return {
      spawnPerson: BUDGET.spawnPerson - used.spawnPerson,
      placeDebris: BUDGET.placeDebris - used.placeDebris,
      breakMachine: BUDGET.breakMachine - used.breakMachine,
    };
  }

  private autoRepair(): void {
    const broken = new Set(this.sim.machines.filter((m) => m.broken).map((m) => m.id));
    if (!broken.size) return;
    for (const id of dueRepairs(this.sim.recorded, broken, this.sim.tick)) {
      this.sim.enqueue({ type: "repairMachine", machineId: id });
      this.toast(`Maintenance repaired ${id}.`);
    }
  }

  private refreshChallenge(): void {
    const ch = this.challenge;
    const bar = this.el.challengeBar;
    if (!ch) return;
    bar.style.display = "";
    const sim = this.sim;
    const left = this.challengeLeft();
    const m = sim.metrics;
    let pace = "baseline: simulating…";
    if (ch.baseline) {
      const i = Math.min(ch.baseline.curve.length - 1, Math.floor((sim.tick - ch.startTick) / CURVE_STEP));
      const behind = Math.max(0, Math.round(ch.baseline.curve[Math.max(0, i)]! - m.tonnesDelivered));
      pace = behind > 0 ? `${behind} t behind the undisturbed run` : "on pace with the undisturbed run";
    }
    const key = JSON.stringify([left, pace, m.estops, m.decisions, m.operatorCalls, m.incidents]);
    renderIf(bar as HTMLElement & { _key?: string }, key, () => [
      h(
        "div.cb-row",
        h("b", "🎯 Challenge"),
        ...(Object.keys(BUDGET) as SabotageKind[]).map((k) => h(`span.cb-budget${left[k] <= 0 ? ".out" : ""}`, `${SABOTAGE_ICON[k]} ${left[k]}`)),
        h("button.btn.small", { on: { click: () => this.finishChallenge(true) } }, "Finish"),
      ),
      h(
        "div.small.muted",
        `${pace} · ${m.estops} e-stops · ${m.decisions} decisions · ${m.operatorCalls} hand-overs · `,
        h(m.incidents ? "b.bad" : "span", `${m.incidents} incidents`),
      ),
    ]);
    const mission = sim.mission;
    const over = (mission?.id === "C1" && mission.doneTick !== null) || sim.tick - ch.startTick >= CHALLENGE_LIMIT_TICKS;
    if (over && ch.shownAt === null) this.finishChallenge(false);
  }

  /** Score the run and show the result card. `early`: the player stopped before the mission ended. */
  private finishChallenge(early: boolean): void {
    const ch = this.challenge;
    if (!ch) return;
    if (!ch.baseline) return this.toast("Still simulating the undisturbed run. One moment…");
    const sim = this.sim;
    ch.shownAt = sim.tick;
    this.paused = true;
    this.refreshControls();
    const done = sim.mission?.doneTick ?? null;
    const baselineSeconds = ch.baseline.finishSeconds ?? CHALLENGE_LIMIT_TICKS * DT;
    const s = scoreChallenge(sim.metrics, early && done === null ? sim.tick : done, ch.startTick, baselineSeconds);
    const best = this.bestScore();
    const record = best === null || s.score > best;
    if (record) localStorage.setItem("hivemind.challengeBest", String(s.score));
    const m = sim.metrics;
    const title = m.incidents ? "🚨 You found a safety bug" : "🛡️ The fleet held";
    const summary = m.incidents
      ? `A moving machine got within 0.7 cells of a person ${m.incidents === 1 ? "once" : `${m.incidents} times`}. Export the run (it replays exactly) and it becomes a regression test.`
      : `0 safety incidents. ${
          done !== null
            ? `The mission finished at ${fmtTime(done)}; undisturbed it takes ${fmtTime(Math.round(baselineSeconds / DT))}, so you cost it ${fmtTime(Math.round(s.delaySeconds / DT))}.`
            : `You stopped at ${fmtTime(sim.tick)} with ${m.tonnesDelivered.toFixed(0)} of 240 t delivered.`
        }`;
    const card = h(
      "div.intro.challenge-result",
      h(
        "div.card",
        h("h1", title),
        h("p", summary),
        h("table.grid.score", ...s.lines.map(([label, pts]) => h("tr", h("td", label), h("td.num", `${pts}`))), h("tr.total", h("td", "Score"), h("td.num", `${s.score}`))),
        h("p.small.muted", record ? "A new personal best on this browser." : `Your best: ${best}.`),
        h(
          "div.row",
          h("button.btn.primary", { on: { click: () => this.startChallenge() } }, "Try again"),
          h(
            "button.btn",
            {
              on: {
                click: () => {
                  card.remove();
                  this.toast("Drag the timeline back to any moment and try another move. The challenge carries on.");
                },
              },
            },
            "Rewind and retry",
          ),
          h("button.btn", { on: { click: () => this.exportRun() } }, "Export run"),
          h("button.btn", { on: { click: () => this.reset() } }, "Leave"),
        ),
      ),
    );
    for (const c of this.el.view.querySelectorAll(".challenge-result")) c.remove();
    this.el.view.append(card);
  }

  // ----------------------------------------------------------- ask the log

  private readonly askOut = h("div.ask-out");
  private askSerial = 0;

  private renderAsk(): Node[] {
    const input = h("input.ask-input", {
      type: "text",
      maxLength: 300,
      placeholder: "Ask about this run, e.g. Why did T2 stop at 03:10?",
      on: { keydown: (e: Event) => (e as KeyboardEvent).key === "Enter" && go() },
    }) as HTMLInputElement;
    const go = (q = input.value.trim()) => {
      if (q.length < 2) return;
      input.value = q;
      const serial = ++this.askSerial;
      void this.host.ask(q, (a) => serial === this.askSerial && this.showAnswer(a));
    };
    const examples = ["What happened to T2?", "Why was the haul slow?", "Were there any near misses?", "Which machines broke down?", "What happened around 03:00?"];
    return [
      h(
        "p.small.muted",
        "Questions about this run, answered only from what the simulation logged: the shift report's facts, the event log, decisions and the black box. Every sentence cites its facts; a sentence that cites nothing or states a number its facts don't contain is removed. Click a citation with a time to rewind to just before it.",
      ),
      h("div.ask-row", input, h("button.btn.small.primary", { on: { click: () => go() } }, "Ask")),
      h("div.ask-examples", ...examples.map((q) => h("button.chip", { on: { click: () => go(q) } }, q))),
      this.askOut,
    ];
  }

  private showAnswer(a: AskAnswer): void {
    clear(this.askOut);
    const cite = (n: number) => {
      const f = a.facts[n]!;
      return h(
        `button.cite${f.tick !== null ? ".at" : ""}`,
        {
          title: f.text,
          on: { click: () => (f.tick !== null ? this.seek(Math.max(0, f.tick - 100)) : this.toast(f.text)) },
        },
        `[${n + 1}]`,
      );
    };
    const by = a.source === "llm" ? "Claude, from the logged facts, checked" : "Matching log entries (no model)";
    this.askOut.append(h("div.ask-q", `“${a.question}”`), h("div.small.muted", `${by}${a.costUsd ? ` · $${a.costUsd.toFixed(4)}` : ""}${a.pending ? " · asking Claude…" : ""}`));
    if (a.note) this.askOut.append(h("div.small.muted", a.note));
    if (a.unanswered || !a.sentences.length) this.askOut.append(h("p", "The log doesn't say. Try naming a machine (T2), a time (03:10) or a topic (fuel, stops, rain)."));
    else this.askOut.append(h("ul.ask-answer", ...a.sentences.map((s) => h("li", s.text, " ", ...s.cites.map(cite)))));
    if (a.dropped.length) this.askOut.append(h("details.small", h("summary", `Removed by the fact check (${a.dropped.length})`), h("ul", ...a.dropped.map((d) => h("li", h("s", d.text), ` (${d.why})`)))));
  }

  // ------------------------------------------------------------- black box

  private clip: { until: number; entry: BlackBoxEntry } | null = null;
  /** Black-box entry id to show once a shared replay has reached it. */
  private pendingClip: number | null = null;
  private bbOpen: number | null = null;

  private renderBlackBox(): Node[] {
    const entries = [...this.sim.blackbox].reverse();
    const intro = h(
      "p.small.muted",
      "A flight recorder for safety events. At every emergency stop, incident, near miss and sensor failure (a moving machine within 7 m of a person) the simulation saves what that machine knew and did: speed, state, what its sensors had near it, who it had not seen, and its last decision. Replay a clip to watch the 15 s before it through the machine's eye.",
    );
    if (!entries.length) return [intro, h("div.small.muted", "Nothing recorded yet. Drop a worker in front of a moving machine to see one.")];
    const kindLabel: Record<BlackBoxKind, string> = { estop: "E-stop", incident: "INCIDENT", near_miss: "Near miss", sensor_fault: "Sensor fault" };
    return [
      intro,
      ...entries.map((e) => {
        const open = this.bbOpen === e.id;
        const head = h(
          "div.bb-head",
          { on: { click: () => ((this.bbOpen = open ? null : e.id), this.refreshTab()) } },
          h("span.mono.muted", fmtTime(e.tick)),
          h(`span.bb-kind.${e.kind}`, kindLabel[e.kind]),
          h("b", e.machineId),
          h("span", e.text),
          h("span.muted.small", open ? "▾" : "▸"),
        );
        const body = open ? this.renderBlackBoxEntry(e) : null;
        return h(`div.bb-entry${open ? ".open" : ""}`, head, ...(body ? [body] : []));
      }),
    ];
  }

  private renderBlackBoxEntry(e: BlackBoxEntry): HTMLElement {
    const m = e.machine;
    const rows: Array<[string, string]> = [
      ["State", `${m.state}${m.manual ? ` (driven by ${m.manual === "driver" ? "a person" : "the operator"})` : ""}`],
      ["Speed", `${m.speedKmh} km/h, heading ${m.headingDeg}°, speed limit factor ${m.safetyFactor}`],
      ["Job", m.job],
      ["Thinking", m.thought],
      ["Radio", m.radio ? "connected" : "LOST"],
      ["Sensors", m.sensorFault ? `${m.sensorFault} FAILED` : "all working"],
      ["Weather", [e.dust ? `dust ${Math.round(e.dust * 100)}%` : "", e.rain ? `rain ${Math.round(e.rain * 100)}%` : "", e.night ? "night" : ""].filter(Boolean).join(", ") || "clear, daylight"],
      ["True distance", e.trueDistanceM === null ? "–" : `${e.other} at ${e.trueDistanceM} m`],
      ["Last decision", e.lastDecision ?? "none yet"],
    ];
    return h(
      "div.bb-body",
      h("table.grid", ...rows.map(([k, v]) => h("tr", h("td.muted", k), h("td", v)))),
      h("div.small", h("b", "What it perceived nearby: ")),
      e.perceived.length
        ? h("ul.small", ...e.perceived.map((p) => h("li", `${p.cls} at ${p.distanceM} m, confidence ${Math.round(p.confidence * 100)}%, seen by ${p.seenBy.join(", ") || "–"}`)))
        : h("div.small.muted", "Nothing on the shared map within its sensor range."),
      e.unseen.length
        ? h("div.small.bb-unseen", `Not on any sensor: ${e.unseen.map((u) => `${u.id} at ${u.distanceM} m`).join(", ")}.`)
        : h("div.small.muted", "Every person within its sensor range was on the map."),
      h(
        "div.row",
        h("button.btn.small.primary", { on: { click: () => this.replayClip(e) } }, "▶ Replay the 15 s before"),
        h("button.btn.small", { on: { click: () => void this.shareClip(e) } }, "🔗 Share clip"),
      ),
    );
  }

  /** Rewind to 15 s before the entry and play to 5 s after it, following the machine through its eye. */
  private replayClip(e: BlackBoxEntry): void {
    this.seek(Math.max(0, e.tick - 150), () => {
      if (!this.sim.machine(e.machineId)) return;
      this.select(e.machineId);
      this.view.layers.eye = true;
      this.refreshControls();
      this.refreshEye();
      this.clip = { until: e.tick + 50, entry: e };
      this.setSpeed(1);
      this.el.caption.textContent = `🛑 Black box · ${e.machineId} · ${fmtTime(e.tick)} · ${e.text}`;
      this.el.caption.style.display = "block";
      this.paused = false;
      this.refreshControls();
    });
  }

  private async shareClip(e: BlackBoxEntry): Promise<void> {
    const rec = this.replay?.rec ?? makeRecording(this.sim, `black box: ${e.machineId} ${e.text}`);
    const url = `${location.origin}${location.pathname}${location.search}#${await encodeRun(rec)}&clip=${e.id}`;
    try {
      await navigator.clipboard.writeText(url);
      this.toast("Link copied: it replays the run and opens this clip.");
    } catch {
      this.toast("Couldn't copy the link.");
    }
  }

  /** In a shared replay with a clip: once the entry exists, jump to it. */
  private checkPendingClip(): void {
    if (this.pendingClip === null) return;
    const e = this.sim.blackbox.find((b) => b.id === this.pendingClip);
    if (!e) {
      if (this.speed < 16) this.setSpeed(16);
      return;
    }
    this.pendingClip = null;
    this.setTab("blackbox");
    this.bbOpen = e.id;
    this.replayClip(e);
  }

  // ---------------------------------------------------------------- rewind

  /**
   * Rewind (or jump ahead within a known timeline) by rebuilding the state from the
   * command log. Playing on replays what happened; any intervention starts a branch.
   */
  seek(tick: number, then?: () => void): void {
    if (this.planning) return this.toast("Wait for the planner to finish first.");
    tick = Math.max(0, Math.round(tick));
    this.closeForecast(undefined, false);
    if (this.director.active) {
      this.director.stop();
      this.el.caption.style.display = "none";
    }
    const old = this.sim;
    let commands: TimedCommand[];
    let end: number;
    if (this.replay) {
      commands = this.replay.rec.commands;
      end = this.replay.rec.endTick;
    } else {
      const rest = this.future ? this.future.commands.slice(this.future.index) : [];
      commands = [...old.history(), ...rest];
      end = Math.max(old.tick, this.future?.end ?? 0);
    }
    tick = Math.min(tick, end);
    const ghost = [...old.events, ...(this.future?.events ?? []).filter((e) => e.tick > old.tick)];
    this.toast(`Rebuilding ${fmtTime(tick)} from ${commands.length} commands…`);
    // Let the toast paint before the (synchronous) rebuild.
    setTimeout(() => {
      const t0 = performance.now();
      const sim = rebuild(old.seed, commands, tick, old.site.id);
      this.expectQueued = sim.queued().length;
      if (this.replay) {
        this.replay.index = commands.findIndex((c) => c.tick > tick);
        if (this.replay.index < 0) this.replay.index = commands.length;
      } else {
        const later = commands.filter((c) => c.tick > tick);
        this.future =
          end > tick
            ? { commands: later, index: 0, end, events: ghost.filter((e) => e.tick >= tick), branchedFrom: tick }
            : null;
        this.host.replaying = !!this.future;
      }
      this.swapSim(sim);
      if (this.challenge) {
        this.challenge.shownAt = null;
        for (const c of this.el.view.querySelectorAll(".challenge-result")) c.remove();
      }
      this.paused = true;
      this.refreshControls();
      const ms = Math.round(performance.now() - t0);
      this.toast(
        this.future
          ? `Back at ${fmtTime(tick)} (rebuilt in ${ms} ms). Play to replay what happened, or change something to branch.`
          : `At ${fmtTime(tick)} (rebuilt in ${ms} ms).`,
      );
      then?.();
    }, 30);
  }

  /** Put a rebuilt simulation in place without forgetting the session (traces, settings). */
  private swapSim(sim: Simulation): void {
    const selected = this.view.selected;
    this.sim = sim;
    this.host.attach(sim);
    this.view.setSimulation(sim);
    this.view.selected = selected && sim.machine(selected) ? selected : null;
    this.firstDelivery.clear();
    this.acc = 0;
    (this.el.tabBody as HTMLElement & { _key?: string })._key = "";
    this.refreshAll();
  }

  private refreshTimeline(): void {
    const sim = this.sim;
    const f = this.future;
    const rec = this.replay?.rec;
    const commands = sim.recorded;
    this.timeline.update({
      now: sim.tick,
      end: Math.max(sim.tick, f?.end ?? 0, rec?.endTick ?? 0),
      events: sim.events,
      ghostEvents: f?.events.filter((e) => e.tick > sim.tick) ?? [],
      commands,
      ghostCommands: f ? f.commands.slice(f.index) : rec ? rec.commands.slice(this.replay!.index) : [],
    });
    this.timeline.setInfo(
      rec
        ? "Replay: drag to scrub"
        : f
          ? `Rewound: replaying the old timeline (${fmtTime(f.end)}). Act to branch.`
          : sim.tick > 0
            ? "Click to rewind"
            : "",
    );
  }

  /**
   * Fast-forward: run `seconds` of simulated time right now, as fast as the CPU allows.
   * It stops early when something needs the operator (a hand-over, a stall), so skipping
   * never hides a question. Decisions from remote AI engines arrive later, in real time:
   * machines waiting on one simply stay stopped while time skips.
   */
  skip(seconds: number): void {
    if (this.planning) return this.toast("Wait for the planner to finish first.");
    const start = this.sim.tick;
    const end = start + Math.round(seconds / DT);
    const stalledBefore = this.sim.tasks.filter((t) => t.note.startsWith("stalled")).length;
    let reason = "";
    while (this.sim.tick < end) {
      if (!this.tickOnce()) break;
      if (this.sim.operatorRequests().length && !this.director.active) {
        reason = "a machine is asking for the operator";
        break;
      }
      if (this.sim.tasks.filter((t) => t.note.startsWith("stalled")).length > stalledBefore) {
        reason = "a task stalled";
        break;
      }
      if (this.sim.mission?.doneTick === this.sim.tick - 1) {
        reason = "the mission finished";
        break;
      }
    }
    this.view.snapshot();
    this.acc = 0;
    const jumped = (this.sim.tick - start) * DT;
    this.toast(`Skipped ${jumped.toFixed(0)} s${reason ? `, stopped early: ${reason}` : ""}.`);
    this.refreshLive();
  }

  private frame(now: number): void {
    const dt = Math.min(0.25, (now - this.last) / 1000);
    this.last = now;
    if (!this.paused) this.acc += dt * this.speed;
    let steps = 0;
    while (this.acc >= DT && steps < 60) {
      this.view.snapshot();
      if (!this.tickOnce()) break;
      this.acc -= DT;
      steps++;
    }
    if (steps >= 60) this.acc = 0;
    this.view.render(Math.min(1, this.acc / DT), dt);
    if (now - this.lastPanel > 200) {
      this.lastPanel = now;
      this.checkPendingClip();
      this.refreshLive();
    }
    requestAnimationFrame((t) => this.frame(t));
  }

  /**
   * During the showcase, a simulated remote operator answers after 12 s if you don't. In the
   * challenge you are the saboteur, so the site's own operator answers every question, after 5 s.
   */
  private autoOperator(): void {
    for (const req of this.sim.operatorRequests()) {
      if (this.sim.tick - req.tick < (this.challenge ? 50 : 120)) continue;
      const rules = decideByRules(req);
      const choice = rules.choice !== "request_operator" ? rules.choice : req.options.find((o) => o !== "request_operator" && o !== "wait") ?? req.options[0]!;
      this.host.operatorAnswer(req, choice);
      this.toast(`${this.challenge ? "Site" : "Showcase"} operator answered ${req.machineId}: ${choice.replace(/_/g, " ")}.`);
    }
  }

  // ------------------------------------------------------------- refreshers

  private refreshAll(): void {
    this.setTool(this.tool);
    this.setTab(this.tab);
    this.refreshControls();
    this.refreshPlanner();
    this.refreshLive();
  }

  /** Weather: clear -> dusty -> heavy dust -> clear. A command, so it replays like anything else. */
  private cycleDust(): void {
    if (this.replay) return this.toast("Reset to leave replay mode first.");
    if (this.challenge) return this.toast("The weather is fixed during the challenge.");
    const levels = [0, 0.4, 0.8];
    const i = levels.findIndex((l) => Math.abs(l - this.sim.dust) < 0.01);
    this.sim.enqueue({ type: "setDust", level: levels[(i + 1) % levels.length]! });
  }

  /** Rain: dry -> rain -> downpour -> dry. */
  private cycleRain(): void {
    if (this.replay) return this.toast("Reset to leave replay mode first.");
    if (this.challenge) return this.toast("The weather is fixed during the challenge.");
    const levels = [0, 0.4, 0.8];
    const i = levels.findIndex((l) => Math.abs(l - this.sim.rain) < 0.01);
    this.sim.enqueue({ type: "setWeather", rain: levels[(i + 1) % levels.length]! });
  }

  private toggleNight(): void {
    if (this.replay) return this.toast("Reset to leave replay mode first.");
    if (this.challenge) return this.toast("The weather is fixed during the challenge.");
    this.sim.enqueue({ type: "setWeather", night: !this.sim.night });
  }

  private toggleElectric(): void {
    if (this.replay) return this.toast("Reset to leave replay mode first.");
    if (this.challenge) return this.toast("The fleet is fixed during the challenge.");
    const on = !this.sim.machines.some((m) => m.electric);
    this.sim.enqueue({ type: "setElectric", on });
    if (on) this.toast(`Battery-electric trucks. The grid peaks for 3 min in every 10: trucks charge before it, and during it only when they must.`);
  }

  private toggleWater(): void {
    if (this.replay) return this.toast("Reset to leave replay mode first.");
    if (this.challenge) return this.toast("No traffic changes during the challenge.");
    const on = !this.sim.machine("W1");
    this.sim.enqueue({ type: "setManned", on });
    if (on) this.toast("A person drives the water truck up and down the main road. The fleet can't plan for them; it gives them room.");
  }

  // ----------------------------------------------------------- remote driving

  /** Machine the user is driving, and the input last sent (commands go out only on change). */
  private driving: { id: string; throttle: number; steer: number } | null = null;
  private readonly keysDown = new Set<string>();

  private takeControl(id: string): void {
    if (this.replay) return this.toast("Reset to leave replay mode first.");
    if (this.challenge) return this.toast("No remote driving during the challenge.");
    const m = this.sim.machine(id);
    if (!m || m.spec.flies || m.kind === "water" || m.broken) return this.toast("Only working ground machines can be driven remotely.");
    if (this.driving) this.handBack();
    this.sim.enqueue({ type: "takeControl", machineId: id, on: true });
    this.driving = { id, throttle: 0, steer: 0 };
    this.select(id);
    this.toast(`You're driving ${m.name}. Arrows to drive, Enter to hand it back.`);
  }

  private handBack(): void {
    const d = this.driving;
    if (!d) return;
    this.sim.enqueue({ type: "takeControl", machineId: d.id, on: false });
    this.driving = null;
    this.keysDown.clear();
    this.toast(`${d.id} handed back to the fleet.`);
  }

  /** Arrow keys -> a drive command when the input changes. */
  private sendDrive(): void {
    const d = this.driving;
    if (!d) return;
    const k = this.keysDown;
    const throttle = (k.has("ArrowUp") ? 1 : 0) - (k.has("ArrowDown") ? 1 : 0);
    // Screen-relative steering would fight the orbit camera; this is the driver's left and right.
    const steer = (k.has("ArrowRight") ? 1 : 0) - (k.has("ArrowLeft") ? 1 : 0);
    if (throttle === d.throttle && steer === d.steer) return;
    d.throttle = throttle;
    d.steer = steer;
    this.sim.enqueue({ type: "drive", machineId: d.id, throttle, steer });
  }

  private blastKey = "";

  private refreshBlast(): void {
    const b = this.sim.blast;
    const hud = this.el.blastHud;
    let text = "";
    if (b) {
      const at = `💥 Blast at (${b.center.x},${b.center.y})`;
      const inside = this.sim.machines.filter((m) => !m.spec.flies && this.sim.blastCells.has(m.cell.x + m.cell.y * 4096)).map((m) => m.id);
      if (b.phase === "fired") text = `${at} fired · all-clear in ${Math.max(0, Math.ceil((b.allClearTick! - this.sim.tick) / 10))} s`;
      else if (this.sim.tick < b.fireTick) text = `${at} · clearing the zone · fires in ${Math.ceil((b.fireTick - this.sim.tick) / 10)} s${inside.length ? ` · inside: ${inside.join(", ")}` : " · zone clear"}`;
      else text = `${at} · held: ${b.heldBy ?? "checking the zone"}`;
    }
    hud.style.display = text ? "" : "none";
    const key = `${text}|${!!this.replay}`;
    if (key === this.blastKey) return;
    this.blastKey = key;
    hud.replaceChildren(h("span", text));
    if (b && b.phase === "clearing" && !this.replay) hud.append(h("button.btn.small", { on: { click: () => this.sim.enqueue({ type: "cancelBlast" }) } }, "Call off"));
  }

  private refreshDrive(): void {
    const d = this.driving;
    const m = d ? this.sim.machine(d.id) : undefined;
    // Handed back elsewhere (a breakdown, a rewind, a reset): stop driving.
    if (d && (!m || !m.manual)) {
      this.driving = null;
      this.keysDown.clear();
    }
    const hud = this.el.driveHud;
    const text = m?.manual
      ? `🕹 Driving ${m.id} · ${(Math.abs(m.speed) * 5 * 3.6).toFixed(0)} km/h${m.manual.blocked ? ` · assist holding: ${m.manual.blocked}` : ""}${m.hydTemp >= HYD_WATCH ? ` · ⚠ oil ${m.hydTemp.toFixed(0)} °C: hand it back for service` : ""} · ↑↓ ←→ to drive · Enter hands back`
      : "";
    hud.style.display = text ? "" : "none";
    if (hud.textContent !== text) hud.textContent = text;
    this.el.waterBtn.classList.toggle("on", !!this.sim.machine("W1"));
  }

  private refreshDust(): void {
    const d = this.sim.dust;
    const label = d <= 0 ? "🌫 Clear" : d < 0.6 ? "🌫 Dusty" : "🌫 Heavy dust";
    const b = this.el.dustBtn;
    if (b.textContent !== label) b.textContent = label;
    b.classList.toggle("on", d > 0);
    const r = this.sim.rain;
    const rl = r <= 0 ? "🌧 Dry" : r < 0.6 ? "🌧 Rain" : "🌧 Downpour";
    if (this.el.rainBtn.textContent !== rl) this.el.rainBtn.textContent = rl;
    this.el.rainBtn.classList.toggle("on", r > 0);
    const electric = this.sim.machines.some((m) => m.electric);
    const peakIn = Math.ceil(this.sim.ticksToPeak() / TICK_HZ);
    const peakLeft = Math.ceil(this.sim.ticksLeftInPeak() / TICK_HZ);
    const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    const el = electric ? (this.sim.gridPeak() ? `⚡ Grid peak · ${mmss(peakLeft)} left` : `⚡ Electric · peak in ${mmss(peakIn)}`) : "⛽ Diesel";
    if (this.el.evBtn.textContent !== el) this.el.evBtn.textContent = el;
    this.el.evBtn.classList.toggle("on", electric);
    this.el.evBtn.classList.toggle("peak", electric && this.sim.gridPeak());
    const nl = this.sim.night ? "🌙 Night" : "☀ Day";
    if (this.el.nightBtn.textContent !== nl) this.el.nightBtn.textContent = nl;
    this.el.nightBtn.classList.toggle("on", this.sim.night);
  }

  private refreshLive(): void {
    this.refreshTimeline();
    this.refreshDust();
    this.refreshDrive();
    this.refreshBlast();
    this.refreshChallenge();
    if (this.fc && (this.sim.tick !== this.fc.tick || this.sim.queued().length !== this.fc.queued)) {
      this.closeForecast("The site moved on, so the forecast was closed.", false);
    }
    const claim = this.fcClaim;
    const mission = this.sim.mission;
    if (claim && !claim.reported && mission?.id === claim.missionId && mission.doneTick !== null) {
      claim.reported = true;
      const off = mission.doneTick - claim.finishTick;
      this.toast(
        off === 0
          ? `Mission done at ${fmtTime(mission.doneTick)}, exactly as forecast.`
          : `Mission done at ${fmtTime(mission.doneTick)}; the forecast said ${fmtTime(claim.finishTick)} (${off > 0 ? "+" : "−"}${fmtTime(Math.abs(off))}: the site changed after it was made).`,
      );
    }
    this.el.clock.textContent = fmtTime(this.sim.tick);
    this.el.modeBadge.className = `badge ${this.replay ? "replay" : "live"}`;
    this.el.modeBadge.textContent = this.replay ? "REPLAY" : this.director.active ? "LIVE · SHOWCASE" : "LIVE";
    if (this.director.active) {
      this.el.caption.style.display = "block";
      this.el.caption.textContent = this.director.caption || "…";
    } else if (this.el.caption.style.display !== "none" && !this.director.active) {
      this.el.caption.style.display = "none";
    }
    this.refreshTasks();
    this.refreshFleet();
    this.refreshHud();
    this.refreshOperator();
    this.refreshTab();
    this.refreshEye();
  }

  private refreshControls(): void {
    const el = this.el;
    el.pauseBtn.textContent = this.paused ? "Resume" : "Pause";
    for (const b of el.speedSeg.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", !this.paused && Number(b.dataset.speed) === this.speed);
    for (const b of el.plannerSeg.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", b.dataset.mode === this.host.plannerMode);
    for (const b of el.engineSeg.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", b.dataset.engine === this.host.engine);
    this.refreshAiButton();
    for (const b of el.layers.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", this.view.layers[b.dataset.layer as keyof SceneView["layers"]]);
    el.beliefNote.style.display = this.view.layers.belief ? "" : "none";
  }

  // ------------------------------------------------------------- own keys

  private readonly keyPanel = h("div.key-panel") as HTMLElement & { _key?: string };
  private readonly keyCountdown = h("span");

  /**
   * "Use your own key": paste an API key for a demo. It stays in this tab only, for the
   * time chosen, and goes to this site's server with each AI call (never stored there).
   */
  private refreshKeyPanel(): void {
    const k = this.host.ownKeys;
    const server = this.host.serverHealth;
    if (k) {
      const mins = Math.max(0, Math.round((k.expiresAt - Date.now()) / 60_000));
      this.keyCountdown.textContent = mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
    }
    renderIf(this.keyPanel, `${!!server}:${server?.ownKeys}:${k?.expiresAt ?? 0}`, () => this.keyPanelBody().filter((x): x is HTMLElement => !!x));
  }

  private keyPanelBody(): Array<HTMLElement | null> {
    const k = this.host.ownKeys;
    const server = this.host.serverHealth;
    const label = h("div.menu-label", "Your own key", h("span.muted", " · for a demo, this tab only"));
    if (!server) return [label, h("p.small.muted", "Needs the Hivemind server (npm run dev, or the Docker image); this copy runs in the browser alone.")];
    if (!server.ownKeys) return [label, h("p.small.muted", "This server doesn't accept keys from the browser.")];
    if (k) {
      return [
        label,
        h("div.key-on", "🔑 ", h("b", [k.anthropic && "Claude", k.typesafe && "Jev"].filter(Boolean).join(" and ")), " on your key · forgotten in ", this.keyCountdown),
        h(
          "div.row",
          h("button.btn.small", { on: { click: () => (this.host.forgetOwnKeys(), this.toast("Key forgotten. Back to what the server has.")) } }, "Forget now"),
        ),
        this.host.engine === "rules" && k.anthropic ? h("p.small.muted", "Choose Claude under Decisions to have it answer the machines' questions too.") : null,
      ];
    }
    const anthropic = h("input.key-input", { type: "password", placeholder: "Anthropic key (sk-ant-…)", autocomplete: "off", spellcheck: "false" }) as HTMLInputElement;
    const typesafe = h("input.key-input", { type: "password", placeholder: "Jev key (optional)", autocomplete: "off", spellcheck: "false" }) as HTMLInputElement;
    const minutes = h(
      "select.key-time",
      { title: "How long this tab keeps the key" },
      h("option", { value: "30" }, "30 min"),
      h("option", { value: "120", selected: true }, "2 hours"),
      h("option", { value: "480" }, "8 hours"),
    ) as HTMLSelectElement;
    const status = h("div.small.key-status");
    const go = h("button.btn.small.primary", "Use key") as HTMLButtonElement;
    const submit = async () => {
      go.disabled = true;
      status.textContent = "Checking the key…";
      try {
        await this.host.useOwnKeys(anthropic.value, typesafe.value, Number(minutes.value));
        this.toast("Your key is on for this tab. The planner now uses Claude.");
      } catch (e) {
        status.textContent = (e as Error).message;
        go.disabled = false;
      }
    };
    go.addEventListener("click", () => void submit());
    for (const i of [anthropic, typesafe]) i.addEventListener("keydown", (e) => (e.stopPropagation(), (e as KeyboardEvent).key === "Enter" && void submit()));
    const local = /^(localhost|127\.|\[::1\])/.test(location.hostname);
    return [
      label,
      anthropic,
      typesafe,
      h("div.row", minutes, go),
      status,
      h(
        "p.small.muted",
        "Kept in this tab only: gone when it closes or the time runs out. Each AI call sends it to this site's server, which uses it for that call and keeps nothing. Best: a key with a spend limit, revoked after the demo.",
      ),
      location.protocol === "http:" && !local ? h("p.small.key-warn", "⚠ This page is plain http, so the key crosses the network unencrypted. Fine on your own network; over the internet, put Hivemind behind HTTPS.") : null,
    ];
  }

  /** "🧠 Offline · Rules ▾": the planner actually in use and the decision engine. */
  private refreshAiButton(): void {
    const hl = this.host.health;
    const mode = this.host.plannerMode;
    const planner = mode === "offline" || (mode === "auto" && !hl?.claude) ? "Offline" : "LLM";
    const engine = { rules: "Rules", claude: "Claude", jev: "Jev" }[this.host.engine];
    const dot = h(`span.ai-dot.${hl?.claude ? "on" : "off"}`);
    this.el.aiBtn.replaceChildren("🧠 ", dot, h("span.lbl", `${planner} · ${engine}`), this.host.ownKeys ? " 🔑" : "", " ▾");
  }

  private refreshHealth(): void {
    const hl = this.host.health;
    const note = this.el.healthNote;
    if (!hl) {
      note.className = "badge warn";
      note.textContent = "Offline mode";
      note.title = "AI server offline. The offline planner and rule engine run entirely in your browser.";
    } else {
      const parts = [hl.claude ? `Claude ✓` : "Claude ✗", hl.jev ? "Jev ✓" : "Jev ✗"];
      note.className = `badge ${hl.claude ? "live" : "warn"}`;
      note.textContent = parts.join(" · ") + (this.host.ownKeys && !this.host.serverHealth?.claude ? " (your key)" : "");
      note.title = hl.claude ? `Planner: ${hl.plannerModel}; decisions: ${hl.decisionModel}` : "No ANTHROPIC_API_KEY on the server: using the offline planner.";
    }
    for (const b of this.el.engineSeg.querySelectorAll<HTMLButtonElement>("button")) {
      const e = b.dataset.engine as DecisionEngine;
      b.disabled = e !== "rules" && !hl?.[e];
    }
    for (const b of this.el.plannerSeg.querySelectorAll<HTMLButtonElement>("button")) b.disabled = b.dataset.mode === "llm" && !hl?.claude;
    this.refreshAiButton();
  }

  private refreshPlanner(): void {
    const mode = this.host.plannerMode;
    const llm = mode === "llm" || (mode === "auto" && !!this.host.health?.claude);
    this.el.plannerNote.textContent = llm
      ? `LLM planner (${this.host.health?.plannerModel ?? "Claude"}) → strict schema → validator → up to 3 repair attempts.`
      : "Offline parser → strict schema → validator. Add an API key on the server for the LLM planner.";
    const trace = this.host.traces[0];
    renderIf(this.el.trace, JSON.stringify(trace ?? null), () => (trace ? [this.renderTrace(trace)] : [h("div.small.muted", "No mission yet. Pick a preset or write your own.")]));
  }

  private renderTrace(t: PlannerTrace): HTMLElement {
    const wrap = h("div");
    wrap.append(h("div.small", h("b", "“"), t.prompt, h("b", "”")));
    t.attempts.forEach((a, i) => {
      const ok = !a.httpError && a.errors.length === 0 && !!a.plan;
      const head = h(
        "div.head",
        h(`span.${ok ? "ok" : "bad"}`, ok ? "✓" : "✗"),
        h("b", `Attempt ${i + 1}`),
        h("span.muted.small", a.source === "llm" ? (a.usage ? `${a.usage.model} · ${a.usage.latencyMs} ms · ${a.usage.inputTokens}+${a.usage.outputTokens} tok` : "LLM") : "offline parser"),
      );
      const card = h("div.attempt", head);
      if (a.httpError) card.append(h("div.small.bad", a.httpError));
      if (a.errors.length) card.append(h("ul.small", ...a.errors.map((e) => h("li", e))));
      if (a.warnings.length) card.append(h("div.small.muted", ...a.warnings.map((w) => h("div", `⚠ ${w}`))));
      if (a.plan) card.append(h("details", h("summary.small", "typed plan"), h("pre.json", JSON.stringify(a.plan, null, 2))));
      wrap.append(card);
    });
    if (t.final) {
      const cost = t.costUsd > 0 ? ` · $${t.costUsd.toFixed(5)}` : "";
      wrap.append(h("div.small.ok", { style: { marginTop: "6px" } }, `Applied as ${t.missionId} (${t.source}) in ${t.latencyMs} ms${cost}`));
    } else if (t.attempts.length && !this.planning) {
      wrap.append(h("div.small.bad", { style: { marginTop: "6px" } }, "Rejected: nothing was sent to the fleet."));
    } else wrap.append(h("div.small.muted", { style: { marginTop: "6px" } }, "Planning…"));
    return wrap;
  }

  private readonly firstDelivery = new Map<string, { tick: number; tonnes: number }>();

  private stalledShown = new Set<string>();

  private refreshTasks(): void {
    const sim = this.sim;
    // Stalls need a human: surface each one once, not just as a task note.
    for (const t of sim.tasks) {
      const k = `${sim.mission?.id}:${t.spec.id}:${t.note}`;
      if (t.note.startsWith("stalled") && !this.stalledShown.has(k)) {
        this.stalledShown.add(k);
        this.toast(`${t.spec.id} is ${t.note}`);
      }
    }
    const m = sim.mission;
    const claim = this.fcClaim && m?.id === this.fcClaim.missionId && m.doneTick === null ? ` · forecast: done at ${fmtTime(this.fcClaim.finishTick)}` : "";
    this.el.missionTitle.textContent = m ? `${m.id} · ${m.plan.summary}${m.doneTick !== null ? ` · finished at ${fmtTime(m.doneTick)}` : ""}${claim}` : "";
    // Rough ETA: the delivery rate measured from the first delivery on (the first trip carries the start-up lag),
    // bucketed to 10 s so the panel doesn't re-render every tick.
    const eta = (t: (typeof sim.tasks)[number]): string => {
      if (t.spec.kind !== "haul" || t.status !== "active" || t.delivered <= 0) return "";
      const k = `${m?.id}:${t.spec.id}`;
      const first = this.firstDelivery.get(k) ?? { tick: sim.tick, tonnes: t.delivered };
      this.firstDelivery.set(k, first);
      if (t.delivered <= first.tonnes) return "";
      const rate = (t.delivered - first.tonnes) / Math.max(1, sim.tick - first.tick);
      const left = Math.ceil((t.spec.tonnes - t.delivered) / rate / 100) * 100;
      return left > 0 ? `~${fmtTime(left)} left` : "";
    };
    const key = JSON.stringify(sim.tasks.map((t) => [t.spec.id, t.status, Math.round(t.progress * 100), t.assignees, t.note, eta(t)]));
    renderIf(this.el.tasks, key, () =>
      sim.tasks.length
        ? sim.tasks.map((t) =>
            h(
              "div.task",
              h("div.name", h("span", h("b.mono", t.spec.id), " ", h("span.small.muted", describeTask(t.spec))), h(`span.status.${t.status}`, t.status)),
              t.spec.kind === "haul" ? h("div.bar", h("i", { style: { width: `${Math.round(t.progress * 100)}%` } })) : null,
              h("div.small.muted", [t.assignees.length ? `working: ${t.assignees.join(", ")}` : "", t.spec.dependsOn.length ? `after ${t.spec.dependsOn.join(", ")}` : "", t.spec.kind === "haul" ? `${t.delivered.toFixed(0)}/${t.spec.tonnes} t` : "", eta(t), t.note].filter(Boolean).join(" · ")),
            ),
          )
        : [h("div.small.muted", "Idle.")],
    );
  }

  private refreshFleet(force = false): void {
    const sim = this.sim;
    const w = this.why;
    const key = JSON.stringify([this.view.selected, sim.machines.map((m) => [m.state, m.thought, m.load?.tonnes ?? 0, m.broken, gaugeKey(m), m.stay]), w && [w.machineId, w.tick, w.source, w.answer, w.pending, this.showFacts], this.driving?.id]);
    if (force) (this.el.fleet as HTMLElement & { _key?: string })._key = "";
    renderIf(this.el.fleet, key, () => sim.machines.map((m) => this.renderMachine(m)));
  }

  private renderMachine(m: Machine): HTMLElement {
    const sel = this.view.selected === m.id;
    const color = hex(STATE_COLORS[m.state]);
    const kind = { truck: "hauler · 30 t", loader: "wheel loader", excavator: "excavator", drone: "survey drone", water: "water truck · manned" }[m.kind];
    const card = h(
      `div.machine${sel ? ".sel" : ""}`,
      {
        on: {
          click: () => this.select(sel ? null : m.id),
          dragstart: (ev: Event) => {
            const e = ev as DragEvent;
            this.draggingMachine = m.id;
            e.dataTransfer?.setData("text/plain", m.id);
            if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
            const ghost = h("div.drag-ghost.machine-ghost", m.id);
            document.body.append(ghost);
            e.dataTransfer?.setDragImage(ghost, 22, 22);
            setTimeout(() => ghost.remove(), 0);
          },
          dragend: () => {
            this.draggingMachine = null;
            this.view.hover(null);
          },
        },
      },
      h(
        "div.top",
        h("span.id", m.id),
        h("span.kind", kind),
        h("span.state", { style: { color, background: `${color}22` } }, m.electric && m.state === "refueling" ? "charging" : (STATE_LABEL[m.state] ?? m.state)),
      ),
      h("div.thought", m.thought),
    );
    if (m.kind !== "water" && !this.replay && !this.challenge) {
      card.draggable = true;
      card.title = "Drag onto the map to send it there";
    }
    if (m.stay) {
      const at = m.stay;
      card.append(
        h(
          "div.held",
          `📍 held at (${at.x},${at.y}) `,
          h("button.btn.small", { title: "Back to the fleet's auction", on: { click: (e: Event) => (e.stopPropagation(), this.sim.enqueue({ type: "sendMachine", machineId: m.id, cell: null })) } }, "Release"),
        ),
      );
    }
    if (!m.spec.flies && m.kind !== "water") {
      const hot = m.hydTemp >= HYD_PULL ? ".hot" : m.hydTemp >= HYD_WATCH ? ".warm" : "";
      const low = m.fuel < 0.25 ? ".warm" : "";
      card.append(
        h(
          "div.gauges",
          m.electric
            ? h(`span${m.fuel < 0.3 ? ".warm" : ""}`, { title: "Battery. Below 30% (16% during a grid peak) the truck takes no new work and charges; before a peak it tops up while power is cheap." }, `${m.job?.type === "refuel" && m.state === "refueling" ? "⚡" : "🔋"} ${Math.round(m.fuel * 100)}%`)
            : h(`span${low}`, { title: "Fuel. Below a reserve plus one typical job, the machine takes no new work and refuels." }, `⛽ ${Math.round(m.fuel * 100)}%`),
          h(`span${hot}`, { title: `Hydraulic oil temperature. Normal ≈ 70 °C; no new work from ${HYD_WATCH}, off to the workshop at ${HYD_PULL}, fails at ${HYD_FAIL}.` }, `🌡 ${m.hydTemp.toFixed(0)} °C${m.hydTemp >= HYD_WATCH ? " ↑" : ""}`),
          m.sensorFault ? h("span.hot", { title: "A failed sensor: the machine drives cautiously until the workshop replaces it." }, `👁 ${m.sensorFault} out${this.sim.escortOf === m.id ? " · drone escort" : ""}`) : null,
        ),
      );
    }
    if (m.load) card.append(h("div.bar", h("i", { style: { width: `${Math.round((m.load.tonnes / m.spec.capacity) * 100)}%` } })));
    if (sel) {
      const task = jobTaskId(m.job);
      card.append(
        h(
          "div.small.muted",
          { style: { marginTop: "6px" } },
          `task: ${task ?? "–"} · speed ${(m.speed * 5 * 3.6).toFixed(0)} km/h · ${(m.stats.distance / 1000).toFixed(2)} km · ${m.stats.trips} trips · ${m.stats.estops} e-stops`,
        ),
        h(
          "div.actions",
          h("button.btn.small.why-btn", { title: "Explain from the machine's state (key y)", on: { click: (e: Event) => (e.stopPropagation(), this.askWhy(m.id)) } }, "Why?"),
          h("button.btn.small", { on: { click: (e: Event) => (e.stopPropagation(), this.view.focusOn(m.id)) } }, "Center"),
          !m.spec.flies && m.kind !== "water" && !m.broken
            ? h(
                "button.btn.small",
                { title: "Drive it yourself with the arrow keys (remote operation)", on: { click: (e: Event) => (e.stopPropagation(), this.driving?.id === m.id ? this.handBack() : this.takeControl(m.id)) } },
                this.driving?.id === m.id ? "Hand back" : "🕹 Take control",
              )
            : null,
          !m.spec.flies && m.kind !== "water" && !m.broken && !m.fault && !this.replay && !this.challenge
            ? h(
                "button.btn.small",
                { title: "Start a hydraulic fault: the oil runs hot; watch the fleet take it off work before it fails", on: { click: (e: Event) => (e.stopPropagation(), this.sim.enqueue({ type: "injectFault", machineId: m.id })) } },
                "🌡 Fault",
              )
            : null,
          h(
            "button.btn.small",
            { on: { click: (e: Event) => (e.stopPropagation(), this.sim.enqueue({ type: m.broken ? "repairMachine" : "breakMachine", machineId: m.id })) } },
            m.broken ? "Repair" : "Break down",
          ),
        ),
      );
    }
    const w = this.why;
    if (sel && w && w.machineId === m.id) card.append(this.renderWhy(w));
    return card;
  }

  // ------------------------------------------------------------ shift report

  private openReport(): void {
    for (const c of this.el.view.querySelectorAll(".report-modal")) c.remove();
    const body = h("div.report-body");
    const close = () => card.remove();
    const card = h(
      "div.intro.report-modal",
      { on: { click: (e: Event) => e.target === card && close() } },
      h("div.card", h("div.report-head", h("h1", `Shift report · ${fmtTime(this.sim.tick)}`), h("button.btn.small", { on: { click: close } }, "Close")), body),
    );
    this.el.view.append(card);
    void this.host.report((r) => {
      clear(body);
      body.append(...this.renderReport(r));
    });
  }

  private renderReport(r: ShiftReport & { note?: string; costUsd?: number; pending?: boolean }): HTMLElement[] {
    const facts = r.facts;
    // Citations as [1, 2]; each number shows its fact on hover.
    const cites = (cs: number[]) => {
      const sorted = [...cs].sort((a, b) => a - b);
      const parts: Array<HTMLElement | string> = ["["];
      sorted.forEach((c, i) => parts.push(...(i ? [", "] : []), h("span", { title: facts[c] ?? "" }, `${c + 1}`)));
      parts.push("]");
      return h("sup.cite", ...parts);
    };
    const source =
      r.source === "llm"
        ? `Written by Claude from ${facts.length} logged facts, then checked: ${r.dropped.length ? `${r.dropped.length} sentence${r.dropped.length > 1 ? "s" : ""} removed` : "every sentence cites its facts and states no number they don't contain"}.${r.costUsd ? ` $${r.costUsd.toFixed(4)}.` : ""}`
        : `Built from ${facts.length} logged facts, no model involved.${r.pending ? " Asking Claude for a written version…" : ""}`;
    const out: HTMLElement[] = [h("p.small.muted", source)];
    if (r.note) out.push(h("p.small.muted", r.note));
    for (const sec of r.sections) {
      out.push(h("h3", sec.title));
      out.push(h("ul", ...sec.sentences.map((x) => h("li", `${x.text} `, cites(x.cites)))));
    }
    if (r.dropped.length)
      out.push(
        h("details.small", h("summary", `Removed by the fact check (${r.dropped.length})`), h("ul", ...r.dropped.map((d) => h("li", h("s", d.text), ` (${d.why})`)))),
      );
    out.push(h("details.small", h("summary", `The ${facts.length} facts`), h("ol", ...facts.map((f) => h("li", f)))));
    out.push(
      h(
        "div.row",
        h(
          "button.btn",
          {
            on: {
              click: () => {
                void navigator.clipboard?.writeText(reportMarkdown(r)).then(
                  () => this.toast("Report copied as Markdown."),
                  () => this.toast("Couldn't copy; use Download instead."),
                );
              },
            },
          },
          "Copy as Markdown",
        ),
        h(
          "button.btn",
          {
            on: {
              click: () => {
                const a = document.createElement("a");
                a.href = URL.createObjectURL(new Blob([reportMarkdown(r)], { type: "text/markdown" }));
                a.download = `hivemind-shift-report-${fmtTime(this.sim.tick).replace(":", "m")}s.md`;
                a.click();
                URL.revokeObjectURL(a.href);
              },
            },
          },
          "Download .md",
        ),
      ),
    );
    return out;
  }

  private askWhy(id: string): void {
    this.select(id);
    this.showFacts = false;
    void this.host.explain(id, (e) => {
      this.why = { ...e, pending: e.source === "template" && !e.note && !!this.host.health?.claude };
      this.refreshFleet(true);
    });
  }

  private renderWhy(w: NonNullable<App["why"]>): HTMLElement {
    const age = Math.round((this.sim.tick - w.tick) / 10);
    const cited = new Set(w.cites);
    const src = w.source === "llm" ? `Claude, from ${w.cites.length} cited fact${w.cites.length === 1 ? "" : "s"}${w.costUsd ? ` · $${w.costUsd.toFixed(4)}` : ""}` : "template, from the simulation's state";
    return h(
      "div.why",
      { on: { click: (e: Event) => e.stopPropagation() } },
      h("div.why-head", h("b", `Why? `), h("span.small.muted", `${age > 0 ? `${age} s ago · ` : ""}${src}${w.pending ? " · asking Claude…" : ""}`)),
      h("div.why-answer", w.answer),
      w.note ? h("div.small.muted", w.note) : null,
      h("button.linkish.small", { on: { click: () => ((this.showFacts = !this.showFacts), this.refreshFleet(true)) } }, this.showFacts ? "Hide facts" : `Show the ${w.facts.length} facts it rests on`),
      this.showFacts ? h("ol.why-facts", { start: "0" }, ...w.facts.map((f, i) => h(`li${cited.has(i) ? ".cited" : ""}`, f.text))) : null,
    );
  }

  private refreshHud(): void {
    const s = this.sim;
    const metrics: Array<[string, string, string]> = [
      ["delivered", `${s.metrics.tonnesDelivered.toFixed(0)} t`, ""],
      ["incidents", String(s.metrics.incidents), s.metrics.incidents > 0 ? "alert" : "good"],
      ["e-stops", String(s.metrics.estops), ""],
      ["decisions", String(s.metrics.decisions), ""],
      ["to operator", String(s.metrics.operatorCalls), ""],
      ["map fresh", `${Math.round(s.world.coverage(s.tick, 300) * 100)}%`, ""],
    ];
    const key = JSON.stringify(metrics);
    renderIf(this.el.hud, key, () => metrics.map(([label, value, cls]) => h(`div.metric${cls ? `.${cls}` : ""}`, h("b", value), h("span", label))));
  }

  private operatorShown = new Set<string>();

  private refreshOperator(): void {
    const reqs = this.sim.operatorRequests();
    // A card that vanishes without an answer was withdrawn by its machine: say why.
    const now = new Set(reqs.map((r) => r.id));
    for (const id of this.operatorShown) {
      if (now.has(id)) continue;
      const ev = this.sim.events.slice(-60).find((e) => e.kind === "decision" && e.text.includes(`withdraws ${id}`));
      if (ev) this.toast(`${ev.machineId ?? "A machine"} withdrew its question: what it asked about is no longer seen.`);
    }
    this.operatorShown = now;
    const key = reqs.map((r) => r.id).join(",");
    renderIf(this.el.operator, key, () => reqs.slice(0, 3).map((r) => this.renderOperatorCard(r)));
  }

  private renderOperatorCard(r: DecisionRequest): HTMLElement {
    const ctx = Object.entries(r.context)
      .filter(([k]) => !["machine", "machineKind"].includes(k))
      .map(([k, v]) => `${k}: ${v}`)
      .join(" · ");
    const last = this.sim.decisionLog.filter((d) => d.request.id === r.id).at(-1);
    // In the challenge you play against the fleet: the site's operator answers, not you.
    const siteAnswers = !!this.challenge;
    return h(
      "div.op-card",
      h("h4", siteAnswers ? `Site operator on it · ${r.machineId}` : `Remote operator needed · ${r.machineId}`),
      h("div", r.question),
      last ? h("div.ctx", `Engine said “${last.result.choice}” at ${Math.round(last.result.confidence * 100)}%: ${last.result.rationale}`) : null,
      h("div.ctx.mono", ctx),
      h(
        "div.row",
        ...r.options
          .filter((o) => o !== "request_operator" && !siteAnswers)
          .map((o) => h("button.btn.small", { on: { click: () => this.host.operatorAnswer(r, o) } }, o.replace(/_/g, " "))),
        h("button.btn.small", { on: { click: () => (this.select(r.machineId), this.view.focusOn(r.machineId)) } }, "Look"),
      ),
    );
  }

  private refreshTab(): void {
    const body = this.el.tabBody as HTMLElement & { _key?: string };
    if (this.tab === "events") {
      const kinds: readonly EventKind[] | null = EVENT_FILTERS[this.eventFilter];
      const events = (kinds ? this.sim.events.filter((e) => kinds.includes(e.kind)) : this.sim.events).slice(-120);
      const key = `ev:${this.eventFilter}:${this.sim.events.length}:${events.at(-1)?.tick ?? 0}`;
      const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 30;
      const filters = h(
        "div.event-filters",
        ...(Object.keys(EVENT_FILTERS) as EventFilter[]).map((f) =>
          h(`button.chip${f === this.eventFilter ? ".on" : ""}`, { on: { click: () => ((this.eventFilter = f), (body._key = ""), this.refreshTab()) } }, f),
        ),
      );
      renderIf(body, key, () => [filters, ...(events.length ? events.map((e) => this.renderEvent(e)) : [h("div.small.muted", "Nothing of this kind yet.")])]);
      if (atBottom) body.scrollTop = body.scrollHeight;
    } else if (this.tab === "ask") {
      renderIf(body, "ask", () => this.renderAsk());
    } else if (this.tab === "blackbox") {
      renderIf(body, `bb:${this.sim.blackbox.length}:${this.sim.blackbox.at(-1)?.id ?? 0}:${this.bbOpen}`, () => this.renderBlackBox());
    } else if (this.tab === "decisions") {
      const key = `dec:${this.host.decisions.length}:${this.sim.decisionLog.length}:${JSON.stringify(this.host.stats)}:${this.calibVersion}:${this.host.health?.claude}:${this.host.health?.jev}:${JSON.stringify(this.sim.kindThresholds)}`;
      renderIf(body, key, () => this.renderDecisions());
    } else if (this.tab === "business") {
      // The form is built once per visit to the tab; the results refresh every 5 sim seconds.
      renderIf(body, "bc", () => this.renderBusiness());
      const k = `${Math.floor(this.sim.tick / 50)}:${this.sim.mission?.id}`;
      if (k !== this.bcKey) {
        this.bcKey = k;
        this.fillBusinessResults();
      }
    } else if (this.tab === "productivity") {
      // Re-render about once a sim second; the numbers move slowly.
      renderIf(body, `prod:${Math.floor(this.sim.tick / 10)}:${this.sim.mission?.id}`, () => this.renderProductivity());
    } else {
      renderIf(body, "about", () => {
        return [renderAboutTab(this.sim, this.guideLive, { tour: () => this.startTour(), showcase: () => this.startShowcase(), guide: () => this.openGuide() })];
      });
    }
    this.refreshGuideLive();
  }

  // ---------------------------------------------------------- business case

  private bcAssumptions: Assumptions = (() => {
    try {
      return { ...DEFAULT_ASSUMPTIONS, ...JSON.parse(localStorage.getItem("hivemind.assumptions") ?? "{}") };
    } catch {
      return { ...DEFAULT_ASSUMPTIONS };
    }
  })();
  private bcForm: HTMLElement | null = null;
  private bcKey = "";
  private readonly bcResults = h("div.bc-results");

  private renderBusiness(): Node[] {
    const a = this.bcAssumptions;
    const field = (key: keyof Assumptions, label: string, step: number, unit = "") =>
      h(
        "label.bc-field",
        h("span", label),
        h("input", {
          type: "number",
          step: String(step),
          value: String(a[key]),
          on: {
            input: (e: Event) => {
              const v = Number((e.target as HTMLInputElement).value);
              if (!Number.isFinite(v) || v < 0) return;
              (a as unknown as Record<string, number>)[key] = v;
              localStorage.setItem("hivemind.assumptions", JSON.stringify(a));
              this.fillBusinessResults();
            },
          },
        }),
        unit ? h("span.muted", unit) : null,
      );
    this.bcForm = h(
      "details.bc-form",
      h("summary", "Assumptions (edit to match a site)"),
      h(
        "div.bc-grid",
        field("dieselPerLitre", "Diesel", 0.05, `${a.currency}/L`),
        field("driverPerHour", "Driver", 1, `${a.currency}/h`),
        field("operatorPerHour", "Remote operator", 1, `${a.currency}/h`),
        field("fleetsPerOperator", "Fleets per operator", 1),
        field("autonomyPerMachineHour", "Autonomy kit", 1, `${a.currency}/machine-h`),
        field("mannedLostShare", "Manned time lost", 0.01, "share"),
        field("mannedHoursPerDay", "Manned hours", 1, "h/day"),
        field("autonomousHoursPerDay", "Autonomous hours", 1, "h/day"),
        field("daysPerYear", "Days", 1, "per year"),
        field("co2PerLitre", "CO₂", 0.01, "kg/L"),
        field("electricityPerKwh", "Electricity", 0.01, `${a.currency}/kWh off-peak`),
        field("peakPriceFactor", "Peak price", 0.5, "× off-peak"),
        field("gridCo2PerKwh", "Grid CO₂", 0.01, "kg/kWh"),
      ),
      h("button.btn.small", { on: { click: () => ((this.bcAssumptions = { ...DEFAULT_ASSUMPTIONS }), localStorage.removeItem("hivemind.assumptions"), ((this.el.tabBody as HTMLElement & { _key?: string })._key = ""), this.refreshTab()) } }, "Reset to defaults"),
    );
    this.fillBusinessResults();
    return [this.bcResults, this.bcForm];
  }

  private fillBusinessResults(): void {
    const a = this.bcAssumptions;
    const bc = businessCase(this.sim, a);
    clear(this.bcResults);
    if (!bc) {
      this.bcResults.append(h("div.small.muted", "Run a haul mission for a minute or more: the comparison is built from what this run actually delivered."));
      return;
    }
    const money = (v: number) => `${a.currency}${v >= 100 ? Math.round(v).toLocaleString("en") : v.toFixed(2)}`;
    const cols = [bc.autonomous, bc.manned];
    const row = (label: string, f: (c: (typeof cols)[number]) => string, cls = "") => h(`tr${cls}`, h("td.muted", label), ...cols.map((c) => h("td.num", f(c))));
    const maxPer = Math.max(...cols.map((c) => c.perTonne));
    const bar = (c: (typeof cols)[number]) => {
      const part = (v: number, color: string, label: string) => h("span", { title: `${label}: ${money(v / bc.tonnes)}/t`, style: { width: `${((v / bc.tonnes / maxPer) * 100).toFixed(1)}%`, background: color } });
      return h("div.bc-bar", part(c.labour, "#8ab4ff", "labour"), part(c.fuel, "#f2c14e", "fuel"), part(c.autonomy, "#3ddc97", "autonomy kit"));
    };
    const saving = bc.manned.perTonne - bc.autonomous.perTonne;
    this.bcResults.append(
      h(
        "div.bc-headline",
        h("div", h("div.big", `${money(bc.autonomous.perTonne)}/t`), h("div.small.muted", "autonomous")),
        h("div", h("div.big", `${money(bc.manned.perTonne)}/t`), h("div.small.muted", "manned (modelled)")),
        h("div", h(`div.big${saving >= 0 ? ".good" : ".bad"}`, `${saving >= 0 ? "−" : "+"}${Math.abs((saving / bc.manned.perTonne) * 100).toFixed(0)}%`), h("div.small.muted", "cost per tonne")),
        h("div", h("div.big", `${money(bc.yearly.savingPerYear)}`), h("div.small.muted", "a year at these hours")),
      ),
      h("div.bc-bars", ...cols.map((c) => h("div.bc-barrow", h("span.small", c.label), bar(c)))),
      h("div.small.muted", "Bars: cost per tonne. Blue labour, yellow energy (diesel or electricity), green autonomy kit."),
      h(
        "table.grid.bc-table",
        h("tr", h("th", ""), ...cols.map((c) => h("th", c.label))),
        row("People", (c) => c.people),
        row("Hours for this work", (c) => `${(c.hours * 60).toFixed(1)} min`),
        row("Labour", (c) => money(c.labour)),
        row("Energy", (c) => `${money(c.fuel)} (${[c.litres > 0 && `${c.litres.toFixed(0)} L`, c.kwh > 0 && `${c.kwh.toFixed(0)} kWh`].filter(Boolean).join(" + ") || "0 L"})`),
        row("Autonomy kit", (c) => money(c.autonomy)),
        row("Total", (c) => money(c.total), ".total"),
        row("Per tonne", (c) => `${money(c.perTonne)}/t`, ".total"),
        row("CO₂ per tonne", (c) => `${c.co2PerTonne.toFixed(2)} kg`),
      ),
      h(
        "p.small",
        `Per year at this run's throughput: ${Math.round(bc.yearly.autonomousTonnes).toLocaleString("en")} t autonomous (${a.autonomousHoursPerDay} h/day) against ${Math.round(bc.yearly.mannedTonnes).toLocaleString("en")} t manned (${a.mannedHoursPerDay} h/day, less time lost).`,
      ),
      h("ul.small.muted", ...bc.notes.map((n) => h("li", n))),
    );
  }

  private renderProductivity(): Node[] {
    const r = productivity(this.sim);
    if (!r) return [h("div.small.muted", "Start a mission to see throughput and where each machine's time goes.")];
    const kindLabel = { truck: "hauler", loader: "wheel loader", excavator: "excavator", drone: "drone", water: "water truck" };
    const rows = r.machines.map(({ machine: m, shares }) =>
      h(
        "tr",
        h("td", h("b", m.id), " ", h("span.small.muted", kindLabel[m.kind])),
        h("td", m.kind === "truck" ? String(m.stats.trips) : ""),
        h("td", m.stats.tonnes ? `${m.stats.tonnes.toFixed(0)} t` : ""),
        h(
          "td",
          { style: { width: "55%" } },
          h(
            "div.ubar",
            ...TIME_GROUPS.map((g, i) => {
              const f = shares[i]!;
              return f > 0.005 ? h("i", { title: `${g.label} ${Math.round(f * 100)}%`, style: { width: `${f * 100}%`, background: g.color } }) : null;
            }),
          ),
        ),
      ),
    );
    return [
      h(
        "div.prod-head",
        h("div", h("b", `${r.tonnesPerHour.toFixed(0)} t/h`), h("span.small.muted", ` delivered over ${fmtTime(r.missionTicks)} of mission time (simulated)`)),
        h("div.small", r.verdict),
        h("div.legend-inline.small.muted", ...TIME_GROUPS.map((g) => h("span", h("span.dot", { style: { background: g.color } }), g.label))),
      ),
      h("table.grid", h("tr", h("th", "machine"), h("th", "trips"), h("th", "moved"), h("th", "time share")), ...rows),
    ];
  }

  private renderEvent(e: SimEvent): HTMLElement {
    return h(
      "div.event.seekable",
      { title: `${e.text}\nClick to rewind to just before this.`, on: { click: () => this.seek(Math.max(0, e.tick - 20)) } },
      h("span.t", fmtTime(e.tick)),
      h(`span.k.k-${e.kind}`, e.kind),
      e.text,
    );
  }

  private renderDecisions(): Node[] {
    const statsRows = Object.entries(this.host.stats).map(([engine, s]) =>
      h(
        "tr",
        h("td", h("b", engine)),
        h("td", String(s.count)),
        h("td", `${Math.round(s.totalLatency / Math.max(1, s.count))} ms`),
        h("td", `$${s.totalCost.toFixed(5)}`),
        h("td", `${Math.round((s.agreeWithRules / Math.max(1, s.count)) * 100)}%`),
        h("td", String(s.escalated)),
      ),
    );
    const summary = h(
      "table.grid",
      h("tr", h("th", "engine"), h("th", "decisions"), h("th", "avg latency"), h("th", "cost"), h("th", "agrees with rules"), h("th", "escalated")),
      ...(statsRows.length ? statsRows : [h("tr", h("td.muted", { colspan: 6 }, "No decisions yet. They happen when machines meet people, unknown objects or blocked roads."))]),
    );
    const rows = this.host.decisions
      .slice(-40)
      .reverse()
      .map((d) =>
        h(
          "tr",
          h("td.mono", fmtTime(d.request.tick)),
          h("td", d.request.machineId),
          h("td", d.request.kind),
          h("td", h("b", d.decision.choice), ` ${Math.round(d.decision.confidence * 100)}%`),
          h("td", d.engine + (d.fallback ? " (fallback)" : "")),
          h(`td.${d.shadow.choice === d.decision.choice ? "agree" : "disagree"}`, `${d.shadow.choice} ${Math.round(d.shadow.confidence * 100)}%`),
          h("td", `${d.latencyMs} ms`),
          h("td.wrap.small", d.decision.rationale),
        ),
      );
    const log = h(
      "table.grid",
      h("tr", h("th", "time"), h("th", "machine"), h("th", "situation"), h("th", "decision"), h("th", "engine"), h("th", "rules (shadow)"), h("th", "latency"), h("th", "rationale")),
      ...rows,
    );
    return [
      summary,
      h("div", { style: { height: "10px" } }),
      this.renderLearning(),
      h("div", { style: { height: "10px" } }),
      this.renderCalibration(),
      h("div", { style: { height: "10px" } }),
      log,
    ];
  }

  /** What the operator's answers say about the hand-over thresholds, with one-click suggestions. */
  private renderLearning(): HTMLElement {
    const sim = this.sim;
    const rows = learnFromOperator(sim.decisionLog, (k) => sim.thresholdFor(k));
    const label = (k: string) => k.replace(/_/g, " ");
    const apply = (kind: DecisionKind, value: number, text: string) => {
      if (this.replay) return this.toast("Reset to leave replay mode first.");
      if (this.challenge) return this.toast("No threshold changes during the challenge.");
      sim.enqueue({ type: "setThreshold", kind, value, reason: `Suggested from operator answers: ${text}` });
      this.toast(`${label(kind)}: hand-over threshold ${value.toFixed(2)}.`);
    };
    return h(
      "div.learning",
      h("h4", "Learning from the operator"),
      h(
        "p.small.muted",
        "Each hand-over is a labelled example: the engine's answer and what the operator chose. Where the operator kept agreeing, the threshold for that kind of decision could come down. Nothing changes until you apply it, and decisions about people are never relaxed this way.",
      ),
      h(
        "table.grid",
        h("tr", h("th", "decision"), h("th", "threshold"), h("th", "answered"), h("th", "agreed"), h("th", "overridden"), h("th", "")),
        ...rows.map((r) =>
          h(
            "tr",
            h("td", label(r.kind)),
            h("td", r.current.toFixed(2)),
            h("td", String(r.answered)),
            h("td", String(r.agreed)),
            h(`td${r.overrides.length ? ".disagree" : ""}`, String(r.overrides.length)),
            h(
              "td.small",
              r.suggestion
                ? h(
                    "span",
                    `${r.suggestion.text} `,
                    h("button.btn.small", { on: { click: () => apply(r.kind, r.suggestion!.value, r.suggestion!.text) } }, `Apply ${r.suggestion.value.toFixed(2)}`),
                  )
                : h("span.muted", r.note),
            ),
          ),
        ),
      ),
    );
  }

  /** Score an engine on the labelled cases. Rules run instantly; remote engines cost a call per case. */
  private async runCalibration(engine: "rules" | "claude" | "jev"): Promise<void> {
    const threshold = this.sim.operatorThreshold;
    if (engine === "rules") {
      const pts = CASES.map((c) => {
        const d = decideByRules(caseRequest(c));
        return scoreAnswer(c, d.choice, d.confidence);
      });
      this.calib.rules = summarize("rules", pts, threshold);
      this.calibVersion++;
      return;
    }
    if (this.calib[engine]?.running !== undefined) return;
    const pts: CalibrationPoint[] = [];
    let cost = 0;
    this.calib[engine] = { ...summarize(engine, [], threshold), running: 0 };
    this.calibVersion++;
    this.refreshTab();
    // A few at a time: fast enough, and gentle on the server's rate limit.
    const queue = [...CASES];
    const worker = async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        try {
          const r = await this.host.askRemote(engine, caseRequest(c));
          cost += r.costUsd;
          pts.push(scoreAnswer(c, r.decision.choice, r.decision.confidence));
        } catch (e) {
          pts.push(scoreAnswer(c, "error", 0, e instanceof Error ? e.message : String(e)));
        }
        this.calib[engine] = { ...summarize(engine, pts, threshold, cost), running: pts.length };
        this.calibVersion++;
        this.refreshTab();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    this.calib[engine] = summarize(engine, pts, threshold, cost);
    this.calibVersion++;
    this.refreshTab();
    const errors = pts.filter((p) => p.error);
    if (errors.length) this.toast(`${engine}: ${errors.length} of ${pts.length} cases failed (${errors[0]!.error}).`);
  }

  private renderCalibration(): HTMLElement {
    if (!this.calib.rules) void this.runCalibration("rules");
    const engines = Object.values(this.calib);
    const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
    const rows = engines.map((r) =>
      h(
        "tr",
        h("td", h("span.dot", { style: { background: CALIB_COLORS[r.engine] ?? "#ccc" } }), " ", h("b", r.engine), r.running !== undefined ? h("span.muted", ` ${r.running}/${CASES.length}…`) : null),
        h("td", pct(r.accuracy)),
        h(`td${r.unsafe ? ".disagree" : ""}`, String(r.unsafe)),
        h("td", `${pct(r.meanConfRight)} / ${pct(r.meanConfWrong)}`),
        h("td", r.ece.toFixed(2)),
        h("td", r.brier.toFixed(3)),
        h("td", String(r.escalated)),
        h("td", r.costUsd ? `$${r.costUsd.toFixed(4)}` : "–"),
      ),
    );
    const health = this.host.health;
    const buttons = (["claude", "jev"] as const)
      .filter((e) => health?.[e])
      .map((e) => h("button.btn.small", { disabled: this.calib[e]?.running !== undefined, on: { click: () => void this.runCalibration(e) } }, `Score ${e === "claude" ? "Claude" : "Jev"} (${CASES.length} calls)`));
    const canvas = h("canvas.calib-chart", { width: 520, height: 420 }) as HTMLCanvasElement;
    requestAnimationFrame(() => drawReliability(canvas, engines));
    return h(
      "div.calib",
      h(
        "div.calib-text",
        h("h4", "Can the confidence be trusted?"),
        h(
          "p.small.muted",
          `Every engine answers ${CASES.length} hand-labelled situations (eval/cases.ts). Hand-overs assume a stated 70% is right about 70% of the time; dots on the diagonal mean it is. Below the line: over-confident (risky). Above: under-confident (needless hand-overs). Unsafe answers count separately: they are failures whatever the confidence. The rule engine was written alongside these cases, so it is the baseline here, not a fair contestant.`,
        ),
        h(
          "table.grid",
          h("tr", h("th", "engine"), h("th", "acceptable"), h("th", "unsafe"), h("th", "conf. right / wrong"), h("th", { title: "Expected calibration error: 0 is perfect" }, "ECE"), h("th", { title: "Brier score: lower is better" }, "Brier"), h("th", "to operator"), h("th", "cost")),
          ...rows,
        ),
        buttons.length ? h("div.actions", ...buttons) : h("p.small.muted", "Claude and Jev can be scored here when the server has their API keys."),
      ),
      canvas,
    );
  }
}
