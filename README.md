# Hivemind

[![CI](https://github.com/amundlindstol/hivemind/actions/workflows/ci.yml/badge.svg)](https://github.com/amundlindstol/hivemind/actions/workflows/ci.yml)

**A fleet of autonomous site machines that coordinate live in the browser.** Haul
trucks, wheel loaders, an excavator and a survey drone share one quarry, one map and
one goal. You type the goal in plain language. An LLM turns it into a typed,
validated task graph. Deterministic code runs the fleet. A fast decision engine
handles ambiguous moments, and anything it isn't confident about goes to you, the
remote operator.

![The console mid-showcase: the excavator clears a rockfall that a truck just reported, while haulers keep cycling](docs/screenshot.png)

```
"Clear the rockfall on the north road and haul 240 t of gravel from pile A
 to the crusher with 4 trucks, then park."
```

![architecture: prompt → System 2 planner → validator → fleet controller → machines; System 1 decisions with operator hand-over](docs/architecture.svg)

## Why it's built this way

Real autonomous fleets don't fail because the model isn't clever enough. They fail
at the seams: free-form AI output reaching actuators, a perception stack that
over-trusts itself, traffic deadlocks on a single-lane ramp, nobody to ask when the
system is unsure. This demo is a small end-to-end version of the stack around the
model, and every layer is deliberately boring where it should be.

| Layer | What it does | AI? |
| --- | --- | --- |
| **System 2: mission planner** | Natural language → typed `MissionPlan` (haul / clear / survey / park tasks with dependencies, no-go zones). Claude via structured outputs, or an offline parser. | LLM, slow, rare |
| **Validator** | Strict zod schema, then semantic checks against the live site: routes exist on the fleet's map, materials match dumps, piles aren't over-committed, no cycles, no-go zones respected. Errors are fed back to the LLM for repair (max 3 attempts). | No |
| **Fleet controller** | Contract-net auction for trips, loader/excavator assignment, A* on the *shared known map*, cell reservations, one-lane corridor locks with fairness, keep-right lanes, who-goes-first at departure, deadlock breaking (yield, pull aside, back out of the ramp). | No |
| **Perception** | Each machine has range, field of view, occlusion, noise, misclassification and ghost detections. Detections are fused into shared tracks; debris enters the map only when seen. The drone patrols to keep the map fresh. | No (simulated sensors) |
| **Safety layer** | Deterministic stop/slow zones around *perceived* people with hysteresis. Always overrides job logic. A ground-truth incident counter checks it (fuzzed: 0 incidents). | No |
| **System 1: typed decisions** | Small closed questions ("person 12 m ahead and I've been stopped 8 s: wait, reroute or call the operator?") answered with an enum choice and a confidence, by rules, Claude or Jev. Below 0.55 confidence → remote operator. | Fast model or rules |

Every AI output enters the simulation as a **command** with a tick number, so a run
is a pure function of `(seed, commands)`. Export a run and it replays bit-for-bit
without calling any model again; the recording carries a fingerprint of the final
state, and the app checks that the replay reproduces it.

## Run it

Needs Node 22 or newer.

```bash
npm install
npm run dev          # web on :5173, API on :8787
```

Open http://localhost:5173. A first visit shows a short welcome: take the one-minute
tour of the dashboard, watch the showcase, or start playing. **❓ Guide** (key `?`)
explains how the simulation works in plain words, level by level, from your request
down to the safety reflex; the technical notes are folded underneath.

Without any keys everything works offline: the planner is a deterministic parser and
decisions come from the rule engine. To use real models, copy `.env.example` to
`.env` and set:

- `ANTHROPIC_API_KEY`: Claude for the planner and as a decision engine
  (`PLANNER_MODEL` defaults to `claude-haiku-5-5`).
- `TYPESAFE_API_KEY`: TypeSafe AI's Jev System One model as a decision engine.
  **The request format in `server/jev.ts` is unverified** (see QUESTIONS.md).

**Your own key, just for a demo.** No key on the server? Open the 🧠 menu, paste an
Anthropic key under "Your own key" and pick how long to keep it (30 min, 2 or 8 hours).
It is checked with a free call, then kept only in that browser tab (sessionStorage):
it is gone when the tab closes, the time runs out, or you press Forget now. Each AI
call sends it to this site's own server, which uses it for that call only and never
stores or logs it; calls on your key skip the server's rate limit. Use a key with a
spend limit and revoke it afterwards, and put the site behind HTTPS if it's reachable
from the internet (the menu warns on plain http).

With the server's own keys, the browser never sees a key. The server is a thin proxy: it builds the prompts
itself from a validated site brief, rate-limits per IP and has a daily cap. Behind a
reverse proxy, set `TRUST_PROXY=1` so the limiter sees the real client address.

Production: `npm run build && npm start` serves the built app and the API from one
Node process. Or as a container:

```bash
docker build -t hivemind .
docker run -p 8787:8787 -e ANTHROPIC_API_KEY=... hivemind   # http://localhost:8787
```

### On a home server (Unraid), updating itself

Every push to the default branch that passes CI is built into
`ghcr.io/amundlindstol/hivemind:latest` (workflow `Docker image`).
`docker-compose.yml` runs that image plus a Watchtower that checks for a new one
every 5 minutes and restarts Hivemind on it. It touches nothing else on the server.

1. On Unraid, install the **Docker Compose Manager** plugin (Apps tab), then
   Docker → Compose → Add New Stack, named `hivemind`.
2. Paste `docker-compose.yml` as the stack's compose file, and fill its `.env`
   from `.env.example` (the API keys are optional).
3. While the GitHub repository is private, its image is too. Create a classic token at
   GitHub → Settings → Developer settings → Personal access tokens with only the
   `read:packages` scope, and put your user name and the token in `GHCR_USER` and
   `GHCR_TOKEN`. Pull once with it, in the Unraid terminal:
   `docker login ghcr.io -u <user>` (paste the token as the password).
4. Compose Up, and open `http://<server>:8787`.

To stay on one version, set `HIVEMIND_TAG` to a commit SHA instead of `latest`.
`docker logs hivemind-watchtower` shows each update.

### Things to try

- **Sabotage by drag and drop:** drag 👷, 🪨, 🔧 or 📡 from the toolbar onto the map
  (or pick the tool and click). Everything below works either way.
- **Worker tool:** drop a person on a haul road. Watch the sensors pick them up (cyan
  rings are what the fleet believes), the safety layer stop machines, and a decision
  after a few seconds stopped.
- **Rockfall tool:** block the north road. The first truck to see it asks whether to
  reroute or request clearing; the excavator gets a new task.
- **Breakdown tool:** break a truck mid-trip; its work goes back to the auction.
  Break the excavator during a clear task and the task says it's stalled until you
  repair it.
- **📡 Radio loss:** cut a machine's link to the site controller for 30 s. It
  stops in the one cell it already holds (it can't get new reservations), its job goes
  back to the auction, its scans stop reaching the shared map, and others route around
  it. The link comes back on its own and it rejoins the work.
- **👁 Sensor fault:** drop the eye on a machine to fail its lidar (again: its
  camera instead; a third time: fixed). Without lidar it sees on cameras alone, at
  half the reach, and slows to match. Without a camera it sees shapes but can't tell
  a person from a post, so it slows for every unknown object as if it were a person
  and never goes above 60%. Either way it finishes the trip under way and drives
  to the workshop, and the drone flies a few cells ahead of it: what the drone sees
  goes on the shared map, which is what the safety layer reads, so with the drone
  overhead the machine may drive at normal speed again. The black box records the
  failure.
- **💰 Business case** (tab): this run against the same work done by a manned
  fleet. Measured from the run: tonnes, mission time, each machine's time working,
  driving and idling, hand-overs. Assumed and editable: diesel price, driver and
  operator wages, autonomy kit cost per machine-hour, the share of a manned shift
  lost to breaks and changeovers, hours per day, CO₂ per litre. Shows cost per
  tonne (labour, fuel, kit), litres and CO₂ per tonne, and a yearly projection.
  Fuel is estimated from time in each state at typical rates per machine class.
- **🛑 Black box** (tab): a flight recorder for safety. Every emergency stop,
  incident and near miss (a moving machine within 7 m of a person, by ground truth)
  saves what that machine knew and did: speed, state, job, reasoning, radio, weather,
  what its sensors had nearby, which people within range were on no sensor, and its
  last decision. "Replay the 15 s before" rewinds the run and follows the machine
  through its eye to 5 s after; "Share clip" copies a link that replays the run and
  opens the clip. Entries are part of the deterministic state, so a clip rebuilt
  from the command log is the same entry.
- **Two sites, one codebase:** the header's site picker switches between the
  quarry (one ramp) and an open-cut mine (a wide pit with two one-lane ramps, the
  crusher east, the spoil dump west, a rockfall on the main road between the ramps).
  The fleet, traffic, safety, planner and decision code is the same; everything
  that differs (layout, ramps, water-truck loop, landmarks, mission presets, the
  planner's site facts) lives in the site definition. `?site=mine` opens the mine
  directly, and recordings and share links carry the site.
- **📋 Shift report** (key `r`): a report built only from what the simulation
  logged: numbered facts (tonnes, tasks, incidents, e-stops, breakdowns, services,
  refuels, blasts, decisions, per-machine figures), and sections whose every
  sentence cites them. Without a key it is a template. With one, Claude writes it
  from the same facts, and a check drops any sentence that cites nothing or states a
  number its cited facts don't contain (shown as removed). Copy or download it as
  Markdown.
- **💬 Ask** (tab): questions about the run ("What happened to T2?", "Why was the
  haul slow?", "What happened around 03:00?"), answered only from what was logged:
  the report's facts plus the notable events, recent decisions and black-box
  entries, each numbered and stamped with its time. With a key, Claude answers in
  short sentences that cite those facts, and the report's fact check drops any that
  cite nothing or state a number their facts don't contain; it says so when the log
  doesn't answer the question. Without one, the answer is the log entries that best
  match the machines, times and topics in the question. Click a citation with a time
  to rewind the run to just before it.
- **Learning from the operator** (Decisions tab): every hand-over is a labelled
  example, the engine's answer next to the operator's. Per kind of decision it counts
  agreements and overrides; where the operator kept agreeing, it suggests the
  threshold that would have decided those cases without a call, and how many calls
  that saves. One click applies it as a recorded command. Overrides keep the
  hand-overs, and decisions about people are never relaxed this way.
- **⛽ Fuel and 🌡 hydraulics:** every ground machine burns fuel and has an oil
  temperature (on its card). Below a reserve plus one typical job, a machine takes
  no new work and drives to the fuel bay; T3 starts the shift at 30%, so it does this
  in the first mission. Press **🌡 Fault** on a machine's card to start a hydraulic
  fault: the oil climbs, at 85 °C it gets no new work (a loader hands its pile to a
  free one), at 95 °C it is pulled off work with a predicted time to failure, and the
  workshop fixes it. Left alone it fails at 110 °C, as a remote-driven machine will
  if you ignore the warning in the driving bar.
- **Drawing on the map.** Everything the operator changes is a recorded command, so
  a drawing replays, rewinds and shares like the rest of a run.
  - **🚧 No-go:** drag a rectangle. Routes plan around it; a machine inside drives
    out of it. A machine boxed in by one (driven into a pocket, or drawn around)
    crosses it by the shortest way rather than wait for good.
  - **🐢 Slow:** drag a rectangle: a speed limit (half speed) inside it. It caps the
    speed; it doesn't stack with the weather's slowdown.
  - **🛣 Road:** paint a road. Open ground and pit floor are graded at once (roads
    are cheaper to drive, so routes move onto it); rock becomes a dig job for the
    excavator, up to 8 cells at a time, and road once dug out.
  - **Drag a machine** (on the map, by its label, or its card in the fleet panel) to
    a spot: it drives or flies there and stays, out of the auction, until released
    (the card's Release button, or ✖ on its cyan pin). A task left without a truck
    or loader because of it says so: "waiting: held by the operator: L1, L2, X1".
  - **✖ Erase:** click a zone to remove it, or a pin to release its machine.
  Not in the challenge (the layout and fleet are fixed there) or in replays.
- **💥 Blast:** click the ground to declare a blast. A 15 m exclusion zone goes up:
  nobody plans into it, machines inside drop work that keeps them there and drive
  out, people are walked out, and work behind the barrier waits (off the one-lane
  ramp). The shot fires after 30 s, but only once nothing is inside; it is held for
  anyone who wanders in, and postponed after 3 minutes. 15 s of dust later comes the
  all-clear and the fleet resumes. A blast near a pile adds 120 t of broken rock, and
  fly-rock lands on a road: the fleet has to find it.
- **🚚 Manned truck** (key `m`): a person drives a water truck up and down the
  main road. It isn't in the fleet's plan; the controller only knows its GPS
  position, so autonomous machines give it room: they don't take a cell it is about
  to enter, brake when it comes at them, and back off to their own cell when it
  needs to pass.
- **🕹 Take control:** select a ground machine and drive it yourself with the arrow
  keys; Enter hands it back. While you drive, its job goes back to the auction, the
  fleet treats it like the water truck, and a driver assist still stops you before a
  person, another machine or a steep bank.
- **🌫 Weather** (key `w`): dust shortens every sensor's reach and makes detections
  noisier, so the fleet slows down to always stop within what it can see. Clear,
  dusty (40%) or heavy (80%); the map hazes over, sensor cones shrink and the
  machine's eye fogs out at its reduced reach.
- **⚡ Electric** (key `v`): every truck becomes battery-electric (500 kWh packs).
  The battery drains fastest climbing out of the pit loaded and recharges on the way
  back down (regenerative braking); the two chargers by the fuel bay share the site's
  grid connection. The grid peaks for 3 minutes in every 10: power costs 3× and the
  chargers get less of the connection. So the fleet plans around it: idle trucks top
  up ahead of a peak if they can get to a charger in time, during a peak a truck
  works down to a 16% reserve instead of 30%, and one already charging stops at 50%.
  The button counts down to the next peak; the business case prices kWh at the mix
  the run actually charged at.
- **🌧 Rain** (key `g`) and **🌙 Night** (key `k`): rain blurs the sensors, adds false
  returns and makes roads slippery, so the stop zone grows (11 m dry, up to 14 m in
  a downpour) and top speed drops. At night the cameras lose a fifth of their reach
  (lidar doesn't care); the view goes moonlit and the machines drive on headlights.
  They stack with dust: a wet night runs at about 37% speed, every effect at once
  at the 25% floor. The task card says why the fleet is slow; the black box records
  the weather at every event.
- **Why?** (key `y`): select a machine and ask why it's doing what it's doing. The
  answer is built from facts read off its typed state (job, the cell it waits for and
  who holds it, safety tracks, link, weather, last decision) and cites them; open
  the list to see which. Offline it's a template; with an API key Claude phrases it
  from the same facts and must cite the ones it used.
- **🧠 Fleet's belief** (key `b`): the map as the fleet knows it. Debris nobody has
  seen isn't there, people appear only as the tracks the fleet holds, and stale
  areas fade. Toggle back and forth to see the gap between the world and the model.
- **🔮 Compare options:** type a mission and press it instead of *Plan & run*. The
  planner's validated plan and variants of it (other truck counts, hauls in
  parallel) are each played to the end on a fork of the live site, in parallel Web
  Workers, while the site waits. Pick one and the app tells you at the end whether
  it finished when forecast. With the rule engine deciding and nobody intervening,
  it finishes on exactly the forecast tick.
- **Timeline (rewind):** click or drag the bar under the map, or click any event in
  the log, to go back to that moment. The state is rebuilt from the command log.
  Press play and what happened replays exactly (the old future is the hatched part).
  Change anything and you start a new branch.
- **🎯 Challenge:** try to break the fleet with 5 workers, 3 rockfalls and 2
  breakdowns. You score points for delay against the undisturbed run (forecast at the
  start), e-stops, decisions and hand-overs; a safety incident is worth 1000 because it
  means you found a bug. Rewinding is allowed; the budget is counted per timeline.
- **Machine's eye** (key `e`): click a machine and see what it sees. A camera on
  its cab (the drone looks straight down) shows the scene, with its last scan drawn
  on top: each detection with class and confidence where the sensor placed it, and
  graded against ground truth: correct, misclassified, false positive, or a person
  it missed or can't see behind terrain. The cells it saw are tinted on the map.
  Machines never read ground truth; the grading is only for you.
- **Layers:** sensors, fleet beliefs, map freshness, cell reservations.
- **Traffic flows instead of jostling.** On two-lane roads machines keep right, so
  oncoming trucks pass side by side at speed; a route also avoids cells another
  machine is about to drive the other way, so they take different lines round a
  rockfall too. At the start, trucks let the loader and the excavator go first:
  a truck waits at the depot ("Letting X1 up the one-lane ramp first") rather than
  race up the ramp and block the machines it needs. A machine claims a ramp before
  it rolls into its mouth, and steps aside if it stands where one is coming out.
- **Decisions tab:** every decision with engine, latency, cost, and the rule engine's
  shadow answer for comparison. Below it, **calibration**: each engine answers the 21
  hand-labelled cases and a reliability diagram shows whether its stated confidence
  matches how often it's right (the hand-over threshold depends on that), with
  expected calibration error, Brier score and unsafe answers. Rules score instantly;
  Claude and Jev on a click when the server has their keys.
- **Productivity tab:** tonnes per hour and where each machine's time goes
  (working, queueing at the loader, traffic, safety stops), with a loader-bound or
  truck-bound verdict. Try the same haul with 2 trucks and with 4.
- **Fast-forward:** speeds up to 32×, or **⏭ 1 min** (key `n`) to jump ahead. A jump
  stops early if a machine asks for the operator, a task stalls or the mission ends.
- **⋯ menu (top right):** the shift report, share links, export, replay and reset.
- **🔗 Copy share link:** copies a link with the whole run in it (seed and commands, compressed
  into the URL; nothing is stored on a server). Opening it replays the run exactly.
- **Export run / Replay a run:** download a run, reload, replay it exactly.

A timed walkthrough for a recording or live demo is in [docs/demo-script.md](docs/demo-script.md).

## Comparing decision engines

`npm run eval` runs every System 1 engine that has a key on 21 hand-labelled
situations (`eval/cases.ts`) and writes `eval/results.md`: accuracy, *unsafe*
answers (e.g. "proceed slowly" past something that might be a person), how often it
would hand over to the operator, mean confidence when right vs wrong, latency and
cost. Without keys only the rule engine runs. Note that the rules and the labels
were written by the same person, so the rule engine's score is a sanity check, not a
benchmark; the interesting numbers are Claude's and Jev's against the same bar. (The
eval already earned its keep: it caught a rule that would reroute with a person 3 m
away.)

## Cost

A mission plan is one structured-output call (≈1.5k input + 0.5k output tokens):
about $0.0004 on Haiku. Decisions are tiny and only happen on exceptions (a few per
minute at most). Jev is priced at $42 per billion input tokens, which makes a
decision effectively free. The demo also runs with zero AI calls.

## Code map

```
src/sim/         deterministic simulation (no DOM, runs in Node)
  simulation.ts    the fleet: commands → perception → tasks → auction → motion → safety
  traffic.ts       cell reservations, one-lane corridors
  perception.ts    sensors, track fusion, shared known map
  fork.ts          rebuild any moment from the command log; forecasts
  challenge.ts     sabotage budget and scoring
  pathfinding.ts   A* (octile, no corner cutting)
  productivity.ts  throughput, time shares, bottleneck verdict
  site.ts          the site layouts (quarry, open-cut mine) and how each is drawn
  fingerprint.ts   state hash for determinism tests and replay checks
src/ai/          planner schema, validator, offline parser, prompts, decision engines,
                 "Why?" facts and explanations
server/          API proxy (Claude, Jev), rate limiting, static hosting
src/render/      Three.js scene, procedural machine models, terrain
src/ui/          console UI
  guide.ts         welcome, dashboard tour and the plain-language guide (keep it current)
scripts/         headless runs, fuzzing, showcase debugging
tests/           vitest: determinism, safety, recovery, planning, validation, server
```

```bash
npm test                     # unit + scenario tests
npm run fuzz -- 60           # 60 seeds of random people, debris, breakdowns, dust, rain, night, electric trucks, radio loss, sensor faults, blasts, faults, takeovers and mission changes
FUZZ_SITE=mine npm run fuzz -- 60   # the same on the open-cut mine
npm run traffic              # smoothness: head-on meetings, time stood waiting, when loaders and the excavator start
npm run inspect -- run.json 600   # replay a downloaded run and print what every machine is doing, every 600 ticks
npm run showcase:headless    # the showcase script without a browser
npm run eval                 # compare decision engines on labelled cases
npm run build && npm run smoke   # a real browser runs a mission on the built app
```

## How this maps to real retrofit autonomy

- **Mixed fleets, one brain:** the auction and traffic layer don't care what the
  machine is; capabilities come from a spec. Retrofitting a new machine type is a
  new spec and a job type.
- **Remote operation as a first-class mode:** low confidence is a normal outcome, not
  an error. The operator card shows the question, the engine's answer and its
  confidence, and the operator's choice goes through the same typed command path.
- **Typed AI boundaries:** neither the LLM nor the decision model can emit anything
  the controller can't validate. A bad plan is rejected, not half-executed.
- **Honest perception:** the controller plans on what the fleet has seen, not on
  ground truth, which is why a rockfall has to be discovered before it is avoided.
- **Degrade safely:** a machine that loses its radio finishes the one cell it holds
  and stops; dust, rain and darkness lower speed rather than hope; a failed sensor
  means cautious mode and a drone escort to the workshop; a 360° proximity ring covers the
  cameras' blind spots, so nothing moves off with a person beside it.
- **Predictive maintenance:** a trend in a signal (oil temperature) takes a machine
  out of the auction before it breaks, instead of a breakdown taking its work away.
- **Blast procedures:** the exclusion zone is a hard rule in the planner, and the shot
  is fired by a check of the zone itself (positions and people), not by a timer alone.
- **Mixed fleets:** real sites keep manned machines. They aren't in the plan, so the
  fleet keeps a margin around anything it can only see by GPS, including a machine a
  remote operator has taken over.
- **Replayable incidents:** deterministic replays make every surprising behaviour a
  test case.

## License

MIT
