# desk/motion

The desk's motion primitives: CSS transforms and opacity plus SVG, no library, no canvas. Spec: LEAD-PLAN section 4. Import from `~/desk/motion` (the `index.ts`).

CSS is loaded by `styles.css` (`tokens.css`, `motion.css`). `--ease-*` and `--t-*` live in `motion/tokens.css` now (moved out of `ui/tokens.css`).

## Rule

Nothing moves unless something happened or someone is present. A ripple needs a real event; the waveform shows real counts; an agent's mark has no loop of its own.

## Components

| API | Use |
|---|---|
| `<Face state size variant gaze nod still label />` | The lead's face. `state`: `waiting working thinking listening speaking asleep paused stuck offline`. `variant="room"` draws three leads at once. `gaze` is `{x,y}` in -1..1 (CSS vars `--gx` `--gy`, 420 ms settle); each state has its own default. Raise `nod` (a number) to nod once. `still` removes every loop (use it for tiny chrome faces if the breath is too much). Without `label` it is `aria-hidden`: **always print the state in words beside it** (`FACE_LOOK[state].word`, or your own count-bearing sentence). With `label` it is `role="img"`. |
| `<AgentMark harness name state size showName />` | An agent's small face: `working asks stuck finished`. The state is eyes and a ring; the identity is a letter tab (first letter of `harness`), so it is never colour alone. Accessible name: "Claude, working". No loop of its own. |
| `useBeat()` -> `{ beats, emit }` | Feed every real live event to `emit(key)` (a task id). `beats[key]` is a counter that rises at most once per key per 800 ms (first event at once, a burst becomes one trailing beat; a hidden tab holds beats and returns one catch-up beat per key). Pass `beats[key]` to `Ripple`. |
| `<Ripple beat cx cy r />` | An SVG `<circle>` for inside a plan node's `<g>`. Plays 1.5 s when `beat` rises; at most 6 at once page-wide; draws nothing under reduced motion. |
| `<LandRing play />`, `<Halo />` | The 900 ms landing ring (caller must hold host evidence) and the warm halo for a held node (static ring under reduced motion). |
| `<Sketch play cx cy radius />` | The pointing circle: 620 ms draw, fades at 3.4 s, gone at 4 s. Raise `play` to draw. Under reduced motion a static ring shows for the same time. |
| `<Waveform counts unit height bar />` | One bar per bucket from REAL counts (`waveLevels`). All zero is a flat line; there is no idle animation. Text equivalent in `aria-label` (no SVG `<title>`: the tooltip policy forbids native tooltips). |
| `useReducedMotion()`, `useMotionPreference()` | Media query, overridden by the Settings choice (`MOTION_KEY`, values `system` / `reduce` ("Calm") / `full`). `setChoice` stores it and paints `data-motion` on `<html>`. |
| `subscribeHidden(fn)` | The visibility pause: paints `data-hidden` on `<html>` while the tab is hidden; the CSS pauses everything and the blink timer and beats stop. |

`Ripple`, `LandRing`, `Halo` and `Sketch` are bare SVG shapes: the host `<svg>` should be `aria-hidden` (or labelled, with the text equivalent elsewhere).

## Pauses and modes

- Hidden tab: `:root[data-hidden]` pauses all `.dk-mo`; blink timer stops.
- Scrolled out of view: a face gets `data-offscreen`, pauses, and stops blinking.
- Stale / offline: put `data-stale` on the desk root; everything pauses, ripples and halos vanish.
- Meeting (`.dk-meeting`): ripples, sketches, halos and landings are hidden; the breath remains.
- Reduced motion (OS, unless Settings says Full; or Settings says Calm): every animation and transition on desk motion is `none`; ripples and landings are not drawn; halo and sketch become static rings. State stays in shape and words.

## For P0.2 (shell) and P1

- Chrome mini faces: `<Face state size={19..40} />` plus the state in words or a tooltip; call `useBeat()` once at the shell and pass `beats[taskId]` down.
- Mount `useMotionPreference()` once in a Settings control to show System / Calm / Full; `useReducedMotion()` anywhere else. The first paint is right without it (the CSS reads the attribute and the media query), but nothing sets `data-motion` from storage until a component using the hook mounts, so call it once in the shell.
- The plan graph puts `<Ripple/>`, `<Halo/>`, `<Sketch/>` inside each node's `<g>`.
- Never put a strong word ("merged", "verified"...) near a face on the strength of an agent's report; `LandRing` is for host evidence only.

## Measuring

`bun run tools/desk-motion-check.ts <outDir>` bundles the real components, drives headless Chrome over the DevTools protocol and checks: reduced motion by computed style (OS, Full override, Calm), the hidden-tab and offscreen pauses and the blink timer, a 10-face frame budget (what the animation adds to TaskDuration over the same page held still: five windows of each in turn, medians, under 3% of one core, and under 8% in all, `tools/motion-cpu-budget.ts`; LayoutCount; rAF gaps), and screenshots of every state at 1x and 3x in Daylight and Lamp. Needs `CHROME` or `google-chrome-stable`. Unit tests: `motion.test.tsx` (batching, blink timer, visibility, preference, the CSS reduced-motion coverage, SSR snapshot per state, waveform honesty).
