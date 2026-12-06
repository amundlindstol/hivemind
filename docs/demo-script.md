# Demo walkthrough (about 3 minutes)

A route through the app for a screen recording or a live demo. Times are
approximate. Everything works offline; with an `ANTHROPIC_API_KEY` the planner
trace shows real LLM attempts and costs.

## 0:00 Set the scene (20 s)

Open the app. Show the quarry, the fleet panel and the empty mission panel.

> "This is a small quarry with a mixed fleet: haul trucks, two wheel loaders, an
> excavator and a survey drone. They share one map and one goal. I'm the remote
> operator."

## 0:20 Give a goal in plain language (40 s)

Pick the second preset:
`Clear the rockfall on the north road and haul 180 t of gravel from pile A to the crusher, then park.`

Point at the **planner trace**: the typed plan, the validator result, the cost.

> "The LLM only produces a typed task graph. A validator checks it against the live
> site: routes, materials, pile capacity, dependencies. A bad plan is rejected and
> repaired, never half-executed. Here it worked out that the haul doesn't need to wait
> for the clearing, because the south road is still open."

Then try `hello`: nothing is sent to the fleet, and the trace explains why.

## 1:00 The fleet runs itself (30 s)

Turn on the **paths** and **reservations** layers. Click a truck to follow it.

> "No AI drives the machines. Trucks bid for trips in an auction, the ramp is a
> one-lane corridor with right of way for loaded trucks, and cells are reserved so
> machines never share one."

Point at the haul task's progress bar and ETA.

## 1:30 Perception and safety (40 s)

Drag the 👷 from the toolbar onto the haul road in front of a truck.

> "Nobody told the fleet about this person: it has to see them. Cyan rings are what
> the fleet believes. The safety layer is deterministic and always wins: the truck
> stops. If the stop drags on, the truck asks a typed question: wait, reroute or call
> the operator?"

Click the truck and press `e` (or the **👁 machine's eye** chip).

> "This is the truck's own view. The boxes are its detections: class, confidence, and
> where the sensor puts the person, noise included. Sometimes it's only 'unknown', or
> it misses a scan entirely; walls block line of sight. The colours grade it against
> ground truth for us; the truck never sees that. One machine's doubt is covered by
> repeated sightings from the others in the shared map."

Open the **Decisions** tab: engine, confidence, latency, and the rule engine's
shadow answer.

Press `b` (**🧠 fleet's belief**) and back.

> "Left is the world; this is what the fleet believes. Debris nobody has seen yet
> isn't on its map. It plans on this, never on the truth."

## 2:10 Exceptions and the operator (40 s)

Drag a 🪨 onto the north road, then drop the 🔧 on a truck.

> "The first truck to see the rockfall asks whether to reroute or request clearing.
> The broken truck's trip goes back into the auction. Anything the decision engine
> isn't confident about lands here as an operator card."

Answer a pink operator card if one appears. Break the excavator too and point at
the task note: `stalled: no working excavator`. Repair it.

## 2:40 Rewind (10 s)

Click an event in the log, say the first e-stop, or drag the timeline back.

> "The state is rebuilt from the command log in a few hundred milliseconds. Play, and
> the same thing happens again. Drop a rock this time instead, and you're on a new
> branch: a what-if on the real run."

## 2:50 Replay (10 s)

Open the **⋯** menu, press **Export run**, then **Replay a run…** and pick the downloaded file. At the end the app
confirms the replay reproduced the original state exactly.

> "Every AI answer entered the simulation as a timed command, so the whole run
> replays bit-for-bit without calling a model again. Every surprising behaviour
> becomes a test case."

## If there's time

- **🌫 Weather** (`w` twice for heavy dust): sensors reach less, so the fleet drives
  at the speed that lets it stop within what it can still see. The event log says
  by how much; the eye view fogs out.
- **⚡ Electric** (`v`) with a long haul at 8×: green-banded trucks, a ring pulsing
  under one at the charger. A couple of minutes before the grid peak the log shows
  "charges ahead of the grid peak"; when it starts, a truck mid-charge stops at 50%.
  Afterwards the business case shows kWh instead of litres, and how much was bought
  at peak price.
- **🌙 Night, then 🌧 twice** (`k`, `g`, `g`): a wet night. Headlights come on,
  rain falls, the stop zone grows to 14 m and the task card says "slowed: rain and
  darkness, machines at 37% speed". Press `k` again for daylight.
- **👁 Sensor** dropped on a loaded truck: its lidar fails, it slows to the speed
  its cameras can stop within, tips its load, then drives to the workshop with the
  drone flying just ahead ("drone escort" on its card). The black box has the
  failure.
- **📡 Radio loss** on a moving truck: it stops in the cell it holds, its trip goes
  back to the auction, and 30 s later it rejoins.
- **💰 Business case** at the end of a haul: cost per tonne against a manned
  shift, with every assumption on screen. Change the driver wage or the kit cost to
  show where the case breaks even.
- **🛑 Black box** after dropping a worker: open the e-stop, show what the truck
  saw and its speed limit, then "Replay the 15 s before" to watch it through the
  truck's eye.
- **Site picker → Open-cut mine**: the same fleet and code on a different site
  with two one-lane ramps. Run the first preset: loads for the crusher leave by the
  east ramp, spoil loads by the west one, and each ramp's lights show its direction.
  Shows the system isn't tuned to one map.
- **💬 Ask** after a messy run: "What happened to T2?" Each sentence cites log
  entries; click one with a time and the timeline rewinds to just before it, so the
  answer can be checked by watching it happen.
- **📋 Shift report** (`r`, or the **⋯** menu) at the end: the shift summarised from logged facts, every
  sentence with its sources. Hover a citation for the fact. With a key, Claude's
  version shows how many sentences the fact check removed.
- **Decisions tab → Learning from the operator** after a few hand-overs: the table
  says which kinds of decision the operator keeps agreeing on, and offers a lower
  threshold with the number of calls it would have saved. People-related decisions
  are marked as never relaxed.
- **🌡 Fault** on the loader at pile A: watch its card's temperature climb. At 85 °C
  it hands the pile to L2 and drives to the workshop; the event log has the
  predicted time to failure. Meanwhile T3 (30% fuel at the start) skips a trip to
  refuel.
- **🚧 No-go** across the main road during a haul: drag a rectangle over both lanes.
  Trucks already past it carry on; the rest replan up the north road. ✖ Erase it
  and they come back. Then **🛣 Road**: paint a short cut across open ground; the
  event log says it was graded, and paths move onto it.
- **Drag L1 by its label** to an empty corner during a haul: it drives there and
  parks with a cyan pin, and L2 takes over loading at pile A. Drag L2 and X1 away
  too and the task card says "waiting: held by the operator: L1, L2, X1". Release
  them from their cards.
- **💥 Blast** next to pile A during a haul: the loader and trucks pull out, the
  banner counts down and lists who is still inside, then the shot, the dust, the
  all-clear, and the haul resumes on a bigger pile. Drop a 👷 into the zone during the
  countdown to show the shot being held.
- **🚚 Manned truck** (`m`): a person drives a water truck along the main road.
  Watch a truck at the junction wait for it ("Giving W1 room").
- **🕹 Take control** of a truck from its card, drive it with the arrows into the
  ramp queue, and watch the others plan around you. Enter hands it back.
- **Why?** on any queued truck: "waiting, not stuck: the next cell is reserved by
  T3, which is being loaded". Open the facts to show it's read from state.

- **🔮 Compare options** before running a haul: four futures of the same site,
  simulated to the end in parallel. Run the fastest; the app confirms at the end that
  it finished exactly when forecast.
- **🎯 Challenge:** hand the mouse to the person watching. 5 workers, 3 rockfalls,
  2 breakdowns, and the scoreboard. The fleet should hold: 0 incidents.

- **Productivity tab:** tonnes per hour and where each machine's time went. Run
  the same haul with 2 and with 4 trucks: the verdict moves from truck-bound to
  balanced, and traffic at the ramp grows.

- `npm run eval`: compare decision engines on 21 labelled situations, including
  *unsafe* answers.
- `npm run fuzz -- 200`: 200 random seeds of people, rockfalls, breakdowns, dust
  and radio loss: every mission finishes, 0 safety incidents.
- The **Watch the showcase** button runs a scripted 5-minute version of all of the
  above with captions.
