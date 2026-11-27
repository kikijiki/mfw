# desk/plan

The plan screen: what the lead's screen shows when the owner looks at the plan (LEAD-PLAN P1.4). It reads `lead.plan` (cut on the server, so a board of 1,300 cards never reaches the page), `runs.active` and `lead.glance` (spend), and draws a layered route.

## Files

| File | What it is |
|---|---|
| `layoutRoute.ts` | Pure layered layout. Kahn layering (longest path), two barycenter sweeps, ties by id, a tall layer wraps into more columns, cycles go to a last column flagged `cycle`, self edges and missing ends are kept out of the layers. Deterministic whatever order the input has. |
| `planView.ts` | Pure view model: `STATE_LOOK` (word + shape per node state), `nodeSub` / `nodeSentence` (plain words from host facts), `routeOrder`, `neighbour` / `routeKey` (the whole keyboard map), `groupAgents`, `planFoot`. |
| `beats.ts` | `BeatMapper`: which live events ripple a node, count in the strip, play the landing ring, or make the plan be read again. A table, so "no motion without an event" is one thing to read. |
| `RouteSvg.tsx` | The drawing: edges, one `<g role=button>` per node (roving tabindex), marks by shape, a face with the harness letter on a working node, Ripple / Halo / LandRing / Sketch inside each node. Titles are SVG text: data, never markup. |
| `PlanScreen.tsx` | The screen: lens switch (`now` / `epics`, plus the transient `around`), search-and-point, zoom and fit, breadcrumb, the live listener, the now row and the peek. `planInput(project, view)` is the one place the query input is built. |
| `PlanFind.tsx` | "Find a card, then I'll point": `tasks.search` with the card's place. |
| `NodePeek.tsx` | The peek on a card: state in words, who is on it, what it waits on, links through `linkTo`. `peekLines` is pure. |
| `NowRow.tsx` | Agents at work (a row each up to three, grouped from four) and the spend slot. |
| `PhonePath.tsx`, `Beads.tsx` | The phone's vertical path and the beads strip. `PhonePath` with `visible={false}` is the screen-reader list in route order. |
| `pointing.ts` | `PointingContext`: how the conversation can take "ask about this". No provider, no button. |
| `testing.ts` | Builders for `lead.plan` payloads and a deterministic 1,300-card generator. |

## Rules it keeps

- Every status word comes from `STATE_LOOK` / `nodeSub` (neutral words) or from the server. `merged`, `verified` and friends are never said here.
- `idle` (`note: no_run`) is never drawn as working: flat eyes, and "marked in progress, nothing running" in words.
- Never more than `limit` (40) nodes are drawn, plus at most two folds. Folds open to a capped list (`expand`), never whole.
- The strip's waveform is the host's counts of real events: `lead.pulse` for the last 12 minutes, then each live event (`desk/beats`: `useDeskBeats`, `BeatEngine`, `PulseSeries`). Flat when nothing happened; frozen and dimmed when the channel is down. What counts is `daemon/lead/pulse-events.ts`, shared with the server fold. `tools/desk-beats-check.ts` is the real-browser check.

## For the next WPs

- **P1.7 (pointing):** provide `PointingContext` above both the lead's side and the screen (the shell) with `ask(ref)`; the peek and the `a` key then offer it. The search already places a `Sketch` on the node; call `setPoint` equivalents from the lead's citations (a ref `task:<id>` is a node id).
- **P1.9 (task screen) / S3.2 (board):** the peek links use `linkTo({kind:"task"})`, `{kind:"run"}` and `{kind:"board", search:{node}}`; nothing else to wire.
- **P1.11 (beats): done** (`desk/beats`; the live strip and ripples read the daemon's corrected clock, and a reconnect's backlog is counted, never played). Not mounted yet: `PulseLine` + `useDeskPulse` (the Home strip / meeting view have no slot until those screens land).
