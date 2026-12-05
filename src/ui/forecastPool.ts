/**
 * Runs forecasts in parallel Web Workers, one per variant (up to the core count).
 * Falls back to the main thread where workers are unavailable.
 */
import { type ForecastResult, forecast, type PlanVariant } from "../sim/fork";
import type { ForecastJob } from "../sim/forecast.worker";
import type { SiteId } from "../sim/site";
import type { TimedCommand } from "../sim/types";

export function runForecasts(
  origin: { seed: number; site: SiteId },
  commands: TimedCommand[],
  tick: number,
  variants: PlanVariant[],
  horizonTicks: number,
  onResult: (index: number, result: ForecastResult) => void,
): { cancel: () => void } {
  let cancelled = false;
  if (typeof Worker === "undefined") {
    let i = 0;
    const next = () => {
      if (cancelled || i >= variants.length) return;
      onResult(i, forecast(origin.seed, commands, tick, variants[i]!, horizonTicks, origin.site));
      i++;
      setTimeout(next, 0);
    };
    setTimeout(next, 0);
    return { cancel: () => (cancelled = true) };
  }
  const workers: Worker[] = [];
  const queue = variants.map((variant, id): ForecastJob => ({ id, seed: origin.seed, site: origin.site, commands, tick, variant, horizonTicks }));
  const n = Math.max(1, Math.min(variants.length, (navigator.hardwareConcurrency || 4) - 1));
  for (let w = 0; w < n; w++) {
    const worker = new Worker(new URL("../sim/forecast.worker.ts", import.meta.url), { type: "module" });
    workers.push(worker);
    const feed = () => {
      const job = queue.shift();
      if (!job) return worker.terminate();
      worker.postMessage(job);
    };
    worker.onmessage = (e: MessageEvent<{ id: number; result: ForecastResult }>) => {
      if (!cancelled) onResult(e.data.id, e.data.result);
      feed();
    };
    feed();
  }
  return {
    cancel: () => {
      cancelled = true;
      for (const w of workers) w.terminate();
    },
  };
}
