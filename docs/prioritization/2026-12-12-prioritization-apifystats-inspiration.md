# Ideas from apifystats.com, ranked (2026-12-12)

Source: a read of apifystats.com: home, methodology, stats, leaderboard, rating patterns, the three lists, tasks, badges, a platform page, a publisher page, an Actor page, the Store Lens extension page and its screenshots. Every idea was checked against live Apify API data on 2026-12-12.

## What apifystats is

- **The data:** a nightly scan of the public Store, about 137k Actors from 7.8k publishers, with every reading kept by date.
- **What it sells:** history and market context. Free for your own Actors; $29/mo Starter to follow rivals, keywords and platforms, with a morning email or Telegram report. An Agency plan with MCP access is "coming soon".
- **Its four pillars:**
  - One comparable price column, normalized to $ per 1,000.
  - Price and change history.
  - Store-search keyword rank, over 2,000 keywords re-crawled daily.
  - An A to E reliability grade built from success rate, a volume-smoothed rating, log-scaled adoption and freshness.
- **Store Lens (its free Chrome extension):** runs on apify.com Store search results. It adds a strip to each card (30-day sparkline, grade, success rate, price dot, open issues), a digest bar for the results, "Keep only" filter chips and a hover panel. It is aimed at buyers.
- **What it cannot see:** revenue, paying users, the Console funnel (viewers, input page views, starts), failed-run reasons, or anything private. Its own copy says "We never touch your Apify account".

## Where we stand

- **We have** private Console data, money first: revenue, profit, paying users, triage, freshness, run health and quality. Plus a public profile panel and a daily Builder Benchmark.
- **We don't have** history or market context. We can't say what rivals charge, where you rank in your niche or in search, or what changed in the market.
- **The opening:** put their kind of market context next to the private numbers only we have. Example: "Viewers fell 30% this week. You dropped from #3 to #7 for 'linkedin'. Two rivals cut their price."

## Strategic pillars (inferred from README and positioning)

1. **Money:** help builders earn more (revenue, pricing).
2. **Early warning:** catch problems before they cost users (failures, leaks, freshness).
3. **Competitive context:** where you stand against rivals.
4. **Trust:** only the storage permission, no servers of our own, nothing leaves the browser.

## Constraints checked against live data

- **Category pages are too big to fetch in the browser.** Store API items are about 5 KB each (5.2 MB per 1,000, because of `readmeSummary`). Category tags are broad: TRANSCRIPTS has 2,809 Actors, YOUTUBE 6,880, JOBS 15,066. Any rank or price work across a category has to run in the daily GitLab job, which already pages the whole Store, and be published as small per-category files.
- **The API's search order isn't the Store's.** For "youtube transcript" the API returns johnvc first; apify.com/store shows pintostudio first, because the site searches through Algolia. Keyword rank has to be read from the Store page itself.
- **Reviews and issues aren't in the public API.** `/v2/acts/{id}/reviews` and `/v2/acts/{id}/issues` both return 404. Review themes and issue counts would mean scraping pages plus an LLM server, so they are out.
- **The raw 7-day pace is skewed.** Among the top 1,000 Actors, the median of `users7 / (users30 × 7/30)` is 1.79, and 98% are above 1. Our "Losing users" 7-day rule (ratio ≤ 0.75) flags 16 of 920 eligible Actors. A median-normalized rule would flag 142. Ours is a proven lower bound, so it misses many real drops.
- **A benchmark data gap.** The Store list endpoint no longer returns `publicActorRunStats30Days`, so the benchmark has `monthlyRuns` missing for all 13,598 builders. `actorFirstSeen` is empty.

## RICE scoring

- **Reach:** the share of our installs that would see and use the feature in a month (0 to 1).
- **Impact:** 3 = massive, 2 = high, 1 = medium, 0.5 = low.
- **Confidence:** 1.0, 0.8 or 0.5.
- **Effort:** person-weeks.

| # | Idea | Reach | Impact | Conf | Effort | RICE | Pillar |
|---|------|------:|------:|-----:|------:|-----:|--------|
| 1 | Your rank in Store search, read from the page | 0.7 | 2 | 0.8 | 1 | 1.12 | Early warning, Competitive |
| 2 | Profile panel: user concentration, launch rhythm, newest Actor | 0.5 | 1 | 1.0 | 0.5 | 1.00 | Competitive |
| 3 | ~~Portfolio: revenue concentration tile~~. Already built as the "Profit concentration" tile, so dropped | n/a | n/a | n/a | n/a | n/a | Money |
| 4 | Methodology doc, plus an "as of" time on every number | 0.6 | 0.5 | 1.0 | 0.4 | 0.75 | Trust |
| 5 | Weekly rank move on the Builder Benchmark | 0.6 | 1 | 0.8 | 0.8 | 0.60 | Competitive |
| 6 | Market files from the job: niche rank, neighbours, price quartile | 0.8 | 2 | 0.5 | 3 | 0.27 | Competitive, Money |
| 7 | Price position in the "Reprice" action (needs 6) | 0.5 | 2 | 0.5 | 0.5 | 1.00 after 6 | Money |
| 8 | Market changes in "Changed since": rival price moves, new rivals (needs 6) | 0.7 | 2 | 0.5 | 1.5 | 0.47 after 6 | Early warning |
| 9 | Niche radar: what to build next (needs 6) | 0.3 | 2 | 0.5 | 2 | 0.15 | Money |
| 10 | Better week-drop signal (needs per-Actor history) | 0.6 | 1 | 0.5 | 1 | 0.30 | Early warning |

### Why each score

1. **Search rank.**
   - **What:** on apify.com/store search, mark your own Actors with their position, for example "You #4". Store each reading locally per keyword. Show the trend in the Console, next to triage's viewers.
   - **Why it matters:** search is the main way buyers find Actors, and we already see viewers drop. Linking the two is something apifystats can't do. It sends no new requests and needs no new permission.
   - **Why confidence is 0.8:** we don't yet know whether the results list fully renders. Only 4 results showed in a headless render, so it may be lazy or infinite scroll. It may also be personalized.
2. **Profile panel stats.** These come from data the panel already loads (per-Actor users30 and `createdAt`):
   - "2 of 11 Actors carry half the users"
   - "a new Actor every 182 days"
   - "newest Actor 10 days ago"

   This is apifystats' publisher page, shown on the profile itself.
3. **Revenue concentration.** For example "Top 3 Actors earn 76%". It's a risk signal, and a one-day change.
4. **Methodology and timestamps.** apifystats earns trust by publishing formulas, putting a date on every figure, and saying "an absent number is an absent number". We already follow the null-is-not-zero rule; we just don't say so in public.
5. **Weekly rank move.** For example "#38, up 3 this week". The job keeps last week's ranks and compares only builders present on both days, so nobody drops just because the Store grew. That is apifystats' cohort rule.
6. **Market files.**
   - **What the job would publish:** one small file per category tag, holding:
     - the run-length counts of users30, so the client can compute an exact rank
     - the top 300 Actors, each with id, name, users30, users7, rating, price per 1k and pricing model
     - price quartiles for each pricing model
   - **How it reaches users:** the gist already serves the benchmark, so it can hold these files. The extension fetches only the categories of the user's own Actors.
   - **Why confidence is 0.5:** category tags are broad, and pay-per-event units differ ("per transcript" against "per result"). So "comparable" has to be tested on real catalogs first.
7. **Price in Reprice.** For example "Most expensive quarter of 23 comparable pay-per-event Actors, and losing users". It joins their price gauge to our revenue and pace data.
8. **Market changes.** Diffing today's market files against yesterday's gives price moves and new entrants in your niches. This is apifystats' paid morning report, shown inside the Console with no account.
9. **Niche radar.** For each category: users per Actor, effective rivals (1/HHI), top-3 share, share of stale incumbents, new entrants and median price. Useful, but it's a new surface and the category data is noisy.
10. **Week drop.** Comparing an Actor's users7 with its own users7 a week earlier is the honest version. It needs per-Actor history from the job, so it comes after 6.

## Rejected, and why

- **An A to E letter grade.** Apify already shows a quality score, and our Quality page lists its fixes. A second, competing grade invites disputes; our action flags are more useful to act on.
- **Review themes or "what the stars are about".** There's no public reviews API (404). It would need scraping plus an LLM backend.
- **The rating-patterns tables.** Interesting, but a builder can't act on them, and they carry reputational risk.
- **README grade badges.** They need a server to render the SVG.
- **Email or Telegram digest.** It needs our own server and accounts, which breaks the "no servers" promise. The "Changed since" brief in the Console is our version.
- **Buyer strips on Store search cards.** Store Lens already does this for free, and buyers aren't our audience. Only the builder slice (idea 1) is kept.

## Sequencing and cut line

- **Now: quick wins, about 2 weeks.**
  - 1: search rank
  - 2: profile panel stats
  - 3: revenue concentration tile
  - 4: methodology and timestamps
  - 5: weekly rank move
  - Also look at the benchmark gap (`monthlyRuns` missing, `actorFirstSeen` empty).
- **Next: spike first, then build.**
  - Spend 2 days on idea 6: build 3 category files from one job run, and test "comparable" on the user's own catalog and a few large ones.
  - If it holds, build 6, then 7, then 8.
- **Later:** 9 (niche radar) and 10 (week-drop history).

## Key assumptions (re-rank if wrong)

- **The Store search page shows the same order to everyone, and its DOM can be read.** If either is false, idea 1 falls below the cut line.
- **Each category file stays small enough for the gist, and the job's runtime stays within GitLab limits.** If not, 6 to 9 need another host.
- **Builders want market context inside the Console more than on a separate site.** Evidence: apifystats charges $29/mo for that context, but has no private data to put it next to.
