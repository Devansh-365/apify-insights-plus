# Revised plan: win where only we can see (2026-12-12, rev 3)

Replaces the order in `2026-12-12-market-context-design.md`. That document still holds the detailed design for F1 to F5 where they survive.

## 1. Is our plan better than apifystats? A feature-by-feature check

| Capability | apifystats | Our previous plan | Verdict |
|---|---|---|---|
| Store-wide census and history | Every Actor nightly since 24 Jul 2026, with diffs of prices, READMEs and schemas | A daily file that starts empty | **They win**, structurally and for good |
| Keyword rank | 2,000 keywords crawled daily, history from day one, any keyword | 10 keywords, refreshed only when the user visits apify.com, history starts when the user adds a keyword | **They win** on coverage. We win only by linking rank to private viewers. |
| Niche rank, neighbours, price gauge | Public pages for every Actor, a published formula, review themes | The same, minus history and review themes | **They win.** Ours is only more convenient. |
| Publisher stats (concentration, launch rhythm) | Publisher page | Profile panel, in place | **Parity**, ours in place |
| Builder rank with weekly move | Publisher rank with weekly move | A tag on the profile | **Parity** |
| What a price change did to revenue | **Impossible** (no access to revenue) | Not in the plan | **Only we can do it** |
| Whether the last build broke runs or cost users | **Impossible** (it sees only public 30-day totals) | Not in the plan | **Only we can do it** |
| Search rank against Store viewers and starts | **Impossible** (no funnel data) | Mentioned, not designed | **Only we can do it** |
| A rival's move against *your* revenue | **Impossible** | Not in the plan | **Only we can do it** (needs market data) |

**Conclusion:** the previous plan put a thinner copy of apifystats first. Ranked by unique value to builders, it was wrong. The revised plan leads with the joins only we can make: a public event (a price change, a build, a search rank, a rival's move) set against a private outcome (revenue, paying users, failed runs, viewers). Market data stays, but as the "event" half of a join, not as a product on its own.

### Rev 2: response to the Architect's antithesis

**The objection:** before/after readouts are noise at small-builder volumes, and large builders can already see these patterns in their daily charts.

**What we accept:**
- **J1 is the strongest feature.** A broken build fails runs every day, so the signal is sharp at any volume. It ships first, alone.
- **J2's number is shown only above a volume and spread guard** (see J2).

**What we keep:**
- **Markers are the floor.** Even below the guard, marking each price change and each build on the daily revenue and run charts helps. Today a builder has to remember dates or dig through the Actor's settings history to line them up. That holds for large builders too: their charts exist, but nothing on them says when a price or build changed. No outside service can draw those markers on private revenue.

**What step 0 must settle before J2 is built:** how many of the user's Actors pass the guard. That decides whether J2 ships "with numbers" or "markers only".

## 2. Evidence behind the revision (all checked 2026-12-12)

- **Price changes are frequent.** In a random sample of 80 of the top 1,000 Store Actors:
  - 72 have at least one price change on record
  - 33 (41%) changed price in the last 90 days
  - 48 (60%) in the last 180 days
- **Pricing history is public.** `GET /v2/acts/{id}` → `pricingInfos[]` has `startedAt` for every change (reddit-scraper-lite: 6 entries, 2023 to 2026-12-03). Some entries have `eventPriceUsd: null`, meaning tiered pricing (`eventTieredPricingUsd`), and some only add or remove events.
- **Builds are frequent.** 50 of the 80 (62%) were built in the last 14 days. The latest build date is already loaded for each portfolio Actor (`taggedBuilds.latest.finishedAt`, freshness feature). Full build history needs a token: `/v2/acts/{id}/builds` returns 401 without one, and our token use is limited to console-backend paths.
- **Per-Actor daily private data already exists in `lib/api.js`:**
  - `profitMargin(month, [id])`: revenue, cost and profit per day
  - `runStatistics(month, [id])`: runs per day by outcome
  - `userCountStatistics(month, [id])`: users per day
  - `costsPerThousandResults`
  - Debugging already lazy-loads `runStatistics` per Actor, and Range uses `actorDailyData` and `actorDailyUsers`.
- **Store search** (from the previous research): order comes from same-origin `apify.com/api/store-search`, top 100, with possible personalization. Viewers are monthly (`monthly-marketing`), not daily.

## 3. RALPLAN-DR

**Principles**
1. **Compete where the data is exclusive.** Every headline feature joins a public event with a private outcome that no outside service can see.
2. **Each view ends in a decision** (roll back or fix, keep or revert a price, work on search wording, reprice against a rival), backed by the number behind it.
3. **No new servers or permissions, and no wider token use, without the user's explicit approval.**
4. **Honest causality.** Comparisons are "before and after", never "caused by". Windows and day counts are always shown, there is a control where one is possible, and missing data is never shown as 0.
5. **Reuse existing data paths** (the freshness build date, the daily endpoints, the GitLab job) before adding any.

**Decision drivers**
1. Value to builders that no outside service can match.
2. Effort and risk: undocumented endpoints, storage limits, CI load.
3. Trust and privacy (the store listing's promise: storage only, nothing leaves the browser).

**Viable options**

| Option | Contents | Pros | Cons |
|---|---|---|---|
| A. Market parity first (previous plan) | Search rank, profile stats, rank move, market context, market changes | Visible, easy to demo | A weaker copy of a free and paid competitor; it leads with the GitLab job's heaviest work |
| **B. Joins first (chosen)** | J1 build impact, J2 price-change readout, J3 search rank against viewers, plus cheap parity (profile stats, rank move); market data later, only to feed J4 | Unique and decision-grade; most of it uses data we already load | Before/after readouts can mislead if done carelessly; J3 still relies on an undocumented endpoint |
| C. Private only | J1 and J2, nothing public | Cheapest; zero new external dependencies | Drops the search and rival joins, which sit closest to how builders acquire users |

B beats C because J3 and J4 tie public signals to acquisition and revenue, the two things builders ask about most. C remains the fallback if the store-search endpoint proves unusable (see the pre-mortem).

## 4. The plan

### J1. "Since your last build": regression check (first)

**Builder question:** did my last build break anything?

**Data**
- `builtAt` comes from freshness (already loaded and cached for 6 hours).
- Daily `runStatistics` for the Actor covers [builtAt − 14 d, today] across 1 or 2 months.
- Only Actors that matter are checked: the freshness overdue set (core earners, paying users, top quarter by users). Requests go through `AAP_API.pooled` at background priority and the existing cache.

**Rule** (pure, `lib/build-impact.js`; thresholds are set on real data in step 0)
- **Before window:** up to the 14 days before the build day.
- **After window:** the full days from the build day to yesterday. Today is partial and excluded.
- **Failure rate:** (failed + timed out) ÷ all runs, aborted runs included in the total. This is exactly `row.failureRate` (`lib/portfolio.js:331-332`), so the extension has one formula, and it lives in one shared helper.
- **Month edges:** each `runStatistics(month, [id])` call returns one calendar month as `dailyStats` keyed `YYYY-MM-DD` (UTC). When a window crosses a month, fetch both months, merge by date key (later fetch wins on duplicates), then slice to the exact window. Days are UTC days, and today (UTC) is always excluded. Past months are cached for 3 days (`lib/api.js` `cachePolicy`), so in steady state only the current month is re-fetched.
- **Request cost:** at most 2 `runStatistics` calls per checked Actor. For a 30-Actor portfolio where 12 "matter", that is 24 calls on the first visit, and about 12 a day after that.
- **The flag ("Build regression"):** the whole rule is below. Step 0 may retune the numbers, but not the shape.
  - **Enough evidence:** the after window has 2 or more days with runs, 20 or more runs, and at least `MIN_FAILURES` (3, `lib/portfolio.js:27`) failed or timed-out runs. So one failed run can never trigger it.
  - **A real rise:** either the rate rose by 5 points or more, **or** it rose by 3 points or more **and** at least doubled. For example:

    | Before → after | Rise | Ratio | Flagged? |
    |---|---|---|---|
    | 0.5% → 4% | +3.5 points | 8× | Yes |
    | 2% → 4.5% | +2.5 points | — | No |
    | 6% → 11% | +5 points | — | Yes |
    | 3% → 5% | +2 points | — | No |

  - **It persists:** at least half of the after-window days *that had runs* show a day rate above the before-window rate. Days with zero runs are skipped, so a weekly batch Actor is judged on its run days, not penalized for idle ones.
- **Several builds in the window:** the before-window starts no earlier than the previous build. The public record only exposes the latest build, but the portfolio already re-reads `taggedBuilds.latest` every 6 hours. So J1 keeps a small per-Actor history of every build it has seen, `{buildNumber, finishedAt}`, the last 5, in the same `portfolio-builds` view entry.
  - **When the previous build is known:** before = [previous build day, latest build day).
  - **When it isn't known** (first use, or two builds between visits): before = the 14 days before the latest build, and the tooltip says "Compared with the 14 days before build 6.4.3; an earlier build in that window may be included."
  - **Fewer than 2 days with runs before the build:** no flag, and the state is "Builds too close together to compare".
- **Rollback** (the latest build's `finishedAt` is older than the one last seen, or its number is lower): treat it as a new build event dated when it was first seen, and say "Rolled back to 6.4.1 (seen 12 Dec)". The before/after comparison uses that date.
- **Context, with no flag:** runs per day and users per day, before against after.

**UI**
- **One tag, never two.** J1 doesn't add a second tag beside the existing "Fix failures" action. When a regression is found, it enriches whichever tag shows:
  - If "Fix failures" also fires, its text becomes "1.2% → 8.5% failed since build 6.4.3 (11 Dec)".
  - If "Fix failures" doesn't fire (for example, the rate is below its 5% bar but jumped from 0.5% to 4%), a "Build regression" tag shows with the same text.

  Its tone is danger, and it is sorted by revenue at risk, like the other money actions.
- **In the "What moved since" note,** the Actor is named, like other new tags.
- **On the Debugging page,** a vertical marker on the Actor's daily trend at the build day, with a tooltip giving the build number and the before/after rates.
- **States:**

| State | What shows |
|---|---|
| Build less than 2 full days ago | "Too soon to judge (built yesterday)" in the tooltip only, no tag |
| Fewer than 20 runs since the build | No tag. Debugging shows "n runs since build, too few to compare". |
| Run data failed to load | The existing failed state for run stats. The tag is never inferred. |
| Not in the Store, no build date | n/a. No date, no check. |

**Acceptance**
- Given fixture series, the rule flags exactly the regression fixtures and none of the noise fixtures.
- No tag appears while data is loading.
- The tag disappears once the after-rate is back under the before-rate + 2 points.
- The marker sits on the correct day in the user's local time zone. Daily endpoints are in UTC, so test that conversion.

### J2. Price change readout (second)

**Builder question:** did my price change pay off?

**Data**
- `pricingInfos[]` from the public Actor record. It's already fetched for freshness, so keep the field instead of throwing it away.
- Daily `profitMargin` and `userCountStatistics` (and `runStatistics` for results) for [change − 28 d, change + 28 d].

**Classifying each change**

| Kind | Meaning |
|---|---|
| Price up / down | The primary unit's price changed by 5% or more on the free-plan tier (the same normalizer as `row.price`, `lib/portfolio.js:135-149`) |
| Paid tiers only | The free-plan price is the same, but a paid tier's price changed. Step 0 found these among the 35 of 101 entries with no free-plan change; the two inspected changed paid tiers or Apify's margin. Listed as "Paid-plan prices changed", with no headline readout. |
| Model change | For example, pay per result → pay per event. Listed as "Model change", with the same readout as a price change **only** if the guard passes. Units differ across models, so there's no "price %" — only revenue, users and runs, before and after. |
| Events edited | Events were added or removed but the primary price is unchanged. Listed with no readout. |
| Scheduled | `startedAt` is in the future. Shown as "Takes effect 18 Dec". |

**Readout** (pure, `lib/price-impact.js`)
- **Windows:** equal before and after windows of N = min(28, days since change, days of data before) full days. No readout under 7 days.
- **Metrics, each "before → after" with the change:**
  - revenue per day
  - paying users per day (or users when paying users aren't split out)
  - runs per day
  - revenue per paying user
- **Control:** the same metrics for the user's *other* Actors over the same windows. It is shown as "Your other Actors: revenue/day +4%" so the user can tell their own change from a market-wide one. It's left out when there are no other earning Actors.
- **Wording:** "after" and "since", never "because of".
- **Volume guard (Architect's required change):** a number is shown only when the before-window averaged 20 or more runs a day **and** $1 or more revenue a day, **and** the change in revenue per day is bigger than the before-window's own day-to-day spread (one standard deviation of daily revenue). Below the guard there's no number, only the markers on the daily chart and "Too little activity to compare". Step 0 counts how many of the user's Actors pass the guard; if almost none do, J2 ships as markers only.
- **Data:** the same month-edge merge as J1, applied to `profitMargin` and `userCountStatistics`. Past months are cached, and computed readouts go into a small view-cache entry (`price-impact`, about 1 KB per change) so raw responses aren't held longer than the API cache already holds them.

**UI**
- **A portfolio row note,** only when the guard passes: "Price ↓40% on 3 Dec · revenue/day $12 → $14 since (other Actors +4%)". It shows absolute values next to the change, so small bases are visible.
- **A "Pricing history" section in the row's detail** (the same disclosure pattern planned for Market). It holds a small table of every change and a readout card for the latest one. The daily revenue line has markers at each change; the dataviz rules apply.
- **A "Changed since" entry** when a scheduled change takes effect.
- **States:**

| State | What shows |
|---|---|
| No changes on record | "No price changes since this Actor was published" |
| Change less than 7 days ago | "Readout after 7 full days (on 10 Dec)" |
| Daily data partial or failed | The readout is hidden; the failed state with Retry is shown |
| Free Actor | "Free: no price to compare" |
| Events edited only | Listed, labelled "Events edited", no readout |

**Acceptance**
- Classification fixtures cover: tiered, events added, model change, scheduled and free.
- Equal-window math, including the boundary at a month edge.
- The control excludes the Actor itself.
- No readout with fewer than 7 days on either side.

### J3. Search rank against Store viewers (third)

**Builder question:** is my Store traffic moving because of search?

- **Built as:** F1 from the earlier design, with its strip, badges and tracked keywords. Those are needed to collect the data at all.
- **The join (the new part):** the Acquisition page's Store search card puts each keyword's best-rank trend beside the Actor's monthly viewers and the change in viewers. Triage's "Leaking" explanation gains: "Viewers −30% this month; best search rank for 'youtube transcript' fell #3 → #7 on 5 Dec."
- **Honesty:** viewers are monthly and ranks are daily readings, so the text states both periods and never claims a cause.
- **Depends on** the decision about the undocumented endpoint (section 6, decision 1).

### Cheap parity, shipped alongside (P1, P2)

- **P1, profile catalogue stats** (F2 in the earlier design): no requests, 1.5 days.
- **P2, weekly rank move on benchmark tags** (F3 in the earlier design): the job reads the gist revision from about 7 days ago, 2 days.

These are honest conveniences, not differentiators.

### J4. Rival moves against your revenue (later, gated by a spike)

- **What it would show:** on the J2 revenue chart and in triage, markers for rival price changes or new entrants in your niche, for example "Rival cut price 55% on 3 Dec". This needs the job's market file (F4 and F5 in the earlier design).
- **Gating:** a 2-day spike must first show that:
  - the niche rule picks sensible rivals on 5 real catalogs
  - `market.json` stays at 1.5 MB or less
  - 5 or more comparable prices exist for most earning Actors

  If the spike fails, J4 is dropped, not shrunk.

## 5. Order, estimates and verification

0. **Data check, 1 day, no UI.** It must answer:
   - How many "matters" Actors J1 would flag in the last 90 days.
   - How many of the user's Actors pass the J2 guard.
   - Whether scheduled pricing appears with a future `startedAt`. Step 0 already found 4 such entries, so this is confirmed.

   Then: Run J1 and J2 rules over the user's own Actors' daily data (and 5 public catalogs for J2 classification), count the flags, and tune thresholds (per the validate-before-building feedback). Output: a short table of flagged and not flagged, with reasons.
1. **J1, 3 days.** `lib/build-impact.js` with tests; the portfolio tag; the Debugging marker; a headless check with mocked series.
2. **J2, 4 days.** `lib/price-impact.js` with tests; keeping `pricingInfos`; the row detail; the chart markers.
3. **P1 and P2, 3.5 days.** One release together with J1 or J2.
4. **J3, 4 to 5 days,** after decision 1.
5. **J4 spike, 2 days,** then J4 itself (5 to 7 days) if the spike passes.

Each step follows the repo flow: `npm run check`, `npm test`, `npm run release:check`, a headless harness run, then `/code-review` before commit.

## 6. Pre-mortem (rev 1)

1. **"Readouts blamed a price change for a seasonal dip."** Mitigation: the control row from other Actors, equal windows, "since" wording, a 7-day minimum, and no single "verdict" colour on the readout. Colour appears only on the J1 regression tag, which is a failure-rate rule, not a causal claim about price.
2. **"The regression tag was noisy and builders turned it off."** Mitigation: step 0 tunes thresholds on real data, with minimum runs and days and a day-level persistence check. Track how many fire across the user's catalog before release.
3. **"Apify changed `/api/store-search` and J3 went dark."** Mitigation: J3 sits behind its own toggle and fails in place; J1 and J2 don't depend on it. Fallback: option C scope.
4. **"J1 missed a regression on the most active Actors, or flagged a fixed one."** The cause is several builds in 14 days (62% of sampled top Actors built in the last 14 days), or weekly batch Actors with mostly idle days. Mitigation: the before-window is capped at the previous build seen, zero-run days are skipped, and step 0 must include at least one Actor with 2 or more builds in 14 days and one with weekly or rarer runs. The result is recorded as a fixture in `test/build-impact.test.js`.
5. **Storage budget.** J1 build history is 5 entries × about 60 bytes per Actor, inside the existing `portfolio-builds` entry. J2 readouts are about 1 KB per change, capped at the 20 most recent changes, so about 20 KB. Both stay inside `MAX_VIEW_CACHE_BYTES` (3 MB). Raw daily responses stay in the API cache under its existing limits.

## 7. Decisions for the user

1. **Is it OK to call the undocumented `apify.com/api/store-search` for tracked keywords (J3)?**
2. **Build history:** keep using only the latest build date (no change to token use), or let the page script also call the read-only `/v2/acts/{id}/builds`, which would widen what the token is used for? The plan assumes the former.

## 8. ADR: lead with joins of public events and private outcomes

- **Decision:** build J1 (build regression check) first, then J2 (price change readout, gated by step 0), with P1 and P2 as cheap parity. Then J3 (search rank against viewers), pending the endpoint decision. J4 (rival moves against revenue) only if its spike passes. The market census in the earlier design is no longer a product on its own.
- **Drivers:**
  - Value no outside service can match. apifystats states it never touches Apify accounts.
  - Effort and risk: J1 and J2 reuse data the extension already loads.
  - Trust: still the storage permission only, and no wider token use.
- **Alternatives considered:**
  - A. Market parity first: rejected, because it's a thinner copy of a free and paid competitor that has history since July 2026.
  - C. Private only: kept as the fallback if the store-search endpoint is unusable.
- **Why chosen:**
  - 41% of sampled top Actors changed price in the last 90 days, and 62% built in the last 14 days.
  - Builders can't see what either did to revenue or to failed runs anywhere else.
  - Every input J1 needs exists already: the daily `runStatistics`, the build date from freshness, and the failure-rate formula.
- **Consequences:**
  - The readouts are "before and after", not causal. J2's numbers show only above a volume and spread guard.
  - J1 builds up its own build history from what it observes, so the first visits fall back to a 14-day window.
  - J3 depends on an undocumented Apify endpoint.
- **Follow-ups:**
  - Run step 0 and record its counts in this document.
  - Get the user's answer on decisions 1 and 2 in section 7.
  - Re-check whether to build J4 after the spike.

Review: Architect (steelman, tensions, code-verified claims), then Critic. ITERATE on rev 2 (three J1 ambiguities), APPROVE on rev 3.
