# Market context for Insights Plus: UI and technical design (2026-12-12)

Follows `docs/prioritization/2026-12-12-prioritization-apifystats-inspiration.md`. This document is planning only. Every factual claim below was checked against live data or our code on 2026-12-12.

## 1. Scope

| ID | Feature | Where it shows |
|----|---------|----------------|
| F1 | Your rank in Store search, with history | apify.com/store search, and the Console's Acquisition page |
| F2 | Profile panel catalogue stats | the panel on apify.com builder profiles |
| F3 | Weekly rank move on the Builder Benchmark | the rank tags on profiles |
| F4 | Market context: niche rank, neighbours, price position | Console portfolio rows |
| F5 | Market changes: rival price moves and new entrants | the portfolio's "What moved since" note, and the F4 detail |

Dropped: the revenue concentration tile. The portfolio already has "Profit concentration" (`content/portfolio.js` `renderSummary`).

## 2. What the checks found

1. **The Store search list is virtualized.**
   - Rows are positioned absolutely: `.ActorStoreSearchListRow` with `top: 1860px` inside `.ActorStoreSearchListContainer`.
   - Cards are `a[data-test="actor-card"][href="/user/name"]`.
   - Only the visible rows exist in the DOM, so a card's position in the DOM is not its rank.
2. **The Store page gets its results from a same-origin endpoint.**
   - The endpoint is `GET https://apify.com/api/store-search?search=<q>&limit=<n>`.
   - It returns `{items, recommId}` in exactly the order the page shows, with pintostudio first for "youtube transcript". The public API puts johnvc first.
   - `limit` works up to 100; 250 returns an error. `offset` and `page` are ignored.
   - Anonymous calls returned an identical order 3 times in a row.
   - `recommId` suggests a recommendation engine, so the order may be personalized when a user is signed in.
3. **Store list items carry Apify's derived tags; Actor records don't.**
   - List items have a median of 9 tags, mixing platform, use-case and data-type tags. For example: YOUTUBE, TRANSCRIPTS, EXTRACT_VIDEO_TRANSCRIPTS_AND_CAPTIONS.
   - `/v2/acts/{id}` has only 1 to 3 broad categories, such as AUTOMATION (5,188 Actors).
   - So niches must come from the list items, which only the daily job reads in full.
4. **Even the narrowest tags are large.** EXTRACT_VIDEO_TRANSCRIPTS_AND_CAPTIONS has 2,139 Actors, EXTRACT_VEHICLE_LISTINGS has 1,422, LEAD_ENRICHMENT has 1,945. Most have almost no users, so rank has to be "of the Actors used this month", not "of all of them".
5. **Full Store pages are heavy.** 1,000 list items weigh 5.2 MB, mostly `readmeSummary`. A browser can't page a whole niche.
6. **Storage is capped.** `chrome.storage.local` allows 10 MB in total, and `lib/cache.js` already budgets up to 3 MB for the benchmark. Any market data we cache has to stay small.
7. **There is no background service worker and no optional permissions.** Content scripts fetch with the page's origin. That means:
   - The apify.com script can call `apify.com/api/store-search` same-origin.
   - The Console script can't.
   - Gist raw URLs allow any origin, so both scripts can read the gist.
8. **`lib/benchmark.js` already has `rankMovement(snapshot, previousSnapshot, …)` and `sameCohort()`.** Nothing calls them yet.
9. **The daily job already pages the whole Store, one profile at a time** (`scanProfile`, then `addActors`). A second accumulator can read the same pages with zero extra requests.

## 3. Non-functional requirements

- **Permissions:** stay `storage` only. No new host permission, which would trigger a Web Store permission warning.
- **Servers:** none of our own. Data comes from Apify, plus the existing gist, written by the GitLab job.
- **Privacy:**
  - Own Actors and keywords stay in `chrome.storage.local`.
  - Requests to apify.com carry no extra identifiers and use `credentials: "omit"`.
  - The market file is one file for everyone, so fetching it doesn't reveal which niche the user is in.
- **Request budget, F1:**
  - At most 10 tracked keywords.
  - Each keyword refreshed at most once every 20 hours, one request at a time, 2 seconds apart.
  - Plus one request when the user searches the Store themselves.
- **Storage budget:** the market slice ≤ 300 KB (only the user's niches), search history ≤ 100 KB.
- **Payload budget:** `market.json` ≤ 1.5 MB raw. Gist raw is served gzip, about 300 KB on the wire. It's fetched at most every 12 hours.
- **Failure:**
  - Every new region fails on its own, with its own message and Retry.
  - Nothing replaces Apify's own UI.
  - Missing data is never shown as 0.
- **Toggles:** new entries in `lib/features.js`: `storeSearch` (apify.com) and `market` (Console, requires `portfolio`). F2 and F3 ride on the existing profile and benchmark switches.
- **Tests:**
  - Pure logic goes in `lib/*.js` and is tested with `node:vm`, as the current tests do.
  - The UI is checked in headless Chrome against mocked endpoints, as with freshness.

## 4. Architecture

```
GitLab CI (daily, 09:17 IST)
  scripts/refresh-builder-benchmark.js
    ├─ scanProfile pages ──► benchmark accumulator (existing)
    │                    └─► market accumulator (new, lib/market.js)
    ├─ GET gist commits ──► the revision from about 7 days ago (F3) and yesterday's market.json (F5)
    └─ PATCH gist ──► builder-rankings.json (+ rankDelta7d) and market.json (new)
                                   │ (raw, CORS *)
           ┌───────────────────────┴────────────────────┐
   console.apify.com                               apify.com
   portfolio.js ─► AAP_MARKET (lib)                profile-sort.js (F2, F3 tag)
     rank, neighbours, price,                      store-search.js (F1, new)
     changes (F4, F5)                                ├─ same-origin /api/store-search
   acquisition.js ─► search standing card (F1)       └─ marks your cards, saves readings
        ▲                                                      │
        └──── chrome.storage.local ────────────────────────────┘
              aap.ownActors (written by Console)
              aap.searchTracking (written by apify.com)
```

## 5. Decisions (ADR summaries)

**ADR-1: F1 reads rank from `apify.com/api/store-search`.**
- **Options considered:**
  - The DOM: virtualized, so it can't give a rank.
  - The public Store API: different order.
  - A MAIN-world `fetch` hook like `token-sniffer.js`: passive, but it only sees what the user searches, and it's more code injected into Apify's page.
  - The same-origin endpoint, with `credentials: "omit"`.
- **Chosen:** the endpoint. It gives the exact top 100, and omitting credentials gives the anonymous order a new buyer sees.
- **Cost:** it's an undocumented endpoint and may change. If it does, F1 shows "Couldn't read Store search", keeps its history, and the Diagnostics report records the response shape.

**ADR-2: market data is computed in the job.**
- **Why:** niche tags exist only on list items, and a niche weighs megabytes, so the browser can't do it.
- **Cost:** the data is up to about a day old. It's labelled "as of <capturedAt>".

**ADR-3: one `market.json` in the existing gist, not one file per category.**
- **Why:** a single file doesn't tell GitHub which niche a user cares about, it has one cache entry, and publishing is one atomic PATCH.
- **Cost:** everyone downloads everything, about 300 KB gzipped every 12 hours.
- **Fallback:** if the spike shows it's over 1.5 MB, raise the minimum users per Actor. The file records `minUsers` and the UI states it.

**ADR-4: history comes from the gist's own revisions; there's no new store.**
- **F5:** the job reads yesterday's `market.json` before it overwrites it, and carries a rolling 30-day `changes` list inside the file.
- **F3:** the job lists `GET /gists/{id}/commits`, picks the revision nearest 7 days old, and fetches its `builder-rankings.json`.
- **Cost:** if a run is missed, the comparison window stretches. The file always states the two dates compared.

**ADR-5: the niche is the narrowest Store tag with at least 20 Actors that had users in the last 30 days.**
- **What the check showed:** broad tags such as AUTOMATION are useless, and narrow use-case tags such as EXTRACT_VIDEO_TRANSCRIPTS_AND_CAPTIONS look right.
- **Still to test in the spike:** do pairs of tags (platform plus data type, for example YOUTUBE with TRANSCRIPTS) give a better niche on 5 real catalogs?
- **The label** is a humanized tag name ("Video transcripts and captions") with the tag's Actor count.

**ADR-6: price comparison is narrow, and gives no verdict.**
- **What is compared:** the same niche, the same pricing model, the price of the primary event × 1,000, at the tier a free-plan user pays. This uses the same normalizer as `row.price` in `lib/portfolio.js`, so the portfolio and the job agree.
- **When it shows:** only with 5 or more comparable Actors.
- **How it's worded:** "Highest quarter of 23 · median $3.00 / 1K". Never "overpriced".
- **Why:** unit names differ between Actors ("per transcript" against "per result"), so the comparable list is always visible for the user to judge.

**ADR-7: F3 movement ships inside `builder-rankings.json`.**
- **Format:** `rankDelta7d` per builder, `[monthlyUsers, totalUsers, …]` in `RANK_METRIC_KEYS` order, with `null` where the builder wasn't in both cohorts.
- **Rule:** it reuses `sameCohort` and `rankMovement`.
- **Budget:** about 15 bytes × 13.6k builders, roughly 200 KB, which keeps the file under the 3 MB cache cap. Measure it in the spike; if it's tight, publish only the metrics shown on tags.

## 6. Feature designs

Each feature lists every state, following the states skill. "n/a" means the state can't occur, with the reason.

### F1: your rank in Store search

**Recognizing your Actors**
- The portfolio writes `aap.ownActors = {savedAt, actors: [{id, username, name, title}]}` once it has loaded.
- It writes one entry per Console organization and personal account, and apify.com takes the union of all of them.

**UI on apify.com/store?search=q** (`content/store-search.js`)
- **A one-line strip above the results**, in the Console card style:
  - It reads, for example: `Your Actors for "youtube transcript": #3 YouTube Transcript Scraper ▲2 since 9 Dec · #41 Transcript Extractor · 2 more not in the top 100` and `[☆ Track]`.
  - ▲ and ▼ compare with the last saved reading at least 20 hours old.
  - The Track button holds an `aria-pressed` state. Up to 10 keywords can be tracked; at the limit it reads "10 of 10 tracked, remove one in the Console".
- **A small "You · #3" badge on your own cards.** A MutationObserver on `.ActorStoreSearchListContainer` re-applies it as rows scroll in and out. The number comes from the endpoint, never from the DOM.

**UI in the Console: a "Store search" card on the Acquisition page** (next to viewers, which search drives)
- A table with one row per keyword: best rank, which Actor holds it, change over 7 days, a 14-reading sparkline, and when it was last checked.
- An input to add a keyword and a × to remove one.
- Acquisition triage rows get a note, for example `#3 for "youtube transcript" ▼2`.

**Refresh**
- Whenever any apify.com page loads, `store-search.js` refreshes keywords whose last reading is more than 20 hours old, sequentially and 2 seconds apart.
- The Console can't refresh by itself (point 7 in section 2), so it says when the data is from.

**Data**
- `aap.searchTracking = {keywords: [{q, addedAt, readings: [{at, ranks: {actorId: position|null}, top: 100}]}]}`, keeping the last 60 readings per keyword.
- `lib/search-rank.js` holds the pure functions: parse, best rank, movement, prune.

| State | What shows |
|-------|------------|
| Populated | The strip, badges and card table as above |
| First run (no own Actors saved) | Strip: "Open Insights Plus in the Console once so it can recognize your Actors." No badges. |
| First run (nothing tracked) | Console card: "Track the searches buyers use to find your Actors" with the input. The table keeps its header. |
| None of your Actors in the top 100 | Strip: "None of your Actors are in the top 100 for 'q'", plus Track |
| Loading | Strip: skeleton line of the same height. Badges appear when ready. |
| Endpoint failed (network or 5xx) | Strip: "Couldn't read Store search · Retry" in place. History is untouched. |
| Endpoint shape changed | The same message, and the shape is logged to Diagnostics |
| Stale (newest reading over 48 hours old) | Console card: "Last checked 3 days ago. Visit apify.com to refresh." |
| Filtered to zero | n/a: no filters |
| End of list | Ranks stop at 100: "not in top 100", never a made-up number |

### F2: profile panel catalogue stats

**UI**
- A third group in the panel, "Catalogue", under "Run activity" and "Community", built with the existing `createRows`.
- Its rows:
  - **Half the users from:** for example "2 of 11 Actors". This is the smallest number of Actors whose monthly users add up to 50% or more.
  - **Top Actor's share:** for example "31%".
  - **New Actors, last 12 months:** for example "14 · one every 26 days".
  - **Newest Actor:** for example "10 days ago".
- **Data:** `mau` per Actor (already loaded) and `createdAt` (already in `DETAIL_FIELDS`). No new requests.
- **Logic:** `catalogueStats(actors, now)` in `lib/profile-sort.js`, unit-tested.
- **Tooltip:** "Counts Actors still listed. Deleted Actors are not included."

| State | What shows |
|-------|------------|
| Populated | The rows above |
| Details loading | The same "…" pending treatment as "Monthly runs" |
| Some details failed | The rows that depend on `createdAt` show "—", with a tooltip "Couldn't check 2 of 11 Actors". The concentration rows still show. |
| One Actor | The two concentration rows are hidden (meaningless). The other rows stay. |
| No users this month | "Half the users from" shows "—", with a tooltip "No monthly users" |
| No Actor created in 12 months | "None in 12 months" |

### F3: weekly rank move

**UI**
- The existing tag `#38 · Monthly users` becomes `#38 · Monthly users ▲3`.
- The tooltip reads "Up 3 places since 5 Dec, among the 12,904 builders ranked on both days."
- The arrow uses success or danger colour, and the text carries the meaning, so colour isn't the only signal.

**Job**
- List the gist's commits and pick the one nearest 7 days old, accepting 5 to 10 days.
- Load that snapshot and check its `definitionVersion` matches.
- Compute `rankDelta7d` with the existing `rankMovement`, and add `scan.movementSince`.

**Client**
- `buildTagModel` reads `rankDelta7d` when it's present.

| State | What shows |
|-------|------------|
| Moved | ▲n or ▼n |
| No change | No arrow. The tooltip says "No change since 5 Dec". |
| No comparison (first run, definition changed, or not in both cohorts) | No arrow. The tooltip says why. Never "0". |
| Stale snapshot | The existing " · stale" label, and the move is hidden |

### F4: market context in the portfolio

**Job (`lib/market.js`, which the job loads through `loadBrowserModule`)**
- **For every list item:** count the Actors per tag, and the used Actors (users30 ≥ 1) per tag.
- **For Actors with users30 ≥ `minUsers`** (10 to start; the spike sets it), keep a compact row:
  - `[id, username, name, title≤60, users30, users7, users90, rating, reviewCount, model, pricePer1k, unit, tagIdx[]]`
- **The file:**
  - `{schemaVersion, capturedAt, minUsers, tags: [{key, label, actors, used}], actors: [...], niches: {tagIdx: [actorIdx sorted by users30]}, changes: [...]}`
- **Niche:** chosen per ADR-5, from the narrowest tag.

**Client (`lib/market.js` plus `content/portfolio.js`)**
- **Fetching:** load `market.json` the way `content/benchmark.js` loads its snapshot, with a 12-hour view cache.
- **Caching:** keep only the niches of the user's own Actors (≤ 300 KB).
- **Per row, a note in the existing notes slot:**
  - `#12 of 340 in Video transcripts` (rank among used Actors in the niche)
  - `Price: highest quarter of 23`, shown only when there are 5 or more comparable Actors
- **The "Reprice" action tooltip** gains a line: "Comparable Actors charge a median $3.00 / 1K."
- **A "Market" disclosure under the Actor name** (a button with `aria-expanded`) opens a detail row spanning the table:
  - **Left, "Around you":** 5 Actors above and 5 below you by monthly users. Columns: rank, Actor (a link to its Store page), users/30d, change over the last 7 days, price / 1K, rating. Your row is highlighted with a "You" label.
  - **Right, "Price among 23 comparable Actors":** a dot strip on a single log-$ axis, with grey dots, your dot in the accent colour and labelled, and the quartile bands shaded lightly. Hovering a dot shows a tooltip. A plain list is available for screen readers. This follows the dataviz rules: one hue, direct labels, no dual axis.
  - **Bottom:** "Recent changes in this niche, 30 days" (F5).
  - **The footer:** "Market data from 11 Dec, 09:17 · Actors with 10+ monthly users".

| State | What shows |
|-------|------------|
| Populated | The notes, the Reprice line and the detail as above |
| Market loading | No notes yet, which avoids layout shift since notes are optional. The detail shows a skeleton table with its header. |
| Market failed | The detail reads "Couldn't load market data · Retry" in place. The notes are left out. |
| Stale (over 36 hours old) | The footer turns warning-coloured: "Market data from 9 Dec, may be out of date" |
| Actor not in Store (private) | The note "Not in Store" already exists. There's no Market button. |
| Below `minUsers` | The detail reads "Market rank starts at 10 monthly users. This Actor had 4." Leaders in the niche are still listed. |
| Niche too small (under 20 used) | "Fewer than 20 used Actors share a category with this one, so there's no ranking." |
| Price comparison not possible (fewer than 5 comparable, or a free Actor) | No price note, and the detail explains why |
| You are #1 | "Around you" shows the 10 below you. Nothing above. |

### F5: market changes

- **The job** diffs today against yesterday's `market.json`:
  - A price change of 5% or more with the same model and unit.
  - A change of pricing model.
  - A new entrant: an Actor that wasn't among the `minUsers`+ Actors in that niche yesterday.
  - Entering or leaving a niche's top 10.
- Each change is kept for 30 days as `[date, actorIdx, type, from, to]`.
- **The UI:**
  - The portfolio's "What moved since …" note gains a line, for example "In your markets: 2 price cuts, 1 new rival with 10+ users."
  - Each F4 detail lists the changes in its niche, newest first, for example "3 Dec · Reddit Scraper Lite cut its price $4.00 → $1.80 / 1K (−55%)".
- **States:**
  - **No previous file** (the first day): "Tracking changes from 11 Dec". It never shows an empty list as "no changes".
  - **No changes in 30 days:** "No price moves or new rivals in 30 days".

## 7. Order of work, with estimates

1. **Spike, 2 days, no UI.** Run the market accumulator on one full job scan, locally with `BUILDER_BENCHMARK_OUTPUT`. Measure:
   - the file size at `minUsers` of 5, 10 and 20
   - the niche picked (single tag against tag pairs) for 5 real catalogs, including the user's own
   - how often 5 or more comparable prices exist
   - the size of `rankDelta7d`

   Go or no-go for F4 and F5 depends on these numbers.
2. **F2, 1.5 days.** Profile catalogue stats, with tests.
3. **F3, 2 days.** Job movement, plus the tag arrow, with tests.
4. **F1, 4 days.** The ownActors hand-off, `store-search.js`, `lib/search-rank.js`, the Console card, a feature toggle, and a headless test with a mocked endpoint.
5. **F4, 5 days.** Market file and client, notes, detail and price strip.
6. **F5, 2 days.** The diff in the job, and the UI lines.

F2 and F3 can ship together in one release. F1 is a release of its own. F4 and F5 follow once the spike is a go.

## 8. Risks and mitigations

| Risk | Mitigation |
|------|------------|
| Apify changes or blocks `/api/store-search` | F1 fails in place and keeps its history. It's a switchable feature, and Diagnostics captures the shape. |
| Our automated checks show up as searches in Apify's analytics or recommendations (`recommId`) | Hard caps: 10 keywords, once per 20 hours, `credentials: "omit"`. Say so in PRIVACY.md. |
| Signed-in personalization makes our anonymous rank differ from what the builder sees | Label it "rank for a signed-out visitor" |
| The market file grows past its budget | `minUsers` adapts, and the file states it |
| The gist API or token expires and the job stops | The existing alert path (see the GitLab memory note). The UI's stale states label old data. |
| Category tags misplace an Actor | The niche label and the full neighbour list are always visible, and no verdict wording is used |
| More GitLab runtime | The market accumulator reads pages already fetched, so there are no extra requests. The gist history step adds 2 requests. |

## 9. Open decisions for the user

1. **Is it acceptable to call Apify's undocumented `/api/store-search` for F1?** The alternative is passive-only: no tracked keywords, ranks only for searches the user runs, read through a MAIN-world hook.
2. **Where should the Console's search card live?** Acquisition (recommended) or Portfolio.
3. **F4 depends on the spike.** Should I run the spike first, before any UI?
