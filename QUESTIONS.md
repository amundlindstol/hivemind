# Open questions for Amund

Questions that came up while building autonomously. Nothing here blocks the work:
each one lists the default I picked so you can just confirm or override.

## 1. Jev API shape is a guess

I couldn't load typesafe.ai docs from the build environment (fetch was blocked), so
`src/ai/remote/jev.ts` sends my best guess at the request body:
`{ model: "jev-latest", state, queries: [{ name, question, type: { enum } }] }` to
`POST https://api.typesafe.ai/v1/systemone`, and parses the reply defensively
(`extractDecision` accepts several plausible shapes).

- **Default:** keep the guess, clearly marked UNVERIFIED in code and README. The UI
  disables the Jev button until a Jev key is pasted in the 🧠 menu.
- **Need from you:** if you have early access, paste one real request/response pair
  (or the docs page) and I'll make the adapter exact.

## 2. The LLM paths are untested against the live API

There was no `ANTHROPIC_API_KEY` in the build environment. The Claude planner and
Claude decision engine type-check against the SDK and are tested against a fake
Anthropic API (`tests/remote.test.ts`), but no real call was made.

- **Default:** offline planner + rules engine are the zero-config experience; Auto
  mode picks the LLM once a key is pasted.
- **To do on your side:** run `npm run dev`, paste a key in the 🧠 menu, try a few prompts.
  Watch the planner trace panel: it shows each attempt, validator errors and cost.

## 3. Which model for the planner?

- **Default:** `claude-haiku-5-5` for both planner and decisions (cheapest; a
  mission costs a fraction of a cent). `PLANNER_MODEL` in `src/ai/remote/models.ts`
  switches it, e.g. to `claude-sonnet-5-5` if Haiku plans badly on tricky prompts.

## 4. Where should this be hosted?

*Superseded by 32: there is no server any more; GitHub Pages publishes it.*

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

## 18. Blasting

A blast is declared with a 15 m zone (radius 3 cells) and a 30 s countdown; it fires
when the countdown is over and the zone is empty, is held while anything is inside,
and is postponed after 3 minutes held. The all-clear is 15 s after the shot. A
blast within reach of a pile adds 120 t; one fly-rock lands on a road inside the zone.
The "is anything inside" check uses machine positions and real people (the
shot-firer's guards), not the fleet's perception.

- **Default:** fixed radius and countdown in the UI; one blast at a time; the
  drone ignores the zone; no blast in the challenge.
- **Questions:** should radius and countdown be adjustable in the UI? Should a real
  re-entry inspection (say, by the drone) be required before the all-clear? Should
  the LLM planner be able to schedule a blast as part of a mission?

## 19. Fuel and predictive maintenance

Fuel burns with speed, load and work; the starting levels are fixed per machine
(T3 at 30% so a refuel shows up in the first mission). Trucks need 25% to take a
new trip, loaders and the excavator 20%; a loader or excavator below 10% mid-job is
relieved. A fuel bay (two pumps) was added on a spur off the main road by the depot.
Oil temperature follows the work with a 50 s time constant; a fault adds 55 °C to
where it settles. Thresholds: 85 °C no new work (a loader hands over if another is
free), 95 °C pulled off work, 110 °C failure. Service takes 30 s at the workshop
door. Remote-driven machines aren't pulled: the operator sees the warning instead.

- **Default:** as above; faults only come from the 🌡 button (and the fuzz).
- **Questions:** should faults also appear on their own (a seeded wear model)?
  Should fuel and temperature be in the LLM planner's context, so it can say "T3
  will refuel first"?

## 20. Learning from operator overrides

Suggestions need 4 answered hand-overs with a real engine answer for that kind of
decision. The suggested threshold is the lowest engine confidence the operator
agreed with that is above every override's confidence (rounded down to 0.01, not
below 0.3), and only if it saves at least 3 calls. Hazard responses (people) are
never relaxed. Thresholds are per decision kind, not per engine.

- **Default:** suggest only; a click applies it (a `setThreshold` command, so it
  replays). No automatic tightening when the operator overrides: the note says to
  keep handing those over.
- **Questions:** should thresholds be per engine too (Claude vs rules vs Jev)? Should
  the learning persist across sessions (e.g. saved in the browser)?

## 21. Shift report

Facts come from metrics, tasks, per-machine stats and a journal of notable events
(up to 4000; older ones are dropped and the report says from when it counts).
Claude's version uses the decision model (cheap) and is checked in the browser:
sentences without citations, with unknown citations or with a number not found in
their cited facts are removed and listed. Numbers written as words are not checked.

- **Default:** template immediately, Claude's version replaces it when it arrives
  (if a key is pasted).
- **Questions:** should the report cover the whole session or only the last
  mission? Should it be downloadable at the end of a shift?

## 22. Second site: open-cut mine

Same grid size (48 × 32) and the same fleet, so the camera, fuzz and challenge
work unchanged. Two one-lane ramps (each its own corridor), the crusher east, the
spoil dump west, a rockfall on the main road between the ramps. Pile and dump ids
are the same as the quarry's (A, B, C, crusher, spoil), so prompts carry over;
zone ids differ where the layout does (west-ramp, east-ramp, pit-road,
crusher-road). The planner gets the layout's site facts from a fixed table chosen
by id, so the API still accepts no free text into the system prompt.

- **Default:** the quarry; `?site=mine` or the header picker for the mine. The
  showcase always runs on the quarry (its script places people and debris on
  quarry roads). Recordings without a site field replay on the quarry.
- **Fuzz limit:** mine runs get 3000 s instead of 2000 s. With "avoid the west
  ramp", a machine in the west of the pit leaves by the east ramp and drives round
  the rockfall to the fuel bay in the far west; two seeds of 300 took 2160 s and
  2745 s (dust, breakdowns, 11 hand-overs) without stalling. A second fuel bay in
  the east would shorten that; left out to keep the layout simple.
- **Questions:** is a two-ramp pit the right second site, or would a different
  kind of operation (e.g. a road-building site or a port yard) show more? Should
  sites be loadable from a file (a site editor) rather than built in code?

## 23. Black box

Triggers: e-stop start, safety incident, and near miss (ground truth: a moving
machine above about 5 km/h within 7 m of a person, not manually driven; once per
person and machine per 30 s). Snapshots are capped at 300 per run.

- **Default:** near misses count in metrics and the shift report but don't change
  behaviour. Clips run 15 s before to 5 s after, at 1×.
- **Questions:** what distance should count as a near miss on a real site (7 m is
  a guess)? Should near misses between two machines count too?

## 24. Business case numbers

Defaults (all editable, saved in the browser): diesel €1.60/L, driver €55/h,
remote operator €65/h supervising one fleet, autonomy kit €14 per machine-hour,
15% of a manned shift lost, 16 h/day manned against 20 h/day autonomous, 250
days, 2.68 kg CO₂/L. Fuel per class (L/h working/driving/idling): truck 22/32/5,
loader 26/18/5, excavator 24/14/4. Fuel is the same in both columns.

- **Default:** euros. The manned column uses the run's own cycle times (no claim
  that autonomy drives faster or more economically).
- **Questions:** what kit cost and operator ratio should a pitch to a customer
  use? Would NOK and Norwegian wages be better for the audience?

## 25. Rain and night

Rain (0–100%) takes up to 15% of a ground machine's sensor reach (30% for the
drone), lengthens the stop zone by up to 30% and cuts top speed by up to 15%.
Night takes 20% of a ground machine's reach (15% for the drone: lidar and
thermal work in the dark) and doesn't change grip. Reach never drops below 20%,
speed never below 25%.

- **Default:** one combined model for all ground machines; no wet-road slip on
  ramps, no wipers or sensor cleaning, no time of day (night is a switch).
- **Questions:** would a day–night cycle over a long shift be worth it (the
  business case could then count night shifts)? Should heavy rain close the
  ramps, as some sites do?

## 26. Sensor faults

Lidar out: reach × 0.5 (cameras only). Camera out: reach × 0.8, three in four
people come out as "unknown", unknown objects count as people for the speed
limit, and speed is capped at 60%. Repair: the trip under way is finished, then
30 s in the workshop. The drone escorts one machine at a time, flying three cells
ahead; within 4 cells of it the machine drives at weather speed.

- **Default:** the machine knows at once that a sensor failed (self-diagnosis);
  no gradual degradation such as a dirty lens.
- **Questions:** should a machine with no camera stop work entirely on a site with
  people, rather than drive cautiously? Should the operator be asked first?
- **Known:** the fuzz's quiet-task check flags one quarry seed of 150 (seed 31):
  haul-b goes 6 minutes without a delivery after a radio loss and a breakdown,
  each with a load on board (leftover loads are tipped and don't count), and its
  loader breaking down. Each event is in the log, but the task card doesn't say
  why it is quiet. The fleet is not stuck; the mission finishes.

## 27. Ask the log

The facts sent with a question: the shift report's facts, then the newest notable
events, decisions (last 40) and black-box entries (last 40), up to 260 facts of
400 characters each (about 25k tokens at most). Traffic, auction and perception
events are not included; the journal skips them. The decision model (the fast one)
answers, at low effort.

- **Default:** one question at a time, no follow-ups (each question is answered on
  its own). Not tested against the live API in this environment (no key); the
  request and the fact check are covered by tests.
- **Questions:** would follow-up questions (a short chat) be worth the extra
  tokens? Should answers be able to cite the black box clip directly (play it)?

## 28. Electric haulers

All four trucks switch together (one toggle); loaders and the excavator stay
diesel. Packs of 500 kWh; drain 1.5× a diesel tank's at game speed, 2.2× on a ramp
climb, 60% back on a ramp descent. The chargers are the fuel bay's two spots at
600 kW, sharing a connection worth 1.5 chargers (0.6 during a peak). The grid peaks
from minute 5 to 8 of every 10 of site time, at 3× the price. Business case: 0.10
per kWh off-peak, 0.03 kg CO₂ per kWh, 170 kWh/h driving, 60 working, 4 idling.

- **Default:** a fixed peak schedule, rather than a price feed. Trucks don't skip a
  trip to save charge; they go when they are free.
- **Questions:** mixed fleets (some diesel, some electric) and per-truck switching?
  Would a site run on a real day-ahead price curve be more convincing than a
  repeating peak?

## 29. Fuel bay or workshop cut off

Found by the fuzz (mine, seed 42): blast fly-rock on the fuel bay and the workshop,
and the only excavator low on fuel and with a hydraulic fault. It waited for a bay
it couldn't reach instead of clearing the rock, and broke down. Now a machine whose
bay has no route on the fleet's map stays in the auction (and drops a trip to it),
so the excavator clears the way first.

- **Default:** a machine keeps working on low fuel (tanks never run completely dry
  in the simulation) or hot oil while its bay is cut off.

## 30. Drawing on the map

No-go and slow zones are rectangles (one drag); roads are a painted stroke, at
most 80 cells, of which at most 8 rock cells become one dig job (more would keep the
excavator busy for minutes). A slow zone is half speed and caps the speed rather
than multiplying with the weather's slowdown. A machine dragged somewhere stays
until released; there is no timer. Zone ids count the zones drawn so far
(`z1`, `z2`, …), from the recorded commands, so a rewind or replay agrees.

- **Default:** drawing is off in the challenge and in replays.
- **Default:** a machine boxed in by a no-go zone crosses it (the shortest way,
  never through a blast zone) rather than wait. The fuzz found the case: an
  operator drove a truck into a pocket off the north road while the mission said
  to avoid it.
- **Default:** the fuzz limit is now 4000 s of site time on both sites; scenarios
  with breakdowns, bad weather and operator drawings piled up can take that long,
  and the silent-stall check still catches any unexplained stall.
- **Questions:** should the slow zone's speed be adjustable (a slider on the zone)?
  Polygons instead of rectangles? Should a held machine be released automatically
  when the mission ends?

## 31. Smoother traffic

Measured with `npm run traffic` (six preset missions, both sites): head-on
meetings 29 → 1, machine-seconds stood waiting on the way 742 → 247, total mission
time 1785 → 1666 s.

- **Default:** keep right (as in Norway). On a road exactly two cells wide, a step
  along the left-hand lane costs 0.6 extra; a step against another machine's next
  16 planned steps costs 2.5. Wider roads and open ground only get the second.
- **Default:** a truck going to a pile waits at its start while it would reach the
  pile more than 3 s before that pile's loader, or would reach a one-lane ramp
  before a loader or an excavator (going to clear) that needs it. Never more than a
  minute, and never while standing in or at the mouth of a ramp. Once it sets off it
  doesn't stop to let anyone pass.
- **Default:** a machine claims a one-lane ramp before stepping into its mouth and
  keeps the claim while it stands there.
- **Question:** the excavator is slow, so trucks behind it on the ramp to the north
  road crawl. Would a passing place halfway up the ramp be a fair site change?

## 32. Browser only, no server

You asked for client only. The Node server, the Dockerfile, the Compose file for
Unraid, the Docker image workflow and the server tests are gone. The page calls
Anthropic itself with the key you paste in the 🧠 menu (the SDK's
`dangerouslyAllowBrowser`, which sends `anthropic-dangerous-direct-browser-access`).

- **Default:** no built-in key at all. Without a pasted key the site runs offline
  (keyword planner, rule engine), as before. The rate limiter and daily cap went with
  the server; your key's own spend limit is the cap now.
- **Default:** the `Deploy to Pages` workflow now runs after every green CI run on the
  default branch (it was manual). It fails until Pages is switched on (Settings →
  Pages → Source: GitHub Actions), and Pages from a private repo needs a paid plan.
- **Default:** Jev is also called from the browser. If TypeSafe's API doesn't allow
  calls from a web page (CORS), the call fails and the rule engine answers; the
  decision says so.
- **Default:** `npm run eval` still scores Claude and Jev from the command line, with
  keys in `.env`.
- **Question:** your Unraid container is now orphaned (no new images get built). Stop
  and remove the `hivemind` stack there, or would you like a tiny static-file container
  (nginx serving `dist/`) to keep a copy at home?

## 33. Rock from a rockfall goes somewhere

Before, the excavator dug a rockfall and the rock simply vanished. Now it digs the rock
into a truck, which tips it at the spoil dump, and the road opens cell by cell.

- **Default:** 7 t of rock per debris cell (the 2×2 rockfalls are 28 t: one
  truckload). Bucket 4 t every 6 s.
- **Default:** a truck is sent once the excavator is at the face, not before: sent
  earlier, it parked in the excavator's way on the one-lane ramp. Meanwhile the
  excavator breaks up the rock.
- **Default:** clearing comes before hauling. A free truck goes first; failing that,
  an empty truck still on its way to a pile is called off (its trip goes back to the
  auction). A loaded truck is never used.
- **Default:** if no truck in the fleet could reach the excavator for 30 s (all
  broken or cut off), the excavator carries each bucket to the nearest open ground
  off the road (never a road, a ramp or anyone's spot) and leaves a heap of rock
  there. The heaps stay.
- **Cost:** missions with a rockfall take a little longer (traffic benchmark: quarry
  rockfall mission 269 → 302 s; mine 257 → 260 s).
- **Note:** runs recorded before this change no longer replay to the same end state;
  the app says so when one is opened.
- **Question:** should the heaps be cleared later (a tidy-up job when trucks are
  free)? Should rock from a blast or a rockfall feed the crusher instead?

## 34. Gentle braking and smoother routes

Machines drove at full speed until the cell ahead was taken, then stopped dead, so the
queue at the quarry ramp looked like a pile-up. Routes also zigzagged (T3 at 01:47 in the
quarry showcase took a left then a right for no reason).

- **Default:** each machine looks 3 cells along its path and keeps its speed low enough
  to stop, at 0.7 cells/s², before a cell held by another machine, rock, a manned vehicle
  or a ramp locked the other way. It still creeps at 0.12 cells/s or more while the next
  cell is free.
- **Default:** A* plans with the machine's heading; each 45° of turn costs 0.6 cells
  (0.25 left 24 jinks in the showcase, 0.4 left 15, 0.6 left 7). The drone is exempt.
- **Default:** an excavator digging rock on a one-lane ramp, and machines queued behind
  it, no longer hold the ramp's direction, so the truck coming for the rock gets in
  (fuzz seed 107 deadlocked without this).
- **Measured (quarry showcase, seed 7):** hard stops 40 → 11 (most left are the drone
  at its waypoints); jinks 48 → 7. Traffic benchmark total 1702 → 1752 s: gentle
  braking costs a little time.
- **Fuzz:** 149/150 on both sites, 0 incidents. The one flag on each is a 6-minute gap
  in one task's deliveries while the fleet served the other task; those runs finish.
- **Note:** recorded runs from before this change replay differently.
- **Question:** is 0.7 cells/s² (3.5 m/s²) the right comfort for loaded haul trucks? Real
  ones brake nearer 1–2 m/s²; braking that softly would slow the ramp further.

## 35. Following at the leader's speed

Asked: a faster machine stuck behind a slower one should drive at its speed rather than
catch up, brake and accelerate again, to save fuel.

- **Default:** when a cell ahead is held by a machine moving away along the same line,
  the follower's speed cap is √(v_lead² + 2·0.7·gap), with the gap to the leader minus two
  cells. It settles at the leader's speed about two cells (10 m) back.
- **Default:** braking energy is now measured: ½·m·(v₁² − v₂²) each time a machine slows,
  with m = empty mass (truck 70 t, loader and excavator 50 t, water truck 30 t) plus its
  load. It shows in the machine inspector ("MJ lost braking") and in `npm run traffic`.
- **Measured (benchmark missions, 4 seeds each):** braking while following 182 → 156 MJ
  (−15%). All braking 3173 → 3145 MJ (−1%). Mission times unchanged (traffic benchmark
  total 1752 s). Following is a small share: corners are about 55% of all braking (a
  machine slows to 15–50% speed for each turn), terrain changes (road to ground) about 15%,
  stopping at the end of a route or behind a stopped machine most of the rest.
- **Not changed:** the fuel gauge and the business case still estimate fuel from time
  spent working, driving and idling at typical rates, so they don't show this saving.
  Adding the braking energy on top would double-count what those rates already include.
- **Question:** should corners be taken faster, along arcs rather than cell centre to cell
  centre? That is where most of the braking energy goes.

Also fixed while getting the fuzz green (CI runs `npm run fuzz -- 100`; seed 17 failed):

- **Default:** an operator taking over a truck while it tips lets the tip finish, so the
  load counts as delivered. Before, the load was dropped and the task went quiet.
- **Default:** an excavator standing in as a loader hands over to a loader as soon as one
  is free (between trucks, never mid-load). Mine seed 42: 975 → 770 s.
- **Fuzz:** 150/150 on both sites, 0 incidents.
