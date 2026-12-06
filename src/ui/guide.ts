/**
 * The plain-language guide: the welcome card's content, the dashboard tour, the
 * "explain like I'm five" overview of how the simulation decides things, and the
 * technical notes behind it.
 *
 * Keep this in step with the simulation. When a feature, tool, tab or layer is added
 * or changes how it behaves, update the matching entry here (tests/guide.test.ts fails
 * when a toolbar tool, a tab or a layer has no entry in SCREEN).
 */
import type { Simulation } from "../sim/simulation";
import { h } from "./dom";

// ------------------------------------------------------------ decision ladder

export interface Level {
  id: "you" | "planner" | "hive" | "quick" | "safety";
  emoji: string;
  name: string;
  /** The grown-up name. */
  tech: string;
  /** How often this level thinks. */
  speed: string;
  /** One line for the compact ladder. */
  short: string;
  /** The explanation for a five-year-old (or a busy executive). */
  eli5: string;
  /** What actually runs, for the curious. */
  real: string;
  /** "Right now" in the current run. */
  live: (sim: Simulation) => string;
}

export const LEVELS: readonly Level[] = [
  {
    id: "you",
    emoji: "🧑‍💼",
    name: "You, the boss",
    tech: "Mission prompt",
    speed: "Whenever you like",
    short: "Say what you want in plain words.",
    eli5: "You say what you want, like “move 120 tonnes of gravel to the crusher”. You don't say which truck goes where, or which road to take. That's the machines' job.",
    real: "Free text in the Mission box, or a preset. You also act as the remote operator: questions a machine isn't sure about come to you.",
    live: (sim) => (sim.mission ? `Mission: “${trim(sim.mission.prompt, 70)}”` : "No mission yet. Pick one on the left."),
  },
  {
    id: "planner",
    emoji: "📋",
    name: "The planner",
    tech: "System 2 · slow and careful",
    speed: "A few seconds, once per mission",
    short: "Turns your wish into a checked to-do list.",
    eli5: "Like a foreman writing a to-do list from your wish: clear this road first, then haul from pile A, then park. Before anyone moves, a strict checker reads the list. If a step is impossible (a road that doesn't exist, a machine that can't do the job) the list goes back to be fixed.",
    real: "An LLM (Claude) writes a typed task graph through structured output. A schema and a semantic validator (routes, capacities, materials, dependencies) reject bad plans and feed the errors back for repair. Without an API key, a deterministic keyword parser writes the plan instead.",
    live: (sim) => {
      if (!sim.tasks.length) return "No to-do list yet.";
      const done = sim.tasks.filter((t) => t.status === "done").length;
      return `${sim.tasks.length} task${sim.tasks.length > 1 ? "s" : ""} on the list, ${done} done.`;
    },
  },
  {
    id: "hive",
    emoji: "🐝",
    name: "The hive",
    tech: "Fleet controller · no AI",
    speed: "10 times a second",
    short: "Hands out jobs, finds routes, keeps traffic moving.",
    eli5: "Like a playground with rules everyone follows. Jobs are handed out by a show of hands: every machine says how quickly it could do it, and the best offer wins. Each machine finds its way like solving a maze, books the next square before driving onto it, keeps right on the road and takes turns on the one-lane ramp. Nobody needs to be clever, so nobody can be clever in the wrong way.",
    real: "A contract-net auction allocates work, A* plans paths on the fleet's shared map, and traffic uses cell reservations, keep-right lane costs, one-lane corridor locks and deadlock breaking. All deterministic code: no model is in the control loop.",
    live: (sim) => {
      const ground = sim.machines.filter((m) => !m.spec.flies);
      const busy = ground.filter((m) => m.job).length;
      return `${busy} of ${ground.length} ground machines have a job.`;
    },
  },
  {
    id: "quick",
    emoji: "⚡",
    name: "Quick choices",
    tech: "System 1 · fast and typed",
    speed: "Under a second, when needed",
    short: "Answers small questions, and asks you when unsure.",
    eli5: "Sometimes a machine meets something the rules don't cover: a rock on the road, or a person who might be walking away. It asks a small multiple-choice question (wait, go around, or ask for help?) and gets an answer together with how sure it is. Not sure enough? It asks you.",
    real: "Typed decision requests answered by a rule engine, Claude, or a dedicated decision model (Jev), each with a confidence. Below the hand-over threshold the question goes to the remote operator. The Decisions tab compares the engines and learns where the operator always agrees.",
    live: (sim) => `${sim.metrics.decisions} decision${sim.metrics.decisions === 1 ? "" : "s"} so far, ${sim.metrics.operatorCalls} passed to the operator.`,
  },
  {
    id: "safety",
    emoji: "🛑",
    name: "The safety reflex",
    tech: "Safety layer · always wins",
    speed: "Every tick (0.1 s)",
    short: "Stops near people. Nothing can overrule it.",
    eli5: "Like pulling your hand away from a hot stove: no thinking, no asking. If a machine's sensors see a person too close, it stops. Nothing above it can overrule it, not the planner, not the AI, not even you driving by hand.",
    real: "A deterministic layer checks each machine's stopping distance against the people and obstacles the fleet has perceived (not ground truth), widened for wet roads and short sight. It overrides every command.",
    live: (sim) => `${sim.metrics.estops} emergency stop${sim.metrics.estops === 1 ? "" : "s"}, ${sim.metrics.incidents} incident${sim.metrics.incidents === 1 ? "" : "s"}.`,
  },
];

// ------------------------------------------------------------ the big ideas

export interface Idea {
  emoji: string;
  title: string;
  eli5: string;
  real: string;
}

export const IDEAS: readonly Idea[] = [
  {
    emoji: "👀",
    title: "Machines only know what they've seen",
    eli5: "Like walking through a dark room with a torch. Each machine only knows what its cameras and lidar have picked up, and it can be wrong: it may miss someone behind a rock pile, or mistake a shadow for something. The machines share what they see on one map, and the drone flies over places nobody has looked at in a while. Dust, rain and night make the torch weaker, so the machines drive slower.",
    real: "Sensors have range, field of view, occlusion, noise, misclassification and ghosts. Detections from every machine and the drone are fused into shared tracks. Press E on a selected machine to see its raw detections next to the truth, and B for the whole map as the fleet believes it.",
  },
  {
    emoji: "🚦",
    title: "Sharing the road",
    eli5: "Machines going opposite ways keep right, so they pass without stopping. On the one-lane ramp they take turns, and the trucks let the loader and the excavator go first, because a truck at the pile is no use before the loader is there.",
    real: "Lane costs in A*, a cost for driving against another machine's planned path, a departure gate for trucks, and corridor locks claimed before a machine enters a ramp's mouth. npm run traffic measures head-on meetings and waiting time.",
  },
  {
    emoji: "🔧",
    title: "When something goes wrong",
    eli5: "A broken truck's job goes back to the show of hands and another machine takes it. A rock on the road? An excavator is sent to clear it, and everyone else drives around. A machine that loses its radio stops where it is. Machines low on fuel, or running hot, go to refuel or to the workshop before they fail.",
    real: "Breakdowns, rockfalls, radio loss, sensor faults, blasting, fuel and hydraulic temperature are all simulated. Tasks that stall say why, and name the machine or the operator's hold that blocks them.",
  },
  {
    emoji: "🎬",
    title: "Same dice, same game",
    eli5: "The simulation is like a board game with the dice rolls written down in advance. Play the same moves and you get exactly the same game. That's how a run can be rewound, shared as a link, and replayed, and how Compare options can play out the future before anything moves.",
    real: "A run is a pure function of its seed and its timed commands. AI plans and decisions enter as recorded commands, so a replay never calls a model. Forks of the future run in parallel web workers.",
  },
  {
    emoji: "🧾",
    title: "It explains itself, and can't make things up",
    eli5: "Ask a machine “Why?” and it tells you what it's waiting for. The shift report and Ask answer from a list of facts the simulation wrote down, and every sentence points to its facts, so the AI can choose the words but not invent the story.",
    real: "Why? (Y), Ask and the shift report cite numbered facts from the event log and the machines' typed state. A check removes any sentence that cites nothing or states a number its facts don't contain.",
  },
];

// ------------------------------------------------------------ what's on the screen

/** Every toolbar tool, tab and layer, in plain words. tests/guide.test.ts checks that none is missing. */
export const SCREEN = {
  tools: {
    select: "Click a machine to follow it; drag a machine to send it somewhere.",
    person: "Put a worker on site. Watch the machines see them and stop.",
    debris: "Drop a rockfall on a road. An excavator is sent to clear it.",
    break: "Break a machine down. Its job goes to another machine.",
    radio: "Cut a machine's radio. It stops until the link comes back.",
    sensor: "Break a machine's camera or lidar. It drives carefully to the workshop.",
    blast: "Set off a blast. Everyone leaves the zone before it fires.",
    nogo: "Draw a zone the machines must keep out of.",
    slow: "Draw a zone with a lower speed limit.",
    road: "Draw a new road. Through rock, it becomes a digging job.",
    erase: "Remove something you drew.",
  },
  tabs: {
    events: "Everything that happened, newest at the bottom.",
    ask: "Ask a question about the run. Answers cite the moments they come from.",
    blackbox: "A snapshot of what a machine knew at every emergency stop or near miss, with a replay.",
    decisions: "Every quick choice the machines asked about, and how sure the answer was.",
    productivity: "Where each machine's time went: working, driving, waiting.",
    business: "What this work costs with autonomous machines compared with drivers.",
    about: "This overview.",
  },
  layers: {
    paths: "The route each machine plans to drive.",
    sensors: "How far and where each machine can see.",
    tracks: "People and objects the fleet thinks are there.",
    freshness: "How long since someone last looked at each spot.",
    reservations: "The squares machines have booked to drive onto next.",
    labels: "Machine names over the map.",
    eye: "One machine's camera view, with what it detected.",
    belief: "The whole map as the fleet believes it is.",
  },
} as const;

// ------------------------------------------------------------ the dashboard tour

export interface TourStep {
  /** data-tour names of the elements to light up (their union). */
  targets: string[];
  title: string;
  text: string;
}

export const TOUR: readonly TourStep[] = [
  {
    targets: ["mission"],
    title: "1 · Tell the site what to do",
    text: "Write a job in plain words, or click a ready-made one, then press Plan & run. The planner turns it into a to-do list for the machines.",
  },
  {
    targets: ["trace", "tasks"],
    title: "2 · Watch the plan",
    text: "Here you see the to-do list the planner wrote and the checker's verdict. Tasks shows how far each job has got, and says why if one is stuck.",
  },
  {
    targets: ["map"],
    title: "3 · The live site",
    text: "Drag to turn the view, right-drag to move, scroll to zoom. Click a machine to follow it, or drag it to a spot to send it there.",
  },
  {
    targets: ["tools"],
    title: "4 · Make some trouble",
    text: "Drop a worker, a rockfall or a breakdown on the map, change the weather, or draw no-go zones and new roads. Then watch the fleet cope.",
  },
  {
    targets: ["layers"],
    title: "5 · X-ray glasses",
    text: "Show the planned routes, what the sensors cover, the squares machines have booked, or the map as the fleet believes it is.",
  },
  {
    targets: ["fleet"],
    title: "6 · What each machine is thinking",
    text: "Every card says in plain words what that machine is doing and why. Click one to follow it, and press Y to ask it “Why?”.",
  },
  {
    targets: ["hud"],
    title: "7 · The score",
    text: "Tonnes delivered, and the safety numbers: incidents should stay at 0. When a machine needs you, a question card pops up on the map.",
  },
  {
    targets: ["timeline", "tabs"],
    title: "8 · Rewind and dig deeper",
    text: "Click the timeline to go back to any moment and replay it exactly. The tabs hold the event log, questions about the run, safety snapshots and costs.",
  },
  {
    targets: ["brains", "time"],
    title: "9 · The brains and the clock",
    text: "The 🧠 button chooses who plans (an LLM, or offline rules) and who answers the machines' quick questions. Without API keys everything runs offline. Next to it, pause or speed time up to 32×.",
  },
  {
    targets: ["extras"],
    title: "10 · Ready-made tours and games",
    text: "▶ plays the 5-minute showcase, and 🎯 is the Challenge: break the fleet on a budget. ⋯ holds the shift report, share links, replays and reset. ❓ explains how it all works and brings this tour back.",
  },
];

/** A spotlight walk through the dashboard. */
export class Tour {
  private i = 0;
  private readonly shade = h("div.tour-shade");
  private readonly spot = h("div.tour-spot");
  private readonly pop = h("div.tour-pop");
  private readonly onKey = (e: KeyboardEvent): void => {
    const keys: Record<string, () => void> = { Escape: () => this.end(), ArrowRight: () => this.go(1), Enter: () => this.go(1), ArrowLeft: () => this.go(-1) };
    const f = keys[e.key];
    if (!f) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    f();
  };
  private readonly onResize = (): void => this.place();
  private readonly steps: TourStep[];

  constructor(
    private readonly root: ParentNode,
    private readonly onEnd: () => void = () => {},
  ) {
    // Skip steps whose elements aren't on screen (small layouts hide some panels).
    this.steps = TOUR.filter((s) => this.rect(s) !== null);
  }

  start(): void {
    if (!this.steps.length) return this.onEnd();
    document.body.append(this.shade, this.spot, this.pop);
    window.addEventListener("keydown", this.onKey, true);
    window.addEventListener("resize", this.onResize);
    this.shade.addEventListener("click", () => this.go(1));
    this.render();
  }

  end(): void {
    this.shade.remove();
    this.spot.remove();
    this.pop.remove();
    window.removeEventListener("keydown", this.onKey, true);
    window.removeEventListener("resize", this.onResize);
    this.onEnd();
  }

  private go(d: number): void {
    const n = this.i + d;
    if (n >= this.steps.length) return this.end();
    this.i = Math.max(0, n);
    this.render();
  }

  private render(): void {
    const s = this.steps[this.i]!;
    const last = this.i === this.steps.length - 1;
    this.pop.replaceChildren(
      h("div.tour-count", `${this.i + 1} / ${this.steps.length}`),
      h("h3", s.title.replace(/^\d+ · /, "")),
      h("p", s.text),
      h(
        "div.row",
        h("button.btn.small", { on: { click: () => this.end() } }, "Skip"),
        h("div.spacer"),
        this.i > 0 ? h("button.btn.small", { on: { click: () => this.go(-1) } }, "Back") : null,
        h("button.btn.small.primary", { on: { click: () => this.go(1) } }, last ? "Done" : "Next"),
      ),
    );
    this.place();
  }

  private rect(s: TourStep): DOMRect | null {
    let r: { l: number; t: number; r: number; b: number } | null = null;
    for (const name of s.targets) {
      for (const el of this.root.querySelectorAll(`[data-tour="${name}"]`)) {
        const b = el.getBoundingClientRect();
        if (b.width < 4 || b.height < 4) continue;
        r = r ? { l: Math.min(r.l, b.left), t: Math.min(r.t, b.top), r: Math.max(r.r, b.right), b: Math.max(r.b, b.bottom) } : { l: b.left, t: b.top, r: b.right, b: b.bottom };
      }
    }
    return r ? new DOMRect(r.l, r.t, r.r - r.l, r.b - r.t) : null;
  }

  private place(): void {
    const s = this.steps[this.i];
    const r = s && this.rect(s);
    if (!r) return;
    const pad = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // Clamp the spotlight to the viewport so a tall panel doesn't push it off screen.
    const top = Math.max(pad, r.top - pad);
    const left = Math.max(pad, r.left - pad);
    const right = Math.min(vw - pad, r.right + pad);
    const bottom = Math.min(vh - pad, r.bottom + pad);
    Object.assign(this.spot.style, { top: `${top}px`, left: `${left}px`, width: `${right - left}px`, height: `${bottom - top}px` });
    // The card goes beside the spotlight, wherever there is most room.
    const pw = Math.min(340, vw - 24);
    const ph = this.pop.offsetHeight || 160;
    const room = { right: vw - right, left, below: vh - bottom, above: top };
    let x: number;
    let y: number;
    if (room.right >= pw + 24) [x, y] = [right + 14, top];
    else if (room.left >= pw + 24) [x, y] = [left - pw - 14, top];
    else if (room.below >= ph + 24) [x, y] = [left, bottom + 14];
    else if (room.above >= ph + 24) [x, y] = [left, top - ph - 14];
    else [x, y] = [(vw - pw) / 2, (vh - ph) / 2];
    x = Math.min(Math.max(12, x), vw - pw - 12);
    y = Math.min(Math.max(12, y), vh - ph - 12);
    Object.assign(this.pop.style, { left: `${x}px`, top: `${y}px`, width: `${pw}px` });
  }
}

// ------------------------------------------------------------ rendering

/** Refreshes one live "right now" line; false once the line is no longer on the page. */
export type LiveUpdate = () => boolean;

function trim(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function liveLine(sim: Simulation, level: Level, updates: LiveUpdate[]): HTMLElement {
  const el = h("div.lv-live", level.live(sim));
  updates.push(() => {
    if (!el.isConnected) return false;
    const t = level.live(sim);
    if (el.textContent !== t) el.textContent = t;
    return true;
  });
  return el;
}

/** The ladder of decision levels: slow and big-picture at the top, fast and close to the wheels at the bottom. */
export function renderLadder(sim: Simulation, updates: LiveUpdate[], compact = false): HTMLElement {
  return h(
    `div.ladder${compact ? ".compact" : ""}`,
    h("div.ladder-axis", h("span", "slower · bigger picture"), h("span.ladder-arrow"), h("span", "faster · closer to the wheels")),
    h(
      "div.ladder-steps",
      ...LEVELS.map((l) =>
        h(
          `div.lv.lv-${l.id}`,
          h("div.lv-head", h("span.lv-emoji", l.emoji), h("div", h("b", l.name), h("div.lv-tech", `${l.tech} · ${l.speed}`))),
          compact ? h("p", l.short) : h("p", l.eli5),
          compact ? null : h("details.lv-real", h("summary", "What really runs"), h("p", l.real)),
          liveLine(sim, l, updates),
        ),
      ),
    ),
  );
}

export const TECH_NOTES: ReadonlyArray<[string, string]> = [
  ["Why this demo", "Real autonomous fleets need more than a clever model. They need typed interfaces between AI and machines, deterministic safety, traffic management, honest perception and a human in the loop when the system is unsure. This is a small, end-to-end version of that stack."],
  ["Two speeds of thinking", "The mission planner (System 2) is an LLM that outputs a typed task graph via structured outputs. A strict schema plus a semantic validator (routes, capacities, materials, dependencies) rejects bad plans and feeds the errors back for repair. Per-machine decisions (System 1) are small typed questions answered by a rule engine, Claude, or a dedicated decision model like Jev, each with a confidence. Below a threshold the question goes to a remote operator."],
  ["No AI in the control loop", "Work is allocated by a contract-net auction, paths by A* on the fleet's shared map, traffic by cell reservations and one-lane corridor locks with deadlock breaking. A deterministic safety layer stops machines near perceived people and always overrides."],
  ["Honest perception", "Machines never read ground truth for dynamic things. Sensors have range, field of view, occlusion, noise, misclassification and ghosts; detections from every machine (and the drone) are fused into shared tracks. The machine's-eye view (E) shows one machine's raw detections next to the truth; the fleet's-belief view (B) shows the whole map as the fleet knows it."],
  ["Degrading safely", "Dust, rain and darkness shorten sensor reach, and wet roads lengthen the stop zone, so machines slow to stop within what they can still see. Battery-electric trucks plan their charging around grid peaks: they top up before one, and during one work down to a smaller reserve. A machine with a failed lidar or camera drives in cautious mode to the workshop, with the drone flying ahead of it to watch the road: the drone's view goes on the shared map, and the safety layer reads that map. A machine that loses its radio link finishes the one cell it holds and stops; its work goes back to the auction until the link returns. A 360° proximity ring covers the cameras' blind spots."],
  ["Traffic that flows", "Machines keep right on two-lane roads and plan around the cells oncoming machines are about to use, so they pass without stopping. Trucks let the loader and the excavator go first instead of racing them up the one-lane ramp, and a ramp is claimed before a machine rolls into its mouth. npm run traffic measures it: head-on meetings went from 29 to 1 across six missions, and time machines stood waiting fell by two thirds."],
  ["Drawing on the map", "No-go zones, speed limits, new roads and machines sent to a spot are commands like any other: recorded, replayed, and part of a shared link. A drawn road through rock becomes a dig job; a held machine is out of the auction until released, and the tasks that miss it say so."],
  ["Business case", "The same work costed two ways: autonomous, as measured in this run (one remote operator, the kit per machine-hour), and manned (a driver per machine, with part of the shift lost to breaks and changeovers). Fuel is estimated from each machine's time working, driving and idling. Every assumption is editable on the tab."],
  ["Black box", "Every emergency stop, incident and near miss saves a snapshot of what that machine knew and did, including people within sensor range that no sensor had picked up. A clip rewinds the run to 15 s before and replays it through the machine's eye; since the snapshot is part of the deterministic state, the replay reaches the same entry."],
  ["Rounded turns", "Machines drive cell centre to cell centre, which is what safety, reservations and replays use. On screen, each corner of a path is drawn as a short curve and the machine points along it, so turns look like a vehicle's, not a pivot; the drawn position is never more than about a quarter of a cell from the simulated one."],
  ["Two sites", "The site picker switches between the quarry and an open-cut mine with two one-lane ramps. Only the site definition differs (layout, ramps, landmarks, presets and the planner's site facts); the fleet, traffic, safety and AI code is the same. Recordings and share links carry the site."],
  ["Shift report", "The report is built from numbered facts the simulation logged. Every sentence cites its facts. Claude may write it, but a check removes any sentence that cites nothing or states a number its cited facts don't contain, so it can word things, not invent them. Ask the log works the same way for any question about the run, and its citations rewind the timeline to the moment they describe."],
  ["Learning from the operator", "Every hand-over pairs the engine's answer with the operator's. Where the operator kept agreeing, the Decisions tab suggests a lower hand-over threshold for that kind of decision and how many calls it would have saved; applying it is a recorded command. Decisions about people are never relaxed this way."],
  ["Fuel and maintenance", "Machines burn fuel and run warm. Below a reserve plus one typical job a machine takes no new work and refuels. A hydraulic fault shows as a rising oil temperature: from 85 °C no new work, at 95 °C it is pulled off work with a predicted time to failure and sent to the workshop. Left alone, it fails at 110 °C."],
  ["Blasting", "A declared blast puts up an exclusion zone the planner treats as a hard no-go. Machines inside drop work that keeps them there and drive out; work behind the barrier waits off the ramp. The shot fires after the countdown only if no machine or person is inside, and it is held (then postponed after 3 minutes) otherwise. The all-clear comes 15 s after the shot."],
  ["Manned machines", "The water truck (key m) is driven by a person. The controller knows only its GPS position, not its intent, so autonomous machines won't take a cell it is about to enter, brake when it heads their way and back off to their own cell to let it pass. Take control of any ground machine to drive it yourself: its job goes back to the auction and the fleet treats it the same way. A driver assist still stops you before a person, a machine or a bank."],
  ["Explainable", "Why? (Y) answers from facts read off a machine's typed state (its job, who holds the cell it waits for, safety tracks, link, weather, last decision) and cites them. An LLM can phrase the answer, but only from those facts."],
  ["Forking the future", "A run is a pure function of its seed and timed commands, so any moment can be rebuilt and played forward. 🔮 Compare options forks the site and plays each plan variant to the end in parallel workers before anything moves; the timeline rewinds to any moment and replays it exactly until you change something. The challenge scores your sabotage against the undisturbed run, forecast the same way."],
  ["Deterministic and replayable", "The simulation is a pure function of (seed, timed commands). Plans and decisions enter as commands, so every run can be exported and replayed exactly without calling a model again."],
];

function techNotes(): HTMLElement {
  return h("details.tech-notes", h("summary", "For engineers: the technical notes"), ...TECH_NOTES.map(([t, p]) => h("p", h("b", `${t}. `), p)));
}

const SCREEN_NAMES = {
  tools: { select: "Select", person: "👷 Worker", debris: "🪨 Rockfall", break: "🔧 Breakdown", radio: "📡 Radio loss", sensor: "👁 Sensor fault", blast: "💥 Blast", nogo: "🚧 No-go zone", slow: "🐢 Slow zone", road: "🛣 Road", erase: "✖ Erase" },
  tabs: { events: "Event log", ask: "💬 Ask", blackbox: "🛑 Black box", decisions: "Decisions", productivity: "Productivity", business: "💰 Business case", about: "How it works" },
  layers: { paths: "paths", sensors: "sensors", tracks: "fleet beliefs", freshness: "freshness", reservations: "reservations", labels: "labels", eye: "👁 machine's eye", belief: "🧠 fleet's belief" },
} as const;

function screenGlossary(): HTMLElement {
  const group = <K extends keyof typeof SCREEN>(k: K, title: string) =>
    h(
      "div.gl-group",
      h("h4", title),
      h("dl", ...Object.entries(SCREEN[k]).flatMap(([id, text]) => [h("dt", (SCREEN_NAMES[k] as Record<string, string>)[id] ?? id), h("dd", text)])),
    );
  return h("div.glossary", group("tools", "Map tools"), group("layers", "Layers"), group("tabs", "Tabs"));
}

export interface GuideActions {
  tour: () => void;
  showcase: () => void;
}

/** The full guide, for the ❓ Guide window. */
export function renderGuide(sim: Simulation, updates: LiveUpdate[], act: GuideActions): HTMLElement[] {
  return [
    h(
      "p.guide-lede",
      "Eight machines run this quarry by themselves: trucks, loaders, an excavator and a drone. You tell them what you want. They work out the rest, and stay safe while they do it. Here's how, without the jargon.",
    ),
    h("div.row", h("button.btn.small.primary", { on: { click: act.tour } }, "🧭 Tour the dashboard"), h("button.btn.small", { on: { click: act.showcase } }, "▶ Watch the showcase")),
    h("h2", "Five levels of deciding"),
    h(
      "p.muted",
      "Nobody in the fleet decides everything. Each decision is made by the slowest level that has time for it and the fastest level that needs it. Problems a level can't solve go up: a machine that isn't sure asks you. Safety goes down: the reflex at the bottom beats everything above it.",
    ),
    renderLadder(sim, updates),
    h("h2", "The big ideas"),
    h(
      "div.ideas",
      ...IDEAS.map((i) => h("div.idea", h("h3", h("span.lv-emoji", i.emoji), i.title), h("p", i.eli5), h("details.lv-real", h("summary", "The real thing"), h("p", i.real)))),
    ),
    h("h2", "What's on the screen"),
    screenGlossary(),
    techNotes(),
  ];
}

/** The How it works tab: the ladder in one row, and the way into the full guide. */
export function renderAboutTab(sim: Simulation, updates: LiveUpdate[], act: GuideActions & { guide: () => void }): HTMLElement {
  return h(
    "div.about",
    h(
      "div.about-head",
      h("p", "Five levels decide what happens on site, from your wish at the top to the safety reflex at the bottom."),
      h("div.row", h("button.btn.small.primary", { on: { click: act.guide } }, "📖 Explain it simply"), h("button.btn.small", { on: { click: act.tour } }, "🧭 Tour the dashboard")),
    ),
    renderLadder(sim, updates, true),
    techNotes(),
  );
}
