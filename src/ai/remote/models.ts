/** Models and prices, kept apart from the SDK so the page loads it only when a key is used. */
export const PLANNER_MODEL = "claude-haiku-5-5";
export const DECISION_MODEL = "claude-haiku-5-5";

/** USD per million tokens (input, output). Used only for the cost read-out in the UI. */
export const PRICES: Record<string, [number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-opus-5-5": [4, 20],
};

export function costUsd(model: string, input: number, output: number): number | null {
  const p = PRICES[model];
  if (!p) return null;
  return (input * p[0] + output * p[1]) / 1e6;
}
