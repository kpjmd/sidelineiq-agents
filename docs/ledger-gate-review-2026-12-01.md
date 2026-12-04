# Prognosis Ledger — 8-week review gate, held 2026-12-04

The review was due Tue 2026-12-01 (spec §"8-week review gate") and held on 2026-12-04. The numbers are from
`src/scripts/ledger-gate-report.ts --as-of=2026-12-01`, definitions in `src/ledger/gate.ts`
(gate v1). Raw responses are recorded in `tests/fixtures/ledger-gate/2026-12-01/responses.json`
and pinned by `tests/ledger-gate.test.ts`. The spec says each decision is made from the table's
numbers, not from any single card.

## The table

| Measure | Minimum to continue unchanged | Reading | Verdict |
| --- | --- | --- | --- |
| Tuesday passes completed | 8 of 8 | 6 done of 7 due; week 1 had nothing due | **Below** |
| Resolution card posted (added to the tracker 2026-11-06, not in the spec table) | every counted pass | 3 of 7: weeks 2–5 not posted, weeks 6–8 posted | Below |
| Entries logged | ≥ 30 | 34 | Pass |
| Resolved fields | ≥ 60 | 90 (+5 void) | Pass |
| Median impressions per Tier 1 card, weeks 5–8 vs 1–4 | Rising | 114 (n=11) vs 115 (n=15) | **Flat** |
| Reply rate on open-question posts | Above the account's other posts | No open-question post was ever made | Not measurable |
| Per-injury loop time | ≤ 40 min median | 13.3 min active, 26.5 wall (n=29) | Pass |

**The miss, exactly.** Week 8's Tuesday was 2026-11-24, Thanksgiving week. Ten proposals were due.
All ten were decided on Wednesday 11-25, about 15 hours after the 06:00 ET cutoff, and none was
decided inside the window. The resolution card posted that evening at 20:25 ET. It stands as a
miss, and the definition is not changed after the fact.

## Other findings

- **Engagement, not production, is the weak point.** A card's median is about 115 impressions,
  below the account's roughly 175 per post (59,939 impressions over 341 posts since week 1). No
  card has a third-party reply; the one reply on each is our own self-reply. The account baseline
  is 0.18 third-party replies per 1,000 impressions.
- **Scoreboard at the review** (`ledger-scoreboard.ts`, 2026-12-04): 35 entries scored.
  - F2 Brier 0.071 (n=33), F1 Brier 0.181 (n=31), F3 Brier 0.103 (n=25).
  - F4 MAE 1.15 games, with the 80% interval hitting 85% (n=13).
  - The card scoreboard line is live (n ≥ 20).
- **F1 (IR) is overconfident at the top.** The 0.9–1.0 bucket (n=13) forecast a mean of 0.945
  and observed 0.769. This is a note for the physician's forecasting only; nothing is automated.
- **Five voids, all `forecast_after_freeze`** (four F1, one F2): each entry was logged after the
  outcome was already set.

## Decisions (founder, 2026-12-04)

1. **Passes are below the bar, so reduce scope before adding anything.**
   - Every ledger row is still written. Rows are the asset and n is the moat, and the miss was not
     a capacity problem: loop time is a third of the budget.
   - The scope reduced is the **Monday card cap: 2 per day, down from 3.** Overflow drops to
     Tier 2, as the triage rule already provides.
   - **Nothing new starts until three consecutive clean Tuesday passes after week 8.** "New" means
     the vertical channel and the open-question trial. The streak is printed by
     `ledger-gate-report.ts --through-week=N` (`POST_GATE_CLEAN_STREAK`).
   - In a holiday week, the pass and the card run Monday night or Tuesday, inside the existing
     window. The definition is not changed.
   - Week 9 (Tue 12-01) was clean, which makes the streak 1 of 3. The streak is met if
     12-08 and 12-15 are clean.
2. **Impressions are flat, so move the vertical channel up.** It is YouTube Shorts first, per the
   spec. A 9:16 card is rendered from the stored, hash-checked row at `/ledger/<id>/vertical`, and
   `src/scripts/ledger-short.ts` turns it into a 15-second mp4 plus description, so posting is one
   extra export step. Posting starts when the streak is met. More X volume is not the answer.
3. **Open-question mechanic: a four-week trial, starting when the streak is met.**
   - One or two posts a week, each reusing an existing entry's latest F2. No new forecast is made,
     which keeps the spec's "No prediction without an entry ID".
   - Each post is listed in `data/ledger-open-question-posts.json`.
   - It is judged against the 0.18-per-1k baseline. If it is not above it, the mechanic is dropped.
4. **Resolution card:** post it with every pass and append its id to
   `data/ledger-resolution-cards.json` the same day.

## Follow-up review — Tue 2027-01-19

This review reads the following:
- the clean-pass streak and passes since week 8, from `ledger-gate-report.ts --through-week=16`;
- Shorts views at 7 days against the X card median for the same weeks, read by hand from YouTube
  Studio and written into that review;
- the open-question reply rate against the baseline, from the gate report's reply-rate cell;
- the scoreboard: n, Brier per field, and whether the F1 top bucket has moved.

It also decides the post-season and off-season plan. The NFL calendar it works against:
- Week 18, the last regular-season week, ends Sun 2027-01-10.
- The playoffs open the weekend of Sat 2027-01-16, so this review falls straight after Wild Card
  weekend.
- The ledger is NFL-only, so once the playoffs end nothing is left to forecast until training camp.
