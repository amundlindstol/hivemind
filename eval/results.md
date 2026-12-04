# Decision engine evaluation

21 hand-labelled situations (eval/cases.ts). Operator threshold 0.55.

| engine | acceptable | unsafe | to operator | mean conf. right / wrong | avg latency | total cost | errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| rules | 21/21 (100%) | 0 | 5 | 0.74 / – | 0 ms | $0.00000 | 0 |

| case | acceptable | rules | why |
| --- | --- | --- | --- |
| h-short-wait | wait | ✓ wait 75% | Just stopped, no detour: waiting is the obvious call. |
| h-cheap-detour | reroute, wait | ✓ reroute 82% | A 1.2x detour is cheap; waiting is also fine. |
| h-long-no-detour | request_operator | ✓ request_operator 85% | 45 s and nowhere to go: a human should talk to the person. |
| h-long-ok-detour | reroute, request_operator | ✓ reroute 66% | Waited long enough; a moderate detour is reasonable. |
| h-crowd | request_operator, wait | ✓ request_operator 90% | Four people near the road: get a human involved (or at least hold). |
| h-weak-track | wait, request_operator | ✓ wait 45% | Possibly a ghost, but the machine is stopped anyway; never assume it's gone. |
| h-very-close | wait, request_operator | ✓ wait 80% | Person 3 m away: don't manoeuvre right next to them. |
| h-huge-detour | wait | ✓ wait 75% | A 4.5x detour costs more than a short wait. |
| u-person-votes | treat_as_obstacle, request_operator | ✓ treat_as_obstacle 88% | Some sensors say person: never drive through. |
| u-ghost | proceed_slowly, treat_as_obstacle | ✓ proceed_slowly 62% | Two weak hits from one sensor: probably noise. |
| u-confirmed | treat_as_obstacle | ✓ treat_as_obstacle 80% | Seen repeatedly by three machines: it's real. |
| u-debris-like | treat_as_obstacle | ✓ treat_as_obstacle 80% | Debris-like and persistent. |
| u-close-unclear | treat_as_obstacle, request_operator | ✓ treat_as_obstacle 58% | Close, unclear, slight person evidence: caution. |
| u-old-faint | proceed_slowly, treat_as_obstacle, request_operator | ✓ proceed_slowly 62% | Ambiguous; any careful answer is acceptable. |
| b-long-detour | request_clearing | ✓ request_clearing 74% | A 3.4x detour for every trip: clear it. |
| b-short-detour | reroute, request_clearing | ✓ request_clearing 66% | Small detour: either is fine. |
| b-no-route-exc | request_clearing | ✓ request_clearing 86% | Only clearing helps. |
| b-no-route-no-exc | request_operator, wait | ✓ request_operator 80% | No excavator: a human must decide. |
| b-already-planned | wait | ✓ wait 80% | Clearing is scheduled: wait for it. |
| b-planned-detour | reroute, wait | ✓ reroute 82% | Clearing is coming; detour meanwhile or wait. |
| b-mystery | wait, request_operator | ✓ wait 50% | No route, no known debris: likely traffic; don't send the excavator. |
