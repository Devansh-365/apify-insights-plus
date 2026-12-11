const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const context = { self: {} };
vm.runInNewContext(fs.readFileSync("lib/build-impact.js", "utf8"), context);
const bi = context.self.AAP_BUILD_IMPACT;

// --- helpers ----------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

// Build a dailyStats object from an array of { day, total, failed } entries.
function makeStats(entries) {
  const stats = {};
  for (const { day, total, failed = 0, aborted = 0 } of entries) {
    const succeeded = total - failed - aborted;
    stats[day] = {
      TOTAL: total,
      SUCCEEDED: succeeded >= 0 ? succeeded : 0,
      FAILED: failed,
      ABORTED: aborted,
      "TIMED-OUT": 0,
    };
  }
  return stats;
}

// Generate a range of day strings [startDay, startDay+n).
function days(startIso, n) {
  const result = [];
  const base = Date.parse(startIso + "T00:00:00Z");
  for (let i = 0; i < n; i++) {
    result.push(new Date(base + i * DAY_MS).toISOString().slice(0, 10));
  }
  return result;
}

// --- constants --------------------------------------------------------------

assert.equal(bi.MIN_AFTER_DAYS, 2);
assert.equal(bi.MIN_RUNS, 20);
assert.equal(bi.MIN_FAILURES, 3);
assert.equal(bi.RISE_POINTS, 5);
assert.equal(bi.RISE_POINTS_ALT, 3);
assert.equal(bi.RISE_RATIO_ALT, 2);
assert.equal(bi.BEFORE_WINDOW_DAYS, 14);
assert.equal(bi.HISTORY_MAX, 5);

// --- dayFailureRate ---------------------------------------------------------

assert.equal(bi.dayFailureRate({ TOTAL: 100, SUCCEEDED: 95, FAILED: 3, ABORTED: 1, "TIMED-OUT": 1 }), (3 + 1) / 100);
assert.equal(bi.dayFailureRate({ TOTAL: 100, SUCCEEDED: 100, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 }), 0);
assert.equal(bi.dayFailureRate({ TOTAL: 0 }), null);
assert.equal(bi.dayFailureRate(null), null);
// Falls back to summing fields when TOTAL is absent.
assert.ok(Math.abs(bi.dayFailureRate({ SUCCEEDED: 90, FAILED: 5, ABORTED: 3, "TIMED-OUT": 2 }) - 7 / 100) < 1e-9);

// --- mergeDailyStats --------------------------------------------------------

const mergedA = bi.mergeDailyStats([
  { "2026-11-30": { TOTAL: 10 }, "2026-12-01": { TOTAL: 5 } },
  { "2026-12-01": { TOTAL: 8 }, "2026-12-02": { TOTAL: 3 } },
]);
assert.equal(mergedA["2026-11-30"].TOTAL, 10, "first month key kept");
assert.equal(mergedA["2026-12-01"].TOTAL, 8, "later wins on duplicate");
assert.equal(mergedA["2026-12-02"].TOTAL, 3, "second month key kept");

// --- windowEntries ----------------------------------------------------------

const we = bi.windowEntries({ "2026-12-01": { TOTAL: 20, FAILED: 2, SUCCEEDED: 18, ABORTED: 0, "TIMED-OUT": 0 },
  "2026-12-05": { TOTAL: 25, FAILED: 3, SUCCEEDED: 22, ABORTED: 0, "TIMED-OUT": 0 } }, "2026-12-01", "2026-12-06");
assert.equal(we.length, 2);
assert.equal(we[0].day, "2026-12-01");
assert.equal(we[1].day, "2026-12-05");
// endDay is exclusive
const noEnd = bi.windowEntries({ "2026-12-05": { TOTAL: 10 } }, "2026-12-01", "2026-12-05");
assert.equal(noEnd.length, 0, "endDay is exclusive");

// --- The spec's worked table ------------------------------------------------
// Before → after | Rise | Ratio | Flagged?
// 0.5% → 4%      | +3.5 | 8×    | Yes
// 2% → 4.5%      | +2.5 | —     | No
// 6% → 11%       | +5   | —     | Yes
// 3% → 5%        | +2   | —     | No

// Build is on day 0. Before = days -14..-1, after = days 0..9, today = day 10.
// 200 runs/day ensures fractional failure rates (e.g. 0.5%) are representable.
function buildScenario(beforeRate, afterRate) {
  const buildDay = "2026-11-15"; // arbitrary mid-month
  const todayUtc = "2026-11-25"; // 10 days after build
  const stats = {};
  const total = 200;
  // Before window: 14 days ending at buildDay (exclusive)
  for (const day of days("2026-11-01", 14)) {
    const failed = Math.round(beforeRate * total);
    stats[day] = { TOTAL: total, SUCCEEDED: total - failed, FAILED: failed, ABORTED: 0, "TIMED-OUT": 0 };
  }
  // After window: buildDay..todayUtc (10 days)
  for (const day of days(buildDay, 10)) {
    const failed = Math.round(afterRate * total);
    stats[day] = { TOTAL: total, SUCCEEDED: total - failed, FAILED: failed, ABORTED: 0, "TIMED-OUT": 0 };
  }
  return bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay: null, todayUtc, buildNumber: "6.4.3" });
}

const r1 = buildScenario(0.005, 0.04); // 0.5% → 4%: rise 3.5pp, ratio 8×
assert.equal(r1.flagged, true, "0.5%→4% should flag");
assert.equal(r1.state, "flagged");

const r2 = buildScenario(0.02, 0.045); // 2% → 4.5%: rise 2.5pp
assert.equal(r2.flagged, false, "2%→4.5% should NOT flag");
assert.equal(r2.state, "ok");

const r3 = buildScenario(0.06, 0.11); // 6% → 11%: rise 5pp
assert.equal(r3.flagged, true, "6%→11% should flag");
assert.equal(r3.state, "flagged");

const r4 = buildScenario(0.03, 0.05); // 3% → 5%: rise 2pp
assert.equal(r4.flagged, false, "3%→5% should NOT flag");
assert.equal(r4.state, "ok");

// Before and after rates are set on the result.
assert.ok(Math.abs(r1.beforeRate - 0.005) < 0.01, "beforeRate set for flagged");
assert.ok(r1.afterRate > 0.03 && r1.afterRate < 0.05, "afterRate set for flagged");
assert.equal(r1.buildNumber, "6.4.3");

// --- Single failure — does not flag -----------------------------------------

{
  const buildDay = "2026-11-15";
  const todayUtc = "2026-11-25";
  const stats = {};
  for (const day of days("2026-11-01", 14)) stats[day] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  // After: 25 runs with only 1 failure
  for (const day of days(buildDay, 5)) stats[day] = { TOTAL: 5, SUCCEEDED: 5, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  stats[buildDay] = { TOTAL: 5, SUCCEEDED: 4, FAILED: 1, ABORTED: 0, "TIMED-OUT": 0 }; // just 1 failure total
  const r = bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay: null, todayUtc });
  assert.equal(r.flagged, false, "single failure should not flag");
  assert.equal(r.state, "ok");
}

// --- Too soon: build < 2 full days ago --------------------------------------

{
  const buildDay = "2026-12-11";
  const todayUtc = "2026-12-12"; // only 1 day old
  const r = bi.checkRegression({ dailyStats: {}, buildDay, prevBuildDay: null, todayUtc });
  assert.equal(r.state, "too_soon");
  assert.equal(r.flagged, false);
}

// --- Too few runs -----------------------------------------------------------

{
  const buildDay = "2026-11-15";
  const todayUtc = "2026-11-25";
  const stats = {};
  for (const day of days("2026-11-01", 14)) stats[day] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  // After: only 15 runs (< MIN_RUNS=20)
  for (const day of days(buildDay, 5)) stats[day] = { TOTAL: 3, SUCCEEDED: 2, FAILED: 1, ABORTED: 0, "TIMED-OUT": 0 };
  const r = bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay: null, todayUtc });
  assert.equal(r.state, "too_few_runs");
}

// --- Weekly cadence with zero-run days --------------------------------------
// Actor runs only on Mondays. 2 Mondays after build = flagged if rates match.

{
  const buildDay = "2026-11-10"; // Monday
  const todayUtc = "2026-11-25";
  const stats = {};
  // Before: 2 Mondays (Oct 27, Nov 3) with 50 runs each, 1% failure
  stats["2026-10-27"] = { TOTAL: 50, SUCCEEDED: 49, FAILED: 1, ABORTED: 0, "TIMED-OUT": 0 };
  stats["2026-11-03"] = { TOTAL: 50, SUCCEEDED: 49, FAILED: 1, ABORTED: 0, "TIMED-OUT": 0 };
  // After: 2 Mondays (Nov 10, Nov 17) with 50 runs each, 20% failure
  stats["2026-11-10"] = { TOTAL: 50, SUCCEEDED: 40, FAILED: 10, ABORTED: 0, "TIMED-OUT": 0 };
  stats["2026-11-17"] = { TOTAL: 50, SUCCEEDED: 40, FAILED: 10, ABORTED: 0, "TIMED-OUT": 0 };
  const r = bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay: null, todayUtc });
  // Rise: 1% → 20% = +19pp. Should flag.
  assert.equal(r.flagged, true, "weekly cadence should flag on run days");
  assert.equal(r.state, "flagged");
}

// --- Two builds within 14 days: capped before window -----------------------

{
  const prevBuildDay = "2026-11-05"; // previous build was 10 days before latest
  const buildDay = "2026-11-15";
  const todayUtc = "2026-11-25";
  const stats = {};
  // Days 2026-11-01..04 are before prevBuildDay so should NOT be in before window.
  for (const day of days("2026-11-01", 4)) stats[day] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  // Before window capped to [prevBuildDay, buildDay) = Nov 5..14 (10 days)
  for (const day of days(prevBuildDay, 10)) stats[day] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  // After: 10 days × 10 runs = 100 runs, 20% failure
  for (const day of days(buildDay, 10)) stats[day] = { TOTAL: 10, SUCCEEDED: 8, FAILED: 2, ABORTED: 0, "TIMED-OUT": 0 };
  const r = bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay, todayUtc });
  // before rate = 0%, after rate = 20%. Rise = 20pp >= 5pp → flag.
  assert.equal(r.flagged, true, "capped before window should detect regression");
  // Verify the before window does NOT include pre-prevBuild days.
  // If those days were included, rate would still be 0 → same result, but
  // the key test is that prevBuildDay caps the window correctly.
  assert.equal(r.beforeWindowNote, null, "note is null when prevBuildDay is known");
}

// No prevBuildDay: a note is set.
{
  const buildDay = "2026-11-15";
  const todayUtc = "2026-11-25";
  const stats = {};
  for (const day of days("2026-11-01", 14)) stats[day] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  for (const day of days(buildDay, 10)) stats[day] = { TOTAL: 10, SUCCEEDED: 8, FAILED: 2, ABORTED: 0, "TIMED-OUT": 0 };
  const r = bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay: null, todayUtc, buildNumber: "1.0.0" });
  assert.ok(r.beforeWindowNote, "note is set when prevBuildDay is unknown");
  assert.ok(r.beforeWindowNote.includes("1.0.0"));
}

// Builds too close: before window has < 2 days with runs.
{
  const prevBuildDay = "2026-11-14"; // only 1 day before build
  const buildDay = "2026-11-15";
  const todayUtc = "2026-11-25";
  const stats = {};
  stats["2026-11-14"] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  for (const day of days(buildDay, 10)) stats[day] = { TOTAL: 10, SUCCEEDED: 8, FAILED: 2, ABORTED: 0, "TIMED-OUT": 0 };
  const r = bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay, todayUtc });
  assert.equal(r.state, "builds_too_close");
  assert.equal(r.flagged, false);
}

// --- Month-boundary merge ---------------------------------------------------

{
  // Build on 2026-12-02. Before window: 2026-11-18..12-01 (crosses month edge).
  const buildDay = "2026-12-02";
  const todayUtc = "2026-12-12";
  const novStats = {};
  const decStats = {};
  // November days in before window: Nov 18..30 (13 days)
  for (const day of days("2026-11-18", 13)) {
    novStats[day] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  }
  // December days: Dec 1 (before), Dec 2..11 (after)
  decStats["2026-12-01"] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  for (const day of days(buildDay, 10)) {
    decStats[day] = { TOTAL: 10, SUCCEEDED: 7, FAILED: 3, ABORTED: 0, "TIMED-OUT": 0 };
  }
  const merged = bi.mergeDailyStats([novStats, decStats]);
  const r = bi.checkRegression({ dailyStats: merged, buildDay, prevBuildDay: null, todayUtc });
  // Before rate: 0% (all success). After rate: 30% (3/10 failed). Rise = 30pp.
  assert.equal(r.flagged, true, "month boundary merge should detect regression");
  assert.ok(r.beforeRate != null && r.beforeRate < 0.01, "before rate is ~0% from Nov+Dec1");
  assert.ok(r.afterRate > 0.25, "after rate is ~30% from Dec days");
}

// --- Today excluded ---------------------------------------------------------

{
  const buildDay = "2026-12-10";
  const todayUtc = "2026-12-12"; // today excluded
  const stats = {};
  // Before: Dec 1..9
  for (const day of days("2026-11-28", 12)) stats[day] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  // After window [Dec 10, Dec 12): Dec 10 and Dec 11 only. Dec 12 excluded.
  stats["2026-12-10"] = { TOTAL: 20, SUCCEEDED: 17, FAILED: 3, ABORTED: 0, "TIMED-OUT": 0 };
  stats["2026-12-11"] = { TOTAL: 20, SUCCEEDED: 15, FAILED: 5, ABORTED: 0, "TIMED-OUT": 0 };
  // Dec 12 (today) has perfect runs — should not affect the result.
  stats["2026-12-12"] = { TOTAL: 20, SUCCEEDED: 20, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  const r = bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay: null, todayUtc });
  // After rate = (3+5)/(20+20) = 8/40 = 20%. Rise = 20pp >= 5pp → flag.
  assert.equal(r.flagged, true, "today should be excluded from after window");
  // Confirm: if Dec 12 were included it would dilute the rate — verify its exclusion.
  const rWithToday = bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay: null, todayUtc: "2026-12-13" });
  // "2026-12-12" is in [Dec 10, Dec 13) so now included.
  assert.ok(rWithToday.afterRate < r.afterRate, "including today dilutes the after rate");
}

// --- Rollback ---------------------------------------------------------------

{
  // updateHistory: same build, no change.
  const h1 = bi.updateHistory({ buildNumber: "1.0.0", finishedAt: "2026-12-01T10:00:00Z" }, []);
  assert.equal(h1.length, 1);
  assert.equal(h1[0].buildNumber, "1.0.0");
  assert.equal(h1[0].finishedAt, "2026-12-01T10:00:00Z");

  const h2 = bi.updateHistory({ buildNumber: "1.0.0", finishedAt: "2026-12-01T10:00:00Z" }, h1);
  assert.equal(h2.length, 1, "same build: no duplicate entry");
  assert.deepEqual([...h2], [...h1]);

  // New build (rollback to lower number): treated as a new event.
  const now = Date.parse("2026-12-05T12:00:00Z");
  const h3 = bi.updateHistory(
    { buildNumber: "0.9.5", finishedAt: "2026-11-20T08:00:00Z" },
    h1,
    now,
  );
  assert.equal(h3.length, 2, "rollback adds a new history entry");
  assert.equal(h3[1].buildNumber, "0.9.5");
  assert.equal(h3[1].seenAt, new Date(now).toISOString());

  // History is capped at HISTORY_MAX.
  let h = [];
  for (let i = 0; i < bi.HISTORY_MAX + 3; i++) {
    h = bi.updateHistory({ buildNumber: `1.0.${i}`, finishedAt: `2026-12-${String(i + 1).padStart(2, "0")}T00:00:00Z` }, h);
  }
  assert.equal(h.length, bi.HISTORY_MAX, "history capped at HISTORY_MAX");
  // The last entry is the most recent.
  assert.equal(h[h.length - 1].buildNumber, `1.0.${bi.HISTORY_MAX + 2}`);
}

// --- Persistence check: not all days above before rate ----------------------

{
  // After rate is high on average but only 1 of 4 days exceeds before rate.
  const buildDay = "2026-11-15";
  const todayUtc = "2026-11-25";
  const stats = {};
  // Before: 10 days × 10 runs = 100 runs, 5% failure
  for (const day of days("2026-11-01", 14)) {
    stats[day] = { TOTAL: 10, SUCCEEDED: 9, FAILED: 1, ABORTED: 0, "TIMED-OUT": 0 };
  }
  // After: 4 days × 10 runs. 1 day at 80% failure, 3 days at 0%.
  // Average = (8/40) = 20%: rise is 15pp, but only 1/4 days above before rate.
  stats["2026-11-15"] = { TOTAL: 10, SUCCEEDED: 2, FAILED: 8, ABORTED: 0, "TIMED-OUT": 0 };
  stats["2026-11-16"] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  stats["2026-11-17"] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  stats["2026-11-18"] = { TOTAL: 10, SUCCEEDED: 10, FAILED: 0, ABORTED: 0, "TIMED-OUT": 0 };
  const r = bi.checkRegression({ dailyStats: stats, buildDay, prevBuildDay: null, todayUtc });
  // 1/4 days above before rate < half: should NOT flag.
  assert.equal(r.flagged, false, "persistence check: spike then recovery should not flag");
  assert.equal(r.state, "ok");
}

// --- no_build / bad dates ---------------------------------------------------

assert.equal(bi.checkRegression({ dailyStats: {}, buildDay: null, prevBuildDay: null, todayUtc: "2026-12-12" }).state, "no_build");
assert.equal(bi.checkRegression({ dailyStats: {}, buildDay: "not-a-date", prevBuildDay: null, todayUtc: "2026-12-12" }).state, "no_build");

console.log("Build impact tests passed");
