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
`vite dev`. `--theme dark` is the Lamp, `light` is Daylight. Phone sections keep
390x844; add `--sizes 1440x900,390x844` for the desk at both.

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

## The offline section

`lead-offline` loses the daemon and shows the desk saying so. The app calls
itself offline after 30 s without contact; the capture does not wait 30 s of real
time. The section's page clock is steered (`window.__shotsAdvance(ms)`), moved
past the app's threshold right after the daemon stops, and then the DOM is
waited on for the banner for at most 10 s. When the banner does not come, the
section is skipped with what the banner said instead; it never blocks the batch,
and an exception in any one section is reported as a problem while the others go
on. The daemon is gone afterwards, so the section is last, only one size and one
theme of it can be taken per run, and the sections after it (none by default) are
reported as skipped.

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
