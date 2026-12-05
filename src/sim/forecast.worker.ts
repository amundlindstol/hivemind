/// <reference lib="webworker" />
/** Runs one forecast off the main thread (see fork.ts). */
import { forecast, type PlanVariant } from "./fork";
import type { SiteId } from "./site";
import type { TimedCommand } from "./types";

export interface ForecastJob {
  id: number;
  seed: number;
  site: SiteId;
  commands: TimedCommand[];
  tick: number;
  variant: PlanVariant;
  horizonTicks: number;
}

self.onmessage = (e: MessageEvent<ForecastJob>) => {
  const j = e.data;
  const result = forecast(j.seed, j.commands, j.tick, j.variant, j.horizonTicks, j.site);
  (self as unknown as Worker).postMessage({ id: j.id, result });
};
