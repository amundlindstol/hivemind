/**
 * Scripted showcase: a timed sequence of operator prompts and disruptions,
 * with captions. It drives the *live* simulation through the same commands a
 * user would issue, so it works with whichever AI engines are selected.
 */
export interface DirectorStep {
  at: number; // simulation seconds
  caption: string;
  action?: (api: DirectorApi) => void;
}

export interface DirectorApi {
  plan(prompt: string): void;
  person(x: number, y: number): void;
  debris(x: number, y: number): void;
  breakMachine(id: string): void;
  repair(id: string): void;
  select(id: string | null): void;
  /** Select the working ground machine nearest a cell and show its machine's-eye view. */
  lookFrom(x: number, y: number): void;
  layer(name: "sensors" | "freshness" | "paths" | "tracks" | "eye", on: boolean): void;
  tab(name: "events" | "decisions" | "productivity"): void;
}

export const SHOWCASE: DirectorStep[] = [
  {
    at: 0.5,
    caption: "The operator gives the site a goal in plain language. The planner turns it into a typed, validated task graph.",
    action: (a) => a.plan("Clear the rockfall on the north road and haul 240 t of gravel from pile A to the crusher with 4 trucks, then park."),
  },
  { at: 8, caption: "No AI drives the machines. Trucks bid for trips in an auction; loaders are assigned to piles; the excavator heads for the rockfall." },
  { at: 30, caption: "The one-lane ramp is a traffic-controlled corridor: one direction at a time, loaded trucks get right of way.", action: (a) => a.layer("paths", true) },
  {
    at: 55,
    caption: "A worker walks onto the haul road. Nobody told the fleet: it has to see them.",
    action: (a) => {
      a.person(14, 20);
      a.layer("sensors", true);
    },
  },
  {
    at: 62,
    caption: "Machine's eye: what the nearest machine actually sees. Boxes are its own detections, noise and doubt included. Cyan rings are the fused, shared map.",
    action: (a) => a.lookFrom(14, 20),
  },
  { at: 74, caption: "Any machine's sensors (or the drone overhead) update the shared map for everyone. One machine's miss is covered by another's sighting." },
  { at: 80, caption: "The safety layer is deterministic and always wins: machines stop near people, then decide (wait / reroute / ask a human) when the stop drags on." },
  {
    at: 110,
    caption: "A rockfall blocks the north haul road. Again, the fleet only knows once a sensor sees it.",
    action: (a) => {
      a.layer("sensors", false);
      a.layer("eye", false);
      a.select(null);
      a.debris(30, 8);
      a.debris(30, 9);
    },
  },
  { at: 125, caption: "The first truck to see it asks the fast decision engine: reroute (long detour), request clearing, wait, or call a human? Its answer comes back typed, with a confidence." },
  {
    at: 170,
    caption: "A hauler breaks down. Its trip goes back into the auction and the others route around it.",
    action: (a) => {
      a.breakMachine("T2");
      a.select("T2");
    },
  },
  { at: 200, caption: "Low-confidence decisions are handed to a remote operator. That's you: answer any pink card that appears.", action: (a) => a.select(null) },
  { at: 230, caption: "Hauler 2 is repaired and rejoins the auction.", action: (a) => a.repair("T2") },
  {
    at: 245,
    caption: "Toggle 'freshness' to see how recently each part of the site was observed. Dark areas are stale.",
    action: (a) => a.layer("freshness", true),
  },
  {
    at: 275,
    caption: "The Productivity tab shows where the fleet's time went: hauling, queueing at the loader, traffic and safety stops, and what the bottleneck is.",
    action: (a) => (a.layer("freshness", false), a.tab("productivity")),
  },
  { at: 300, caption: "Everything above was deterministic given the commands. Export the run and it replays exactly, AI answers included.", action: (a) => a.tab("events") },
];

export class Director {
  private index = 0;
  active = false;
  caption = "";

  constructor(private readonly steps: DirectorStep[]) {}

  start(): void {
    this.index = 0;
    this.active = true;
    this.caption = "";
  }

  stop(): void {
    this.active = false;
    this.caption = "";
  }

  /** Call every simulation tick with the current time. */
  update(seconds: number, api: DirectorApi): void {
    if (!this.active) return;
    while (this.index < this.steps.length && this.steps[this.index]!.at <= seconds) {
      const step = this.steps[this.index++]!;
      this.caption = step.caption;
      step.action?.(api);
    }
    if (this.index >= this.steps.length && seconds > this.steps[this.steps.length - 1]!.at + 25) this.stop();
  }
}
