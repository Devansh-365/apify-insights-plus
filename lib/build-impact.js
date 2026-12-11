/*
 * Build regression check: did the last build break runs? Pure logic, no DOM.
 * Used by content/portfolio.js to flag actors whose failure rate rose after
 * their most recent build, based on daily run statistics from runStatistics.
 *
 * Failure rate = (FAILED + TIMED-OUT) / TOTAL — the same formula as
 * row.failureRate in lib/portfolio.js:331-332 (failures / runs where runs
 * includes aborted). Zero-run days are skipped so weekly-cadence actors are
 * judged on their run days, not penalized for idle ones.
 */
(function () {
  // Days with runs required in the after window before a flag is considered.
  const MIN_AFTER_DAYS = 2;
  // Total runs required in the after window (not just days with runs).
  const MIN_RUNS = 20;
  // Failed + timed-out runs required in the after window (also used in
  // lib/portfolio.js for the "Fix reliability" rule; defined independently).
  const MIN_FAILURES = 3;
  // A rise of this many percentage points alone triggers the flag.
  const RISE_POINTS = 5;
  // A rise of this many pp + at least RISE_RATIO_ALT also triggers the flag.
  const RISE_POINTS_ALT = 3;
  const RISE_RATIO_ALT = 2;
  // Before window: up to this many days before the build day. Capped at the
  // previous observed build if one is known.
  const BEFORE_WINDOW_DAYS = 14;
  // Per-actor build history depth (last N observed builds).
  const HISTORY_MAX = 5;
  const DAY_MS = 24 * 60 * 60 * 1000;

  function number(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  // Failure rate for a single daily-stats row: (FAILED + TIMED-OUT) / TOTAL.
  // Returns null for zero-run days (TOTAL zero or missing).
  function dayFailureRate(dayRow) {
    const total =
      number(dayRow?.TOTAL) ||
      number(dayRow?.SUCCEEDED) +
        number(dayRow?.FAILED) +
        number(dayRow?.ABORTED) +
        number(dayRow?.["TIMED-OUT"]) +
        number(dayRow?.TIMED_OUT);
    if (!total) return null;
    const failed =
      number(dayRow?.FAILED) +
      number(dayRow?.["TIMED-OUT"]) +
      number(dayRow?.TIMED_OUT);
    return failed / total;
  }

  // Merge multiple dailyStats objects (YYYY-MM-DD keyed). Later entries in the
  // array win on duplicate keys, matching the API cache's "later fetch wins"
  // behaviour when a month is re-fetched.
  function mergeDailyStats(statsList) {
    const merged = {};
    for (const stats of statsList) {
      if (stats && typeof stats === "object") {
        for (const [day, row] of Object.entries(stats)) {
          if (row && typeof row === "object") merged[day] = row;
        }
      }
    }
    return merged;
  }

  // All day entries in [startDay, endDay) (startDay inclusive, endDay
  // exclusive). Both bounds are YYYY-MM-DD strings. Returns an array sorted
  // by day, each entry with { day, total, failed, rate }.
  function windowEntries(merged, startDay, endDay) {
    const entries = [];
    for (const [day, row] of Object.entries(merged)) {
      if (day < startDay || day >= endDay) continue;
      const total =
        number(row.TOTAL) ||
        number(row.SUCCEEDED) +
          number(row.FAILED) +
          number(row.ABORTED) +
          number(row["TIMED-OUT"]) +
          number(row.TIMED_OUT);
      const failed =
        number(row.FAILED) + number(row["TIMED-OUT"]) + number(row.TIMED_OUT);
      entries.push({ day, total, failed, rate: total > 0 ? failed / total : null });
    }
    return entries.sort((a, b) => (a.day < b.day ? -1 : 1));
  }

  // Failure rate across a set of entries: (sum failed) / (sum total). Days
  // with zero runs contribute nothing, so the weekly-cadence case is correct.
  function windowRate(entries) {
    let totalRuns = 0;
    let totalFailed = 0;
    for (const e of entries) {
      if (e.total > 0) {
        totalRuns += e.total;
        totalFailed += e.failed;
      }
    }
    return totalRuns > 0 ? totalFailed / totalRuns : 0;
  }

  // Entries where the actor ran at least one run on that day.
  function daysWithRuns(entries) {
    return entries.filter((e) => e.total > 0);
  }

  /**
   * Check whether the failure rate rose materially after the given build.
   *
   * @param {object}      opts
   * @param {object}      opts.dailyStats    Merged YYYY-MM-DD keyed daily stats
   *   (from mergeDailyStats). Today (UTC) must already be excluded from the
   *   source data or handled via todayUtc.
   * @param {string}      opts.buildDay      YYYY-MM-DD (UTC) of the build.
   * @param {string|null} opts.prevBuildDay  YYYY-MM-DD (UTC) of the previous
   *   observed build, or null. Caps the before window (otherwise 14 days).
   * @param {string}      opts.todayUtc      YYYY-MM-DD (UTC) — excluded as
   *   partial (after window runs up to, not including, today).
   * @param {string|null} [opts.buildNumber] Build number for display text.
   *
   * @returns {{ state: string, flagged: boolean,
   *             beforeRate: number|null, afterRate: number|null,
   *             buildNumber: string|null, beforeWindowNote: string|null }}
   *
   * state values:
   *   'no_build'        — no buildDay or bad dates
   *   'too_soon'        — build < 2 days old, or < MIN_AFTER_DAYS run-days
   *   'too_few_runs'    — < MIN_RUNS runs in the after window
   *   'builds_too_close'— < 2 days with runs in the before window
   *   'ok'              — enough data, no regression detected
   *   'flagged'         — regression detected
   */
  function checkRegression({ dailyStats, buildDay, prevBuildDay, todayUtc, buildNumber = null }) {
    const result = {
      state: "no_build",
      flagged: false,
      beforeRate: null,
      afterRate: null,
      buildNumber: buildNumber || null,
      beforeWindowNote: null,
    };

    if (!buildDay || !todayUtc) return result;

    const buildMs = Date.parse(buildDay + "T00:00:00Z");
    const todayMs = Date.parse(todayUtc + "T00:00:00Z");
    if (!Number.isFinite(buildMs) || !Number.isFinite(todayMs)) return result;

    // Less than 2 full UTC days since the build: too soon to judge.
    if ((todayMs - buildMs) / DAY_MS < 2) {
      result.state = "too_soon";
      return result;
    }

    // After window: [buildDay, todayUtc). Today excluded as partial.
    const afterEntries = windowEntries(dailyStats, buildDay, todayUtc);
    const afterWithRuns = daysWithRuns(afterEntries);

    if (afterWithRuns.length < MIN_AFTER_DAYS) {
      result.state = "too_soon";
      return result;
    }

    const totalAfterRuns = afterEntries.reduce((s, e) => s + e.total, 0);
    if (totalAfterRuns < MIN_RUNS) {
      result.state = "too_few_runs";
      return result;
    }

    const totalAfterFailed = afterEntries.reduce((s, e) => s + e.failed, 0);
    if (totalAfterFailed < MIN_FAILURES) {
      result.state = "ok";
      return result;
    }

    // Before window: [max(prevBuildDay, buildDay − 14d), buildDay).
    const days14Before = new Date(buildMs - BEFORE_WINDOW_DAYS * DAY_MS)
      .toISOString()
      .slice(0, 10);
    const prevValid = prevBuildDay && prevBuildDay < buildDay ? prevBuildDay : null;
    const beforeStart = prevValid && prevValid > days14Before ? prevValid : days14Before;

    if (!prevValid) {
      result.beforeWindowNote = `Compared with the ${BEFORE_WINDOW_DAYS} days before build${buildNumber ? ` ${buildNumber}` : ""}; an earlier build in that window may be included.`;
    }

    const beforeEntries = windowEntries(dailyStats, beforeStart, buildDay);
    const beforeWithRuns = daysWithRuns(beforeEntries);

    if (beforeWithRuns.length < 2) {
      result.state = "builds_too_close";
      return result;
    }

    const beforeRate = windowRate(beforeWithRuns);
    const afterRate = windowRate(afterWithRuns);

    result.beforeRate = beforeRate;
    result.afterRate = afterRate;

    // Rise check (percentage points).
    const risePoints = (afterRate - beforeRate) * 100;
    const ratio =
      beforeRate > 0
        ? afterRate / beforeRate
        : afterRate > 0
          ? Infinity
          : 1;
    const realRise =
      risePoints >= RISE_POINTS ||
      (risePoints >= RISE_POINTS_ALT && ratio >= RISE_RATIO_ALT);

    if (!realRise) {
      result.state = "ok";
      return result;
    }

    // Persistence: at least half of after-days-with-runs show rate > beforeRate.
    const aboveCount = afterWithRuns.filter(
      (e) => e.rate != null && e.rate > beforeRate,
    ).length;
    if (aboveCount * 2 < afterWithRuns.length) {
      result.state = "ok";
      return result;
    }

    result.flagged = true;
    result.state = "flagged";
    return result;
  }

  /**
   * Update a per-actor build history list (the last HISTORY_MAX observed
   * builds). Returns a new array; the input is not mutated.
   *
   * A rollback (the new build's finishedAt is earlier than the last seen, or
   * its buildNumber is lower) is treated as a new event dated now — the same
   * as any other previously-unseen build.
   *
   * @param {{ buildNumber: string|null, finishedAt: string|null }} current
   * @param {Array} stored  Previously stored history array.
   * @param {Date|number} [now]
   */
  function updateHistory(current, stored, now = Date.now()) {
    const history = Array.isArray(stored) ? [...stored] : [];
    const last = history[history.length - 1];
    if (last) {
      const sameBuild =
        last.finishedAt === current.finishedAt &&
        last.buildNumber === current.buildNumber;
      if (sameBuild) return history;
    }
    const seenAt = new Date(
      typeof now === "number" ? now : Number(now),
    ).toISOString();
    history.push({
      buildNumber: current.buildNumber || null,
      finishedAt: current.finishedAt || null,
      seenAt,
    });
    return history.slice(-HISTORY_MAX);
  }

  self.AAP_BUILD_IMPACT = {
    MIN_AFTER_DAYS,
    MIN_RUNS,
    MIN_FAILURES,
    RISE_POINTS,
    RISE_POINTS_ALT,
    RISE_RATIO_ALT,
    BEFORE_WINDOW_DAYS,
    HISTORY_MAX,
    DAY_MS,
    dayFailureRate,
    mergeDailyStats,
    windowEntries,
    windowRate,
    daysWithRuns,
    checkRegression,
    updateHistory,
  };
})();
