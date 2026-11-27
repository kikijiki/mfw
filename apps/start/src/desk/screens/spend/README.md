# desk/screens/spend

The spending screen (LEAD-PLAN P1.10): `/p/<project>/spend`, the "Spending" folder tab. `SpendScreen` also takes `scope={{ room: true }}` (every desk, summed); no route opens that yet because Home is not rebuilt.

## Read

`lead.spend({ project | room, days, tzOffsetMinutes, before? })`, owner-only (`token-access.ts`). The server buckets the ledger into the owner's local days in SQL (`daemon/src/lead/spend-source.ts`: two grouped scans per desk, never a row per event). `before` carries a clock change inside the window, so a day can be 23 or 25 hours. The screen asks for "this week" as the local days since Monday, or 14 or 30 days.

## Three kinds of number, kept apart

| What | Claim | Where it comes from |
|---|---|---|
| Measured by the host | seen (`host-observed`) | `spend_ledger` rows whose source is `runpod_billing` or `host_slot_time` (`SPEND_SOURCE_PROVENANCE`): `totals.hostUsd` |
| Reported by the agents' tools | told (`agent-reported`) | the other ledger rows (`run_usage`, `brain_usage`): what a run's tool said about itself, booked when it ended. The class follows the source column, never an assumption; the two are never merged under "seen" |
| Still running | told (`agent-reported`) | `usageLive.costUsd` of live runs. Never inside a booked figure; drawn as a dashed outline on today's bar |
| The pace | my read (`inference`) | booked total over the days since the first booking, only with 3 or more days that have rows; never when at the cap |

The headline (`spentSoFar`) is what the plan's meter shows: the budget's host-counted use plus what running agents report. `fullestUsdBudget` is shared with `lead.glance`, so both pick the same budget.

## Rules it keeps

- A tool key, a card's title, a desk name and a run label are data: sanitised in `buildSpend` and again at the print site (`dataLabel`/`dataTitle`), drawn in `<q class="dk-said">`.
- Over the cap is "at the cap", with when the count starts again; no alarm word, no promise of what the host will do (`spendView.test.ts` scans every line).
- Amounts go through `Cost`; the table for screen readers has every day and a row for what is still running.
