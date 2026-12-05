/*
 * Actor freshness: how long ago the version users run was built (pure, no
 * DOM). Used by the portfolio (your own Actors) and the public profile panel
 * (anyone's Actors).
 *
 * The date is the build the "latest" tag points at, from each Actor's public
 * record (/v2/acts/user~name: taggedBuilds.latest.finishedAt). The Store's
 * "Last modified" (modifiedAt) is not used for this: it also moves on
 * settings edits and on test builds that never went live.
 */
(function () {
  const DAY_MS = 24 * 60 * 60 * 1000;
  // Whole days since the build, inclusive upper bounds. Leading builders
  // rebuild about weekly; a month without a build is the floor.
  const BUCKETS = [
    { key: "week", label: "This week", maxDays: 7 },
    { key: "month", label: "8 to 30 days", maxDays: 30 },
    { key: "late", label: "1 to 2 months", maxDays: 60 },
    { key: "old", label: "2+ months", maxDays: Infinity },
  ];
  const WEEK_DAYS = 7;
  const OVERDUE_DAYS = 30;

  function timestamp(value) {
    if (value == null || value === "") return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // The live version's build time (ISO string), or null.
  function builtAtOf(detail) {
    const data = detail?.data && typeof detail.data === "object" ? detail.data : detail;
    const finishedAt = data?.taggedBuilds?.latest?.finishedAt;
    return timestamp(finishedAt) == null ? null : finishedAt;
  }

  // Whole days between `value` and `now`, or null. Whole days keep the label
  // ("7d ago") and the bucket ("This week") in agreement.
  function ageDays(value, now = Date.now()) {
    const at = timestamp(value);
    if (at == null) return null;
    const nowMs = now instanceof Date ? now.getTime() : Number(now);
    return Math.max(0, Math.floor((nowMs - at) / DAY_MS));
  }

  function bucketOf(days) {
    if (days == null || !Number.isFinite(days)) return null;
    return BUCKETS.find((bucket) => days <= bucket.maxDays).key;
  }

  function ageLabel(days) {
    if (days == null) return null;
    if (days < 1) return "today";
    if (days < 60) return `${days}d ago`;
    if (days < 365) return `${Math.floor(days / 30)}mo ago`;
    return `${Math.floor(days / 365)}y ago`;
  }

  // Counts per bucket over build dates; `known` leaves out missing dates.
  function summarize(dates, now = Date.now()) {
    const counts = Object.fromEntries(BUCKETS.map((bucket) => [bucket.key, 0]));
    let known = 0;
    for (const value of Array.isArray(dates) ? dates : []) {
      const key = bucketOf(ageDays(value, now));
      if (!key) continue;
      counts[key]++;
      known++;
    }
    return { known, counts, weekShare: known ? counts.week / known : null };
  }

  self.AAP_FRESHNESS = {
    BUCKETS,
    WEEK_DAYS,
    OVERDUE_DAYS,
    builtAtOf,
    ageDays,
    bucketOf,
    ageLabel,
    summarize,
  };
})();
