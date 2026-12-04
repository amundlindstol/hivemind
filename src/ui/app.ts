/**
 * The application shell: owns the simulation loop, the AI host, the 3D view
 * and all DOM panels. Panels are refreshed at ~5 Hz; the 3D view every frame.
 */
import { decideByRules } from "../ai/providers/rules";
import { AiHost, type DecisionEngine, type PlannerMode, type PlannerTrace } from "../ai/host";
import { Director, type DirectorApi, SHOWCASE } from "../director";
import { type Recording, downloadJson, makeRecording, parseRecording } from "../recording";
import { SceneView, STATE_COLORS } from "../render/scene";
import { fingerprint } from "../sim/fingerprint";
import { describeTask, jobTaskId, Simulation } from "../sim/simulation";
import { DT, type DecisionRequest, type Machine, type SimEvent } from "../sim/types";
import { fmtTime, h, renderIf } from "./dom";

type Tool = "select" | "person" | "debris" | "break";
type Tab = "events" | "decisions" | "productivity" | "about";

const PRESETS = [
  "Haul 240 t of gravel from pile A to the crusher with 4 trucks, then park.",
  "Clear the rockfall on the north road and haul 180 t of gravel from pile A to the crusher, then park.",
  "Move 120 t of sand from pile B to the spoil dump and 90 t of rock from pile C to the crusher.",
  "Survey the pit with the drone, then haul 3 truck loads of gravel to the crusher. Avoid the main road.",
  "End of shift: park everything.",
];

const TOOL_HINTS: Record<Tool, string> = {
  select: "Click a machine to inspect it. Drag to orbit, right-drag to pan, scroll to zoom.",
  person: "Click the ground to put a worker on site. The fleet only knows once a sensor sees them.",
  debris: "Click a road to drop a rock. Machines must detect it before they can plan around it.",
  break: "Click a machine to break it down (click again to repair).",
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
};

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
  private replay: { rec: Recording; index: number } | null = null;
  private planning = false;
  private lastPanel = 0;
  private toastTimer = 0;
  private readonly seed: number;

  // DOM refs
  private readonly el = {
    root: document.getElementById("app")!,
    clock: h("span.clock"),
    modeBadge: h("span.badge.live", "LIVE"),
    pauseBtn: h("button.btn.small", "Pause"),
    speedSeg: h("div.seg"),
    plannerSeg: h("div.seg"),
    engineSeg: h("div.seg"),
    prompt: h("textarea.prompt", { placeholder: "Tell the site what to do…", maxlength: 600, "aria-label": "Mission for the fleet" }) as HTMLTextAreaElement,
    sendBtn: h("button.btn.primary", "Plan & run") as HTMLButtonElement,
    plannerNote: h("div.small.muted"),
    trace: h("div"),
    tasks: h("div"),
    missionTitle: h("div.small"),
    fleet: h("div"),
    view: h("div.view"),
    toolBtns: h("div.tools"),
    toolHint: h("div.tool-hint"),
    layers: h("div.layers"),
    hud: h("div.hud"),
    operator: h("div.operator"),
    caption: h("div.tool-hint", { style: { display: "none", maxWidth: "560px", color: "#e6e9ee", fontSize: "13px" } }),
    tabs: h("div.tabs"),
    tabBody: h("div.tab-body"),
    toast: h("div.toast"),
    healthNote: h("span.badge", "AI: checking…"),
  };

  constructor() {
    this.seed = Number(new URLSearchParams(location.search).get("seed") ?? 7);
    this.sim = new Simulation({ seed: this.seed });
    this.host = new AiHost(this.sim);
    this.buildLayout();
    this.view = new SceneView(this.el.view, this.sim);
    this.view.onSelect = (id) => this.select(id);
    this.bindViewport();
    this.bindKeys();
    this.host.listeners.push(() => this.refreshPlanner());
    void this.host.refreshHealth().then(() => this.refreshHealth());
    this.refreshAll();
    requestAnimationFrame((t) => this.frame(t));
  }

  // ---------------------------------------------------------------- layout

  private buildLayout(): void {
    const el = this.el;
    const speeds = [0.5, 1, 2, 4, 8];
    for (const s of speeds) {
      const b = h("button", { on: { click: () => this.setSpeed(s) } }, `${s}×`);
      b.dataset.speed = String(s);
      el.speedSeg.append(b);
    }
    el.pauseBtn.addEventListener("click", () => this.togglePause());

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
      h("div.group", h("label", "Planner"), el.plannerSeg),
      h("div.group", h("label", "Decisions"), el.engineSeg),
      el.healthNote,
      h("div.group", el.pauseBtn, el.speedSeg, el.clock),
      h(
        "div.group",
        h("button.btn.small", { title: "Scripted tour with captions", on: { click: () => this.startShowcase() } }, "▶ Showcase"),
        h("button.btn.small", { title: "Start over with a fresh site", on: { click: () => this.reset() } }, "Reset"),
        h("button.btn.small", { title: "Download this run (replays exactly)", on: { click: () => this.exportRun() } }, "Export"),
        h("button.btn.small", { title: "Replay a downloaded run", on: { click: () => this.importRun() } }, "Replay…"),
      ),
    );

    el.sendBtn.addEventListener("click", () => void this.submitPrompt());
    el.prompt.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void this.submitPrompt();
      e.stopPropagation();
    });
    const chips = h("div.chips", ...PRESETS.map((p) => h("button.chip", { on: { click: () => ((el.prompt.value = p), el.prompt.focus()) } }, p)));
    const left = h(
      "aside.panel.left",
      h(
        "div.section",
        h("h3", "Mission", h("span.right-note.muted.small", "System 2 · slow, deliberate")),
        el.prompt,
        h("div.row", { style: { marginTop: "8px" } }, el.sendBtn, h("span.small.muted", "⌘/Ctrl + Enter")),
        chips,
      ),
      h("div.section", h("h3", "Planner trace"), el.plannerNote, el.trace),
      h("div.section", h("h3", "Tasks"), el.missionTitle, el.tasks),
    );

    const right = h(
      "aside.panel.right",
      h("div.section", h("h3", "Fleet", h("span.right-note.muted.small", "System 1 · fast, typed")), h("div.small.muted", "Each machine's current reasoning. Click to inspect and follow.")),
      el.fleet,
    );

    const tools: Array<[Tool, string]> = [
      ["select", "Select"],
      ["person", "👷 Worker"],
      ["debris", "🪨 Rockfall"],
      ["break", "🔧 Breakdown"],
    ];
    for (const [t, label] of tools) {
      const b = h("button", { on: { click: () => this.setTool(t) } }, label);
      b.dataset.tool = t;
      el.toolBtns.append(b);
    }
    el.toolBtns.append(
      h("button", { title: "Everyone leaves the site", on: { click: () => this.sim.enqueue({ type: "removePeople" }) } }, "Clear people"),
    );
    const layerDefs: Array<[keyof SceneView["layers"], string]> = [
      ["paths", "paths"],
      ["sensors", "sensors"],
      ["tracks", "fleet beliefs"],
      ["freshness", "freshness"],
      ["reservations", "reservations"],
      ["labels", "labels"],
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
        ] as const
      ).map(([s, label]) => h("span", h("span.dot", { style: { background: hex(STATE_COLORS[s]) } }), label)),
      h("span", h("span.dot", { style: { background: "#5ce1e6" } }), "perceived person"),
      h("span", h("span.dot", { style: { background: "#f2c14e" } }), "unknown object"),
    );
    el.view.append(h("div.toolbar", el.toolBtns, el.toolHint, el.caption), el.layers, el.hud, legend, el.operator, el.toast);

    const tabs: Array<[Tab, string]> = [
      ["events", "Event log"],
      ["decisions", "Decisions & engines"],
      ["productivity", "Productivity"],
      ["about", "How it works"],
    ];
    for (const [t, label] of tabs) {
      const b = h("button", { on: { click: () => this.setTab(t) } }, label);
      b.dataset.tab = t;
      el.tabs.append(b);
    }
    const bottom = h("section.bottom", el.tabs, el.tabBody);

    el.root.append(top, left, el.view, right, bottom);
    if (!localStorage.getItem("hivemind.introSeen")) el.view.append(this.buildIntro());
  }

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
    const intro = h(
      "div.intro",
      h(
        "div.card",
        h("h1", "An autonomous quarry, live."),
        h("p", "Eight machines (haulers, loaders, an excavator and a survey drone) share one site, one map and one goal. You give the goal; they work out the rest."),
        h(
          "ol",
          h("li", h("b", "System 2 (slow): "), "an LLM turns your request into a typed task graph. A validator rejects bad plans and the LLM repairs them."),
          h("li", h("b", "The hive: "), "deterministic code allocates work by auction, plans paths and manages traffic. No AI in the control loop."),
          h("li", h("b", "System 1 (fast): "), "when a machine hits an ambiguous situation, a fast typed decision engine answers with a confidence. Low confidence goes to you, the remote operator."),
          h("li", h("b", "Safety: "), "machines only know what their sensors (or the drone) have seen. A deterministic safety layer always overrides."),
        ),
        h(
          "div.row",
          h("button.btn.primary", { on: { click: () => (close(), this.startShowcase()) } }, "▶ Watch the showcase (5 min)"),
          h("button.btn", { on: { click: close } }, "Take control"),
        ),
      ),
    );
    return intro;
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
    this.refreshControls();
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
    canvas.addEventListener("pointerdown", (e) => (down = { x: e.clientX, y: e.clientY }));
    canvas.addEventListener("pointermove", (e) => {
      if (this.tool === "select") return this.view.hover(null);
      const { cell } = this.view.pick(e.clientX, e.clientY);
      const ok = cell && this.sim.truth.passable(cell.x, cell.y);
      this.view.hover(cell, ok ? (this.tool === "person" ? 0xff6b1a : 0xffffff) : 0xff4d4f);
    });
    canvas.addEventListener("pointerleave", () => this.view.hover(null));
    canvas.addEventListener("pointerup", (e) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
      down = null;
      if (this.replay) return this.toast("Replaying a recording: interaction is disabled. Reset to take control.");
      const { cell, machineId } = this.view.pick(e.clientX, e.clientY);
      switch (this.tool) {
        case "select":
          this.select(machineId);
          break;
        case "person":
          if (cell && this.sim.truth.passable(cell.x, cell.y)) this.sim.enqueue({ type: "spawnPerson", cell });
          break;
        case "debris":
          if (cell && this.sim.truth.passable(cell.x, cell.y)) this.sim.enqueue({ type: "placeDebris", cell });
          break;
        case "break": {
          if (!machineId) return;
          const m = this.sim.machine(machineId)!;
          this.sim.enqueue({ type: m.broken ? "repairMachine" : "breakMachine", machineId });
          break;
        }
      }
    });
  }

  private bindKeys(): void {
    window.addEventListener("keydown", (e) => {
      if ((e.target as HTMLElement).tagName === "TEXTAREA") return;
      if (e.key === " ") {
        e.preventDefault();
        this.togglePause();
      } else if (e.key >= "1" && e.key <= "4") this.setTool((["select", "person", "debris", "break"] as Tool[])[Number(e.key) - 1]!);
      else if (e.key === "Escape") this.select(null);
      else if (e.key === "s") this.toggleLayer("sensors");
      else if (e.key === "f") this.toggleLayer("freshness");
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
    this.reset();
    this.director.start();
    this.setSpeed(2);
    this.el.caption.style.display = "block";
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
      layer: (name, on) => {
        this.view.layers[name] = on;
        this.refreshControls();
      },
      tab: (name) => this.setTab(name),
    };
  }

  reset(seed = this.seed): void {
    this.director.stop();
    this.el.caption.style.display = "none";
    this.replay = null;
    this.host.replaying = false;
    this.sim = new Simulation({ seed });
    this.firstDelivery.clear();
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
    this.reset(rec.seed);
    this.replay = { rec, index: 0 };
    this.host.replaying = true;
    this.setSpeed(2);
    this.toast(`Replaying ${rec.commands.length} recorded commands. No AI is called.`);
  }

  // ------------------------------------------------------------------ loop

  private frame(now: number): void {
    const dt = Math.min(0.25, (now - this.last) / 1000);
    this.last = now;
    if (!this.paused) this.acc += dt * this.speed;
    let steps = 0;
    while (this.acc >= DT && steps < 60) {
      this.view.snapshot();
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
          break;
        }
      }
      if (this.director.active) this.autoOperator();
      this.host.pump();
      this.sim.step();
      this.acc -= DT;
      steps++;
    }
    if (steps >= 60) this.acc = 0;
    this.view.render(Math.min(1, this.acc / DT), dt);
    if (now - this.lastPanel > 200) {
      this.lastPanel = now;
      this.refreshLive();
    }
    requestAnimationFrame((t) => this.frame(t));
  }

  /** During the showcase, a simulated remote operator answers after 12 s if you don't. */
  private autoOperator(): void {
    for (const req of this.sim.operatorRequests()) {
      if (this.sim.tick - req.tick < 120) continue;
      const rules = decideByRules(req);
      const choice = rules.choice !== "request_operator" ? rules.choice : req.options.find((o) => o !== "request_operator" && o !== "wait") ?? req.options[0]!;
      this.host.operatorAnswer(req, choice);
      this.toast(`Showcase operator answered ${req.machineId}: ${choice.replace(/_/g, " ")}.`);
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

  private refreshLive(): void {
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
  }

  private refreshControls(): void {
    const el = this.el;
    el.pauseBtn.textContent = this.paused ? "Resume" : "Pause";
    for (const b of el.speedSeg.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", !this.paused && Number(b.dataset.speed) === this.speed);
    for (const b of el.plannerSeg.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", b.dataset.mode === this.host.plannerMode);
    for (const b of el.engineSeg.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", b.dataset.engine === this.host.engine);
    for (const b of el.layers.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", this.view.layers[b.dataset.layer as keyof SceneView["layers"]]);
  }

  private refreshHealth(): void {
    const hl = this.host.health;
    const note = this.el.healthNote;
    if (!hl) {
      note.className = "badge warn";
      note.textContent = "AI server offline · offline mode";
      note.title = "No API server reachable. The offline planner and rule engine run entirely in your browser.";
    } else {
      const parts = [hl.claude ? `Claude ✓` : "Claude ✗", hl.jev ? "Jev ✓" : "Jev ✗"];
      note.className = `badge ${hl.claude ? "live" : "warn"}`;
      note.textContent = parts.join(" · ");
      note.title = hl.claude ? `Planner: ${hl.plannerModel}; decisions: ${hl.decisionModel}` : "No ANTHROPIC_API_KEY on the server: using the offline planner.";
    }
    for (const b of this.el.engineSeg.querySelectorAll<HTMLButtonElement>("button")) {
      const e = b.dataset.engine as DecisionEngine;
      b.disabled = e !== "rules" && !hl?.[e];
    }
    for (const b of this.el.plannerSeg.querySelectorAll<HTMLButtonElement>("button")) b.disabled = b.dataset.mode === "llm" && !hl?.claude;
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

  private refreshTasks(): void {
    const sim = this.sim;
    const m = sim.mission;
    this.el.missionTitle.textContent = m ? `${m.id} · ${m.plan.summary}${m.doneTick !== null ? ` · finished at ${fmtTime(m.doneTick)}` : ""}` : "";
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
    const key = JSON.stringify([this.view.selected, sim.machines.map((m) => [m.state, m.thought, m.load?.tonnes ?? 0, m.broken])]);
    if (force) (this.el.fleet as HTMLElement & { _key?: string })._key = "";
    renderIf(this.el.fleet, key, () => sim.machines.map((m) => this.renderMachine(m)));
  }

  private renderMachine(m: Machine): HTMLElement {
    const sel = this.view.selected === m.id;
    const color = hex(STATE_COLORS[m.state]);
    const kind = { truck: "hauler · 30 t", loader: "wheel loader", excavator: "excavator", drone: "survey drone" }[m.kind];
    const card = h(
      `div.machine${sel ? ".sel" : ""}`,
      { on: { click: () => this.select(sel ? null : m.id) } },
      h(
        "div.top",
        h("span.id", m.id),
        h("span.kind", kind),
        h("span.state", { style: { color, background: `${color}22` } }, STATE_LABEL[m.state] ?? m.state),
      ),
      h("div.thought", m.thought),
    );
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
          h("button.btn.small", { on: { click: (e: Event) => (e.stopPropagation(), this.view.focusOn(m.id)) } }, "Center"),
          h(
            "button.btn.small",
            { on: { click: (e: Event) => (e.stopPropagation(), this.sim.enqueue({ type: m.broken ? "repairMachine" : "breakMachine", machineId: m.id })) } },
            m.broken ? "Repair" : "Break down",
          ),
        ),
      );
    }
    return card;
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

  private refreshOperator(): void {
    const reqs = this.sim.operatorRequests();
    const key = reqs.map((r) => r.id).join(",");
    renderIf(this.el.operator, key, () => reqs.slice(0, 3).map((r) => this.renderOperatorCard(r)));
  }

  private renderOperatorCard(r: DecisionRequest): HTMLElement {
    const ctx = Object.entries(r.context)
      .filter(([k]) => !["machine", "machineKind"].includes(k))
      .map(([k, v]) => `${k}: ${v}`)
      .join(" · ");
    const last = this.sim.decisionLog.filter((d) => d.request.id === r.id).at(-1);
    return h(
      "div.op-card",
      h("h4", `Remote operator needed · ${r.machineId}`),
      h("div", r.question),
      last ? h("div.ctx", `Engine said “${last.result.choice}” at ${Math.round(last.result.confidence * 100)}%: ${last.result.rationale}`) : null,
      h("div.ctx.mono", ctx),
      h(
        "div.row",
        ...r.options
          .filter((o) => o !== "request_operator")
          .map((o) => h("button.btn.small", { on: { click: () => this.host.operatorAnswer(r, o) } }, o.replace(/_/g, " "))),
        h("button.btn.small", { on: { click: () => (this.select(r.machineId), this.view.focusOn(r.machineId)) } }, "Look"),
      ),
    );
  }

  private refreshTab(): void {
    const body = this.el.tabBody as HTMLElement & { _key?: string };
    if (this.tab === "events") {
      const events = this.sim.events.slice(-120);
      const key = `ev:${this.sim.events.length}:${events.at(-1)?.tick ?? 0}`;
      const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 30;
      renderIf(body, key, () => events.map((e) => this.renderEvent(e)));
      if (atBottom) body.scrollTop = body.scrollHeight;
    } else if (this.tab === "decisions") {
      const key = `dec:${this.host.decisions.length}:${this.sim.decisionLog.length}:${JSON.stringify(this.host.stats)}`;
      renderIf(body, key, () => this.renderDecisions());
    } else if (this.tab === "productivity") {
      // Re-render about once a sim second; the numbers move slowly.
      renderIf(body, `prod:${Math.floor(this.sim.tick / 10)}:${this.sim.mission?.id}`, () => this.renderProductivity());
    } else {
      renderIf(body, "about", () => [this.renderAbout()]);
    }
  }

  /**
   * Where the fleet's time goes while a mission runs. This is what a site manager watches:
   * trucks queueing at the loader means the loader is the bottleneck; a loader waiting for
   * trucks means the opposite.
   */
  private renderProductivity(): Node[] {
    const sim = this.sim;
    const total = sim.metrics.missionTicks;
    if (total < 10) return [h("div.small.muted", "Start a mission to see throughput and where each machine's time goes.")];
    const hours = total / 10 / 3600;
    const tph = sim.metrics.tonnesDelivered / hours;
    const groups: Array<{ label: string; color: string; states: Machine["state"][] }> = [
      { label: "working", color: "#3ddc97", states: ["driving", "loading", "dumping", "digging", "flying"] },
      { label: "waiting at loader", color: "#f2c14e", states: ["waiting_load"] },
      { label: "traffic", color: "#ff9f6b", states: ["queued"] },
      { label: "safety stop / deciding", color: "#ff5fd2", states: ["estop", "awaiting_decision", "awaiting_operator"] },
      { label: "idle / parked", color: "#5b6672", states: ["idle", "parked"] },
      { label: "broken", color: "#ff4d4f", states: ["broken"] },
    ];
    const share = (m: Machine, states: Machine["state"][]) => states.reduce((a, st) => a + (m.stats.stateTicks[st] ?? 0), 0) / total;
    const fleet = sim.machines.filter((m) => !m.spec.flies);
    const rows = fleet.map((m) =>
      h(
        "tr",
        h("td", h("b", m.id), " ", h("span.small.muted", { truck: "hauler", loader: "wheel loader", excavator: "excavator", drone: "drone" }[m.kind])),
        h("td", m.kind === "truck" ? String(m.stats.trips) : ""),
        h("td", m.stats.tonnes ? `${m.stats.tonnes.toFixed(0)} t` : ""),
        h(
          "td",
          { style: { width: "55%" } },
          h(
            "div.ubar",
            ...groups.map((g) => {
              const f = share(m, g.states);
              return f > 0.005 ? h("i", { title: `${g.label} ${Math.round(f * 100)}%`, style: { width: `${f * 100}%`, background: g.color } }) : null;
            }),
          ),
        ),
      ),
    );
    const avg = (kind: Machine["kind"], states: Machine["state"][]) => {
      const ms = fleet.filter((m) => m.kind === kind && share(m, ["idle", "parked"]) < 0.9);
      return ms.length ? ms.reduce((a, m) => a + share(m, states), 0) / ms.length : 0;
    };
    const truckWaitLoader = avg("truck", ["waiting_load"]);
    const loaderIdle = avg("loader", ["waiting_load"]);
    const truckTraffic = avg("truck", ["queued"]);
    const hint =
      total < 600
        ? "Gathering data…"
        : truckWaitLoader > 0.2
          ? `Loader-bound: active trucks spend ${Math.round(truckWaitLoader * 100)}% of their time waiting at a loader. Fewer trucks would haul about as much.`
          : truckTraffic > 0.15
            ? `Traffic-bound: active trucks spend ${Math.round(truckTraffic * 100)}% of their time waiting for each other (the one-lane ramp, head-ons). More trucks mostly add queueing.`
            : loaderIdle > 0.4
            ? `Truck-bound: active loaders wait for trucks ${Math.round(loaderIdle * 100)}% of the time. More trucks would raise throughput.`
            : "Balanced: neither trucks nor loaders spend much time waiting for each other.";
    return [
      h(
        "div.prod-head",
        h("div", h("b", `${tph.toFixed(0)} t/h`), h("span.small.muted", ` delivered over ${fmtTime(total)} of mission time (simulated)`)),
        h("div.small", hint),
        h("div.legend-inline.small.muted", ...groups.map((g) => h("span", h("span.dot", { style: { background: g.color } }), g.label))),
      ),
      h("table.grid", h("tr", h("th", "machine"), h("th", "trips"), h("th", "moved"), h("th", "time share")), ...rows),
    ];
  }

  private renderEvent(e: SimEvent): HTMLElement {
    return h("div.event", { title: e.text }, h("span.t", fmtTime(e.tick)), h(`span.k.k-${e.kind}`, e.kind), e.text);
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
    return [summary, h("div", { style: { height: "10px" } }), log];
  }

  private renderAbout(): HTMLElement {
    return h(
      "div.about",
      h("p", h("b", "Why this demo: "), "real autonomous fleets need more than a clever model. They need typed interfaces between AI and machines, deterministic safety, traffic management, honest perception and a human in the loop when the system is unsure. This is a small, end-to-end version of that stack."),
      h("p", h("b", "Two speeds of thinking. "), "The mission planner (System 2) is an LLM that outputs a typed task graph via structured outputs. A strict schema plus a semantic validator (routes, capacities, materials, dependencies) rejects bad plans and feeds the errors back for repair. Per-machine decisions (System 1) are small typed questions answered by a rule engine, Claude, or a dedicated decision model like Jev, each with a confidence. Below a threshold the question goes to a remote operator."),
      h("p", h("b", "No AI in the control loop. "), "Work is allocated by a contract-net auction, paths by A* on the fleet's shared map, traffic by cell reservations and one-lane corridor locks with deadlock breaking. A deterministic safety layer stops machines near perceived people and always overrides."),
      h("p", h("b", "Honest perception. "), "Machines never read ground truth for dynamic things. Sensors have range, field of view, occlusion, noise, misclassification and ghosts; detections from every machine (and the drone) are fused into shared tracks."),
      h("p", h("b", "Deterministic and replayable. "), "The simulation is a pure function of (seed, timed commands). Plans and decisions enter as commands, so every run can be exported and replayed exactly without calling a model again."),
    );
  }
}
