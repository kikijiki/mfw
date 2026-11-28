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

A cap's figure is the one the daemon enforces. `BudgetService.list` computes it (`daemon/src/spend-count.ts`): what the host measured, plus what runs' tools reported, running ones included, each run only up to its share. `countedUsd` splits it into `hostUsd + reportedUsd + runningUsd = usedUsd`, and `spentSoFar` adds nothing to it, so the meter, the glance and this screen cannot differ from what pauses. `beyondUsd` (reported past runs' shares) is named beside it, with `reportedTotalUsd`, everything reported, which can pass the cap. `fullestUsdBudget` is shared with `lead.glance`, so both pick the same budget. `holds` says what the open spending pauses hold, and `holdWords` turns it into the meter's and this screen's line: "paused" only while something that was going waits.

The "booked" figures in the chart and lists are the ledger's, in full: they are not clipped to shares.

## Rules it keeps

- A tool key, a card's title, a desk name and a run label are data: sanitised in `buildSpend` and again at the print site (`dataLabel`/`dataTitle`), drawn in `<q class="dk-said">`.
- Over the cap is "at the cap", with when the count starts again; no alarm word, no promise of what the host will do (`spendView.test.ts` scans every line).
- Amounts go through `Cost`; the table for screen readers has every day and a row for what is still running.
