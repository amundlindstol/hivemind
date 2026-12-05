# Open questions for Amund

Questions that came up while building autonomously. Nothing here blocks the work:
each one lists the default I picked so you can just confirm or override.

## 1. Jev API shape is a guess

I couldn't load typesafe.ai docs from the build environment (fetch was blocked), so
`server/jev.ts` sends my best guess at the request body:
`{ model: "jev-latest", state, queries: [{ name, question, type: { enum } }] }` to
`POST https://api.typesafe.ai/v1/systemone`, and parses the reply defensively
(`extractDecision` accepts several plausible shapes).

- **Default:** keep the guess, clearly marked UNVERIFIED in code and README. The UI
  disables the Jev button unless `TYPESAFE_API_KEY` is set.
- **Need from you:** if you have early access, paste one real request/response pair
  (or the docs page) and I'll make the adapter exact.

## 2. The LLM paths are untested against the live API

There was no `ANTHROPIC_API_KEY` in the build environment. The Claude planner and
Claude decision engine type-check against the SDK and the server answers 503
cleanly without a key, but no real call was made.

- **Default:** offline planner + rules engine are the zero-config experience; Auto
  mode picks the LLM when the server reports a key.
- **To do on your side:** put a key in `.env`, run `npm run dev`, try a few prompts.
  Watch the planner trace panel: it shows each attempt, validator errors and cost.

## 3. Which model for the planner?

- **Default:** `claude-haiku-5-5` for both planner and decisions (cheapest; a
  mission costs a fraction of a cent). `PLANNER_MODEL` in `.env` switches it, e.g. to
  `claude-sonnet-5-5` if Haiku plans badly on tricky prompts.

## 4. Where should this be hosted?

The front end is static (Vite build). The API is one small Node process.

- **Default:** nothing deployed. The build serves `dist/` from the same Node server
  (`npm run build && npm start`), so any single-container host works
  (Fly.io, Railway, Render, a small VPS). There's a `Dockerfile` for that (tested:
  builds, serves the app and the API on port 8787). A static-only deploy (GitHub Pages,
  Netlify) also works: the UI falls back to offline mode when `/api` is missing.
- **Ready to go:** `.github/workflows/pages.yml` deploys the static, offline-mode
  demo to GitHub Pages. It only runs when you start it by hand (Actions tab → "Deploy
  static demo to Pages"), after setting Settings → Pages → Source to "GitHub
  Actions". Note: Pages on a private repo needs a paid GitHub plan.
- **Question:** do you want a public link with your API key behind the rate limiter
  (60 requests per IP per hour plus a daily cap), or offline-only for the public
  link and live AI only when you demo it yourself?
- **If you host it behind a proxy** (Fly, Railway, Render all are), set
  `TRUST_PROXY=1`, or every visitor shares the proxy's IP and one hourly limit.

## 5. How "Hive-specific" should the framing be?

I kept the site generic (a fictional Norwegian quarry, "Fjellbrudd") and didn't use
Hive Autonomy's name, logo or machine models anywhere in the app.

- **Default:** neutral demo; the README has a section on how it maps to the problems
  Hive works on (retrofit autonomy, mixed fleets, remote operation, safety).
- **Question:** do you want a short cover-letter style paragraph or a 2-minute
  screen-recording script aimed at them? (Easy to add.)

## 6. 3D vs 2D

- **Default:** Three.js 3D with procedural machines (no external assets, so no
  licensing questions and a small bundle). Runs fine in software rendering; on a
  laptop GPU it's smooth.
- If you'd rather have a crisp top-down 2D "operations map" (closer to a real fleet
  management UI), the sim is renderer-agnostic, so it can be added beside the 3D view.

## 7. Realism knobs

Picked for a lively demo rather than realism: 5 m cells, 30 t haulers, 10 t loader
bucket, 6 s cycles, people leave the work area after 60 s, the drone patrols haul
routes. All in `src/sim/fleet.ts`, `src/sim/site.ts` and the top of
`src/sim/simulation.ts`.

- **Default:** keep. Tell me if you want e.g. real-world speeds and a longer, calmer
  showcase.

## 8. Decision eval labels

`eval/cases.ts` holds 21 situations I labelled myself (acceptable and unsafe answers).

- **Default:** use them as-is to compare Claude and Jev once you have keys
  (`npm run eval`).
- **Worth 10 minutes of your time:** skim the labels. If you'd decide differently
  as an operator, change them; the point of the eval is that it encodes *your*
  judgement, not mine.

## 9. Should unanswered operator questions expire?

If nobody answers an operator card, the machine stays stopped (the safe default).
I added one exception: a question about a person or an unclassified object is
withdrawn once the fleet stops tracking it for 3 s, because the question no longer
makes sense. Rockfall questions never expire.

- **Default:** keep it that way. A real deployment might rather keep the card and
  log that the hazard cleared, so the operator still sees what happened.
- **Question:** would Hive's operators expect a timeout that picks a safe action
  (e.g. "wait") after N minutes, or should a stopped machine always need a human?

## 10. Recovering a machine that breaks down on the only route

A hauler that dies on the one-lane ramp blocks pile A completely. The haul task now
says `stalled: broken T1 blocks the only route. Repair or recover it.`, and the
other trucks hold off the ramp. Nothing else happens until you repair it.

- **Default:** keep it a human call (Breakdown tool → repair).
- **Question:** worth modelling recovery (another machine tows it off the route,
  slowly), or raising it as an operator card instead of a task note?

## 11. Forecasts assume the rule engine

🔮 Compare options and the challenge baseline play the future with the rule engine
deciding and a simulated operator answering after 3 s. That makes them exact when
the live engine is the rule engine, and an estimate when it's Claude or Jev (the
panel says so).

- **Default:** keep it. Calling an LLM for every decision in four parallel futures
  would be slow and cost money for an estimate.
- **Question:** worth an option to forecast with the live engine anyway, accepting
  the cost and latency?

## 12. Challenge scoring

1 point per second of delay, 10 per e-stop, 5 per AI decision, 20 per operator
hand-over, 1000 per safety incident. People can't be dropped within 1.5 cells of a
machine (they walk in; they don't appear underneath one). Maintenance repairs a
sabotaged machine after a minute so a run always finishes. In 126 drops 1–3 cells in
front of moving trucks the fleet had 0 incidents.

- **Default:** as above, personal best kept in the browser.
- **Question:** is the 1.5-cell drop rule too generous to the fleet for a demo whose
  point is that it's safe? Without it you could create unavoidable collisions,
  which says nothing about the autonomy.

## 13. Dust: how much slower?

With dust, each machine's sensor reach shrinks (ground machines lose up to 60%, the
drone 30%) and it drives at the speed that still lets it stop within what it can
see: `(reach − stop distance) / (full range − stop distance)`, never below 25%.
Heavy dust (80%) means trucks at about 30% speed, so a haul takes roughly twice as long.

- **Default:** that rule. It's simple to explain ("never outrun your sensors").
- **Question:** real sites often stop hauling in heavy dust instead. Should 80%+
  dust park the fleet, with an operator override?

## 14. Proximity ring

Ground machines now have a short (8 m), 360°, can't-classify proximity sensor. The
fuzz found two incidents where a truck resumed after a person walked into its
camera's blind spot; the ring closes that. It never feeds the shared map.

- **Default:** keep it. Real haulers carry radar or ultrasonic rings for this reason.
- **Question:** none, unless you'd rather show the blind-spot problem as a known
  limitation.

## 15. Radio loss behaviour

A machine without a link finishes the one cell it already holds and stops; its job
returns to the auction, its scans don't reach the shared map, other machines plan
around it, and it rejoins when the link returns. The drone hovers in place. The
📡 tool cuts the link for 30 s; it isn't part of the challenge budget.

- **Default:** as above.
- **Questions:** should a long outage (say 2 min) escalate to the operator, as a
  real fleet would send someone out? And should 📡 be a challenge sabotage?

## 16. "Why?" uses the decision model

With an API key, "Why?" sends the machine's facts (strings read off its state, no
ground truth) to the decision model (Haiku) and asks for 2–4 sentences that cite the
facts used. It's rate-limited like the other endpoints. Without a key the template
answer is shown.

- **Default:** template first (instant), then Claude's answer replaces it when it
  arrives, with the cited facts highlighted.
- **Question:** keep the template as the default even with a key, and make Claude an
  explicit "ask Claude" click, to save cost on a public demo?


## 17. Manned water truck and remote takeover

The water truck loops the main road on a fixed route; the fleet sees only its GPS.
Taking control of a machine aborts its job (back to the auction) and its cells are
held around its body while it moves. A driver assist stops the remote operator before
people, machines and impassable ground: it can't be switched off.

- **Default:** assist always on; the water truck is not a challenge sabotage; only
  one machine can be driven at a time; arrows steer relative to the driver, not the
  screen.
- **Questions:** should the assist be switchable (to show the fleet coping with a
  careless driver)? Should a remote-driven machine count against the challenge?
