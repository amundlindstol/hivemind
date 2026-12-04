/**
 * Deterministic rule-based decision engine. It is the default engine, the
 * offline fallback and the replay baseline. The confidence values are
 * hand-calibrated and deliberately humble in ambiguous situations, so that
 * low-confidence cases reach the remote operator.
 */
import type { DecisionRequest } from "../../sim/types";
import type { Decision, DecisionProvider } from "../decisions";

const num = (v: unknown, d = 0): number => (typeof v === "number" ? v : d);
const bool = (v: unknown): boolean => v === true;

export function decideByRules(req: DecisionRequest): Decision {
  const c = req.context;
  switch (req.kind) {
    case "hazard_response": {
      const stopped = num(c.stoppedSeconds);
      const detour = num(c.detourRatio, -1);
      const persons = num(c.personsNearby, 1);
      const trackConf = num(c.trackConfidence, 1);
      if (trackConf < 0.45) {
        return { choice: "wait", confidence: 0.45, rationale: "The person track is weak; I can't tell if it's real, so a human should look." };
      }
      if (num(c.personDistanceM, 99) < 5) {
        return { choice: "wait", confidence: 0.8, rationale: "The person is within 5 m: no manoeuvring next to them, stay put." };
      }
      if (persons >= 3) {
        return { choice: "request_operator", confidence: 0.9, rationale: `${persons} people nearby; this needs a human.` };
      }
      if (bool(c.rerouteAvailable) && detour > 0 && detour < 1.6) {
        return { choice: "reroute", confidence: 0.82, rationale: `A detour ${detour.toFixed(1)}x the normal route keeps a safe distance.` };
      }
      if (stopped < 25) {
        return { choice: "wait", confidence: 0.75, rationale: "People usually move on within half a minute; waiting is cheapest and safest." };
      }
      if (bool(c.rerouteAvailable) && detour > 0 && detour < 2.5) {
        return { choice: "reroute", confidence: 0.66, rationale: `Waited ${stopped.toFixed(0)} s; accepting a ${detour.toFixed(1)}x detour.` };
      }
      return { choice: "request_operator", confidence: 0.85, rationale: `Stopped ${stopped.toFixed(0)} s with no good detour.` };
    }
    case "unknown_object": {
      const hits = num(c.hits);
      const seenBy = num(c.seenByMachines, 1);
      const personVotes = num(c.personVotes);
      const debrisVotes = num(c.debrisVotes);
      const unknownVotes = num(c.unknownVotes);
      const conf = num(c.trackConfidence);
      if (personVotes > 0.3) {
        return { choice: "treat_as_obstacle", confidence: 0.88, rationale: "Some sensors classified it as a person: keep clear." };
      }
      if (debrisVotes > unknownVotes * 0.5 || (hits >= 6 && seenBy >= 2)) {
        return { choice: "treat_as_obstacle", confidence: 0.8, rationale: `Seen ${hits} times by ${seenBy} machine(s): likely a real object.` };
      }
      if (hits <= 4 && seenBy === 1 && conf < 0.6) {
        return { choice: "proceed_slowly", confidence: 0.62, rationale: "Few detections from a single sensor: probably a ghost, but pass slowly." };
      }
      return { choice: "treat_as_obstacle", confidence: 0.58, rationale: "Unclear object; erring on the side of caution." };
    }
    case "blocked_route": {
      const routeExists = bool(c.routeExists);
      const detour = num(c.detourRatio, -1);
      const exc = bool(c.excavatorAvailable);
      const debris = bool(c.debrisOnRoute);
      if (bool(c.clearingAlreadyPlanned)) {
        return routeExists
          ? { choice: "reroute", confidence: 0.82, rationale: "Clearing is already scheduled; take the detour meanwhile." }
          : { choice: "wait", confidence: 0.8, rationale: "Clearing is already scheduled; wait for it." };
      }
      if (!routeExists) {
        if (debris && exc) return { choice: "request_clearing", confidence: 0.86, rationale: "No route at all and the excavator can clear the debris." };
        if (debris) return { choice: "request_operator", confidence: 0.8, rationale: "No route and no excavator available." };
        return { choice: "wait", confidence: 0.5, rationale: "No route for an unclear reason; may be temporary traffic." };
      }
      if (debris && exc && detour >= 2) {
        return { choice: "request_clearing", confidence: 0.74, rationale: `The detour is ${detour.toFixed(1)}x; clearing pays off for the remaining trips.` };
      }
      if (debris && exc) {
        return { choice: "request_clearing", confidence: 0.66, rationale: `Detour of ${detour.toFixed(1)}x is acceptable short-term, but the road should be cleared.` };
      }
      return { choice: "reroute", confidence: 0.72, rationale: `Taking the ${detour.toFixed(1)}x detour.` };
    }
  }
}

export class RulesProvider implements DecisionProvider {
  readonly name = "rules" as const;
  async decide(req: DecisionRequest): Promise<Decision> {
    return decideByRules(req);
  }
}
