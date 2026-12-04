/**
 * "System 1": fast, typed, per-machine decisions with a confidence score.
 * Every engine (rules, Claude, Jev) implements the same interface, so they can
 * be swapped at runtime and compared on recorded situations.
 */
import type { DecisionRequest, ProviderName } from "../sim/types";

export interface Decision {
  choice: string;
  confidence: number;
  rationale: string;
}

export interface DecisionProvider {
  readonly name: ProviderName;
  decide(req: DecisionRequest, signal?: AbortSignal): Promise<Decision>;
}

/** Human-readable briefing for model-based providers. */
export function describeDecisionKind(kind: DecisionRequest["kind"]): string {
  switch (kind) {
    case "hazard_response":
      return "A ground machine's safety layer has stopped it because a person is close. The machine stays stopped while the person is within the stop distance regardless of your answer. 'wait' keeps it stopped and asks again later; 'reroute' plans a path that keeps a wide berth around the person; 'request_operator' hands control to a remote human operator.";
    case "unknown_object":
      return "The fleet's shared perception has an object it cannot classify on this machine's planned path. It may be a real obstacle (debris, a person partly hidden) or a sensor ghost. 'treat_as_obstacle' marks it blocked on the shared map so every machine plans around it; 'proceed_slowly' continues at 35% speed (the safety layer still stops for people); 'request_operator' asks a remote human.";
    case "blocked_route":
      return "Detected debris blocks this machine's normal route. 'reroute' accepts the detour; 'request_clearing' schedules the excavator to clear the debris (the machine reroutes or waits meanwhile); 'wait' holds and re-evaluates; 'request_operator' asks a remote human.";
  }
}

export const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
