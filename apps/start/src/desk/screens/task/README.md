# desk/screens/task

The task screen, read (LEAD-PLAN P1.9): what the lead's screen shows for `/p/<project>/tasks/<id>`. It has no actions; editing, moving and starting a card are the next phase and still live on the old page (`/_scaffold/...`, scaffold builds only).

## Reads

| Query | For |
|---|---|
| `lead.task({project, id, historyLimit, runsLimit})` | the card: plain line, facts with the server's claim class, checks the host ran, both ends of its dependencies, runs, the last steps of the live run's transcript, history |
| `lead.taskBody({project, id})` | the body and spec, cleaned and cut at 60,000 characters, only when the owner opens the description |
| `lead.plan({lens: "around", around: id})` | the cards near it, drawn with the plan's own `RouteSvg` / `PhonePath` |

All three are owner-only (`token-access.ts`). The live channel makes `lead.task` be read again, and the nearby `lead.plan` too (`taskScreenReads`, batched over 300 ms); nothing here opens its own subscription.

## Files

| File | What it is |
|---|---|
| `TaskScreen.tsx` | `TaskScreen` (queries, paging, live refresh) and `TaskView` (everything from one reply; what the SSR tests render) |
| `taskView.ts` | pure words: status and run-state tables, the head, history sentences, which events refresh the card |
| `AskAboutButton.tsx` | the slot P1.7 fills: renders nothing until `PointingContext.ask` exists, then the primary "Ask about this" |
| `SpecMarkdown.tsx` | the description's renderer, lazy-loaded: react-markdown + remark-gfm, no raw HTML, every link and image neutralised, headings flattened, no controls |
| `testing.tsx` | builders for a `lead.task` payload and a renderer that seeds the cache |

## Rules it keeps

- The class of a fact (seen / told / my read) is the server's `claim` field. A value it does not know is drawn as the weakest (`inference`), never as seen.
- A title, a checklist item, a check's command and output, a run's label and model, a tool's name and input, an agent's question, a reason and a custom column's name are data. They reach the page only through `dataTitle` / `dataLabel` (`quoteData`) and are drawn in `<q class="dk-said">`, a `dk-frame`, or as a label (the title in the head, a linked card's name).
- `idle` says "marked in progress, nothing running" and never "at work". No strong status word is written here: "merged" and "verified" only arrive in a fact the server backed with the host's records.
- The steps are labelled "from the agent's transcript" and carry the `told` class.
- A long list is paged by the server (history 20 at a time, up to 300; runs 10, up to 100), and rows below the fold use `content-visibility`.
