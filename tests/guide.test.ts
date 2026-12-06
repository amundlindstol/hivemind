import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SPECS } from "../src/sim/fleet";
import { KIT, LEVELS, SCREEN, TOUR } from "../src/ui/guide";
import { Simulation } from "../src/sim/simulation";

// The plain-language guide must keep up with the app: every toolbar tool, tab and layer
// needs an entry. If this fails, add the new thing to SCREEN in src/ui/guide.ts.
const app = readFileSync(new URL("../src/ui/app.ts", import.meta.url), "utf8");
const ids = (block: RegExp) => [...(app.match(block)?.[1] ?? "").matchAll(/\["(\w+)",/g)].map((m) => m[1]!);

describe("the guide", () => {
  it("explains every tool, tab and layer on the screen", () => {
    const tools = ids(/const tools: Array<\[Tool, string\]> = \[([\s\S]*?)\];/);
    const tabs = ids(/const tabs: Array<\[Tab, string\]> = \[([\s\S]*?)\];/);
    const layers = ids(/const layerDefs[^=]*= \[([\s\S]*?)\];/);
    expect(tools.length).toBeGreaterThan(5);
    expect(tabs.length).toBeGreaterThan(3);
    expect(layers.length).toBeGreaterThan(3);
    expect(tools.filter((t) => !(t in SCREEN.tools))).toEqual([]);
    expect(tabs.filter((t) => !(t in SCREEN.tabs))).toEqual([]);
    expect(layers.filter((t) => !(t in SCREEN.layers))).toEqual([]);
  });

  it("points the tour only at parts of the dashboard that exist", () => {
    const names = new Set([...app.matchAll(/(?:"data-tour": "(\w+)"|dataset\.tour = "(\w+)")/g)].map((m) => m[1] ?? m[2]));
    for (const step of TOUR) for (const t of step.targets) expect(names, `tour target ${t}`).toContain(t);
  });

  it("has a live line for every decision level", () => {
    const sim = new Simulation({ seed: 1 });
    for (const l of LEVELS) expect(l.live(sim).length).toBeGreaterThan(0);
  });

  it("says what every kind of machine carries", () => {
    expect(Object.keys(SPECS).filter((k) => !(k in KIT))).toEqual([]);
  });
});
