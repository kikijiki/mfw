# tools/screenshots

`bun run screenshots` builds a throwaway mfw (own `MFW_HOME`, port, tmux socket
and dummy git repositories under `/tmp`), seeds a believable week of history and
photographs the sections listed in `plan.ts` (`SECTIONS`). The general flags are
in `bun run screenshots --help` and in `apps/start/src/README.md`; this page is
for the desk work: the built app, the catalog, whole-page capture, the offline
section and the contact sheets.

## Photograph the built app, not the dev server

```sh
cd apps/start && MFW_BASE_PATH=/ bun run build && cd ../..
MFW_SHOTS_BUILT=1 MFW_UI_SCAFFOLD=1 bun run screenshots --chrome "$(command -v google-chrome)" \
  --theme both --sizes 1440x900 --out .work/shots
```

`MFW_SHOTS_BUILT=1` serves `.output/server/index.mjs` (what ships) instead of
`vite dev`. `--theme light` is Daylight and is the default; `dark` is the Lamp.
Phone sections keep 390x844; add `--sizes 1440x900,390x844` for the desk at both.

## The catalog

`/_scaffold/catalog` is the documented page of the prototype's `catalog.html`:
fifteen sections (tokens, type, faces, status marks, claims, buttons and chips,
inputs, notes, tabs, lists and tables on chalk, code/diffs/transcripts, charts
and metrics, time and the plan, empty/loading/error/offline, overlays). It exists
in the dev server, and in a built app only when the server runs with
`MFW_UI_SCAFFOLD=1`; without that flag the path is the not-found screen. The
`lead-catalog` section photographs it.

```sh
MFW_SHOTS_BUILT=1 MFW_UI_SCAFFOLD=1 bun run screenshots --chrome "$CHROME" --only lead-catalog --theme both
```

## Whole-page capture

A viewport grown to fit a tall page is capped at 4000 CSS px. A section marked
`fullPage` (the catalog), or any `full` section with `--full-page`, is instead
photographed whole with headless Chrome (`--chrome`): the document's real
height is cut into bands of at most 16000 device pixels, each captured beyond the
viewport, so nothing is cut off or repeated. A page that fits is one file; a
taller one is `name-theme-WxH-p1.png`, `-p2.png`, and so on, top to bottom, each
listed in `index.json`. Firefox keeps the 4000 px cap and says so in the log.

## The whole tool as one check (CI)

```sh
cd apps/start && MFW_BASE_PATH=/ bun run build && cd ../..
bun run screenshots:ci --chrome "$CHROME"             # listed order
bun run screenshots:ci --chrome "$CHROME" --shuffle 7 # any order; 7 names it
```

It runs five lists in headless Chrome against the built app, light at 1440x900
(phone sections keep 390x844), each on a seed of its own: the app's (`app`), the
desk's in three parts (`desk-plan`: the plan screen; `desk-screens`: the task,
since and spending screens; `desk-peeks`: the peek sweeps; all are
`MFW_SHOTS_DESK=1` with `MFW_SHOTS_DESK_PART`), and the conversation's (`chat`, `MFW_SHOTS_CHAT=1`). It
fails on any problem (a failed check, a console error, a failed request) and on
any skipped section. `--suite NAME` runs one list, each of which fits in under
eight minutes on the machine it was measured on. It needs `tmux` and Chrome on the PATH. It does not set
`MFW_SHOTS_SPEND_BULK` (the 100,000-row spend timing), `MFW_SHOTS_CONFIRMS` or
`MFW_SHOTS_MOTION`.

`MFW_SHOTS_CONFIRMS=1` (with `MFW_SHOTS_DESK=1`, headless Chrome and a built app
with `MFW_UI_SCAFFOLD=1`) adds the `spend-confirm-*` sections: Import, Plan,
session start, Add attempt and Override, each pressed with the real pointer on a
reached spending limit, cancelled, and confirmed. Without a systemd user manager
the last two stop at the sandbox check, after the spending check, and say so.

The `plan-peek-clamp*` sections open every card's peek on the nine-card,
ten-agent and 1,300-card desks, on a desktop at six window sizes and on two
phones (390x844 and 360x640), with the card near the top, middle and bottom of
what scrolls it. `MFW_SHOTS_PEEK_FULL=1` sweeps all 25 pairs of widths 1280 to
1920 and heights 657 to 800, and takes each phone through every view: the
opening one, each fold opened (its first page), the epics, and every epic
drilled into. The full phone run took 44 minutes on the machine it was measured
on, so it is not part of `screenshots:ci`.

`plan-drag-perf` drags the desk's divider over its whole range for two seconds
on the ten-agent desk, with motion on, and fails at 10 or more React commits or
150ms or more of style recalculation (`dragPerf.ts`; headless Chrome only).

## Every section is independent

One invocation seeds once and keeps a copy of the daemon's home and the
repositories as seeded. Every capture gets a new browser (new profile, so no
storage or history from another). After any capture that did something (any
section with an `action`: asked the lead, answered a note, moved a card, stopped
the daemon) the seeded copy is put back and the server restarted before the next
one. So a section behaves the same alone, in the listed order, in a shuffled
order (`--shuffle N`, the order is printed) and in a second theme or size. A new
section needs nothing for this, provided it changes the world only through its
`action` and keeps its state in the daemon's home or the repositories.

## The offline sections

`lead-offline`, `note-offline` and `chat-offline` lose the daemon and show the
desk saying so. The app calls itself offline after 30 s without contact; the
capture does not wait 30 s of real time. The section's page clock is steered
(`window.__shotsAdvance(ms)`, so it must be marked `steeredClock`), moved past
the app's threshold right after the daemon stops, and then the DOM is waited on
for the banner for at most 10 s. When the banner does not come, the section is
skipped with what the banner said instead; it never blocks the batch, and an
exception in any one section is reported as a problem while the others go on.

## Contact sheets against the prototype

`tools/contact-sheet.ts` lays our screenshots next to the prototype's and
photographs the sheet:

```sh
bun run tools/contact-sheet.ts --spec .work/compare/spec.json --out .work/compare/desk.png --chrome "$CHROME"
```

`spec.json` is a `SheetSpec` (`contactSheet.ts`): a title, the width of one image,
the source width of our shots and rows of `{ label, ours, proto, crop?, note? }`.
`crop` shows a band of a long image of ours (use it for the catalog's parts).

## Tab stops

The `tabs-home`, `tabs-calm`, `tabs-decision`, `tabs-failed` and `tabs-paused`
sections walk five different narrations with the real Tab key in headless Chrome
(`Emulation.setFocusEmulationEnabled` is on, so a focus-opened tooltip is real).
They check, per `tabStops.ts`: one stop per claim phrase that opens something
(seen, told, or a guess that points at a node), none for plain words,
punctuation or names, no space or stop clinging to a phrase's edge, and the first
stop's tooltip open on focus. A failure fails the run and names the stop:

```sh
MFW_SHOTS_BUILT=1 MFW_UI_SCAFFOLD=1 bun run screenshots --chrome "$CHROME" --only tabs-home,tabs-calm,tabs-decision,tabs-failed,tabs-paused
```
