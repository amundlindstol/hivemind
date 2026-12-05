/** Recordings: (seed, timed commands). Enough to replay any run exactly, AI output included. */
import { fingerprint } from "./sim/fingerprint";
import type { Simulation } from "./sim/simulation";
import { type SiteId, isSiteId } from "./sim/site";
import type { TimedCommand } from "./sim/types";

export interface Recording {
  format: "hivemind-recording";
  version: 1;
  seed: number;
  /** The demo site (absent in older files: the quarry). */
  site?: SiteId;
  createdAt: string;
  endTick: number;
  note: string;
  commands: TimedCommand[];
  /** Fingerprint of the state at endTick (absent in older files). A replay must reproduce it. */
  endHash?: string;
}

export function makeRecording(sim: Simulation, note = ""): Recording {
  return {
    format: "hivemind-recording",
    version: 1,
    seed: sim.seed,
    site: sim.site.id,
    createdAt: new Date().toISOString(),
    endTick: sim.tick,
    note,
    commands: structuredClone(sim.recorded),
    endHash: fingerprint(sim),
  };
}

export function parseRecording(json: unknown): Recording {
  const r = json as Partial<Recording>;
  if (r?.format !== "hivemind-recording" || r.version !== 1 || typeof r.seed !== "number" || !Array.isArray(r.commands)) {
    throw new Error("Not a hivemind recording (v1).");
  }
  if (r.site !== undefined && !isSiteId(r.site)) throw new Error(`Unknown site "${String(r.site)}" in the recording.`);
  return r as Recording;
}

export function downloadJson(name: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
