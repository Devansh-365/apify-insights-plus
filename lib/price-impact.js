/*
 * Price-change readout: classify pricingInfos entries and compute before/after
 * metrics around each change (pure, no DOM).
 *
 * Data shapes assumed (from public GET /v2/acts/{id}):
 *   pricingInfos[].startedAt        ISO string
 *   pricingInfos[].pricingModel     "PRICE_PER_DATASET_ITEM" | "PAY_PER_EVENT" | "FREE"
 *   pricingInfos[].pricePerUnitUsd  number (PRICE_PER_DATASET_ITEM)
 *   pricingInfos[].pricingPerEvent.actorChargeEvents[key].{
 *     eventTitle, eventPriceUsd, isPrimaryEvent, isOneTimeEvent,
 *     eventTieredPricingUsd.{FREE,BRONZE,...}.tieredEventPriceUsd
 *   }
 *   pricingInfos[].apifyMarginPercentage  number (invisible to users)
 *
 * Loaded after lib/portfolio.js so self.AAP_PORTFOLIO_MODEL.primaryPrice is
 * available. The primaryPrice normaliser must not be duplicated here.
 */
(function () {
  // Named thresholds — provisional, to be tuned from real data in step 0.
  const MIN_PRICE_CHANGE_PCT = 0.05;   // ≥5% primary free-tier change → price-up/down
  const MIN_WINDOW_DAYS = 7;           // minimum days on each side to show a readout
  const MAX_WINDOW_DAYS = 28;          // upper cap on window size
  const MIN_RUNS_PER_DAY = 20;         // volume guard: avg runs/day before the change
  const MIN_REVENUE_PER_DAY = 1;       // volume guard: avg revenue/day before the change
  const DAY_MS = 24 * 60 * 60 * 1000;

  function todayUtc() {
    return new Date().toISOString().slice(0, 10);
  }

  function number(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function pct(ratio) {
    return `${Math.round(Math.abs(ratio) * 100)}%`;
  }

  // Reuse lib/portfolio.js's normaliser — no duplication.
  // This module is loaded after lib/portfolio.js, so the model is always ready.
  function primaryPrice(pricing) {
    return self.AAP_PORTFOLIO_MODEL.primaryPrice(pricing);
  }

  // Sorted comma-joined event keys for two PAY_PER_EVENT entries to compare.
  function eventKeys(pricing) {
    return Object.keys(pricing?.pricingPerEvent?.actorChargeEvents || {}).sort().join(",");
  }

  // A string that captures only the user-visible pricing fields.
  // Excludes apifyMarginPercentage and startedAt so margin-only changes
  // compare as equal; any visible change makes them different.
  function visibleKey(entry) {
    if (!entry) return "null";
    const model = entry.pricingModel || "FREE";
    if (model === "FREE") return "FREE";
    if (model === "PRICE_PER_DATASET_ITEM") {
      return JSON.stringify([model, entry.pricePerUnitUsd ?? null, entry.unitName || "result"]);
    }
    if (model === "PAY_PER_EVENT") {
      const events = entry.pricingPerEvent?.actorChargeEvents || {};
      const sorted = Object.entries(events)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => [
          k,
          v?.eventTitle || null,
          v?.eventPriceUsd ?? null,
          !!v?.isPrimaryEvent,
          !!v?.isOneTimeEvent,
          v?.eventTieredPricingUsd || null,
        ]);
      return JSON.stringify([model, sorted]);
    }
    return JSON.stringify([model]);
  }

  function formatShortDate(isoString) {
    if (!isoString) return "";
    const date = new Date(isoString.slice(0, 10) + "T00:00:00Z");
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  }

  /**
   * Classify the transition from `before` (previous pricingInfos entry, or
   * null for the first entry) to `after` (the later entry).
   *
   * Returns { kind, label, [priceBefore], [priceAfter], [ratio], [beforeModel],
   *           [afterModel] }.
   *
   * kind values:
   *   "scheduled"       startedAt is in the future
   *   "free"            current pricing is free
   *   "model-change"    pricingModel changed (or first paid entry)
   *   "margin-only"     only apifyMarginPercentage (or other invisible fields) differ
   *   "price-up"        primary free-tier price ≥5% higher
   *   "price-down"      primary free-tier price ≥5% lower
   *   "paid-tiers-only" free-tier price same, paid tier prices changed
   *   "events-edited"   PAY_PER_EVENT: event keys added/removed, primary price unchanged
   *   "primary-renamed" PAY_PER_EVENT: primary event title changed, price unchanged
   */
  function classifyChange(before, after, today) {
    today = today || todayUtc();
    const afterModel = after?.pricingModel || "FREE";
    const beforeModel = before?.pricingModel || "FREE";
    const startedAt = after?.startedAt?.slice(0, 10) || null;

    // Scheduled: startedAt is in the future.
    if (startedAt && startedAt > today) {
      return { kind: "scheduled", label: "Takes effect " + formatShortDate(startedAt) };
    }

    // Free: current pricing is free.
    if (afterModel === "FREE") return { kind: "free", label: "Free" };

    // No before: initial entry — treat as a model-change from nothing.
    if (!before) {
      return { kind: "model-change", label: "Initial pricing", beforeModel: null, afterModel };
    }

    // Model changed.
    if (beforeModel !== afterModel) {
      return { kind: "model-change", label: "Model change", beforeModel, afterModel };
    }

    // Margin-only: same visible structure, only apifyMarginPercentage (or other
    // invisible fields) differ.
    if (visibleKey(before) === visibleKey(after)) {
      return { kind: "margin-only", label: "Pricing settings edited" };
    }

    // Primary (free-tier) price changed ≥5%.
    const pBefore = primaryPrice(before);
    const pAfter = primaryPrice(after);
    if (pBefore?.priceUsd != null && pAfter?.priceUsd != null && pBefore.priceUsd > 0) {
      const ratio = (pAfter.priceUsd - pBefore.priceUsd) / pBefore.priceUsd;
      if (Math.abs(ratio) >= MIN_PRICE_CHANGE_PCT) {
        return {
          kind: ratio > 0 ? "price-up" : "price-down",
          label: (ratio > 0 ? "Price ↑" : "Price ↓") + pct(ratio),
          priceBefore: pBefore,
          priceAfter: pAfter,
          ratio,
        };
      }
    }

    // PAY_PER_EVENT: check event-level changes.
    if (afterModel === "PAY_PER_EVENT") {
      // Events added or removed (primary price already compared above and was
      // either < 5% or the event still exists).
      if (eventKeys(before) !== eventKeys(after)) {
        return { kind: "events-edited", label: "Events edited" };
      }
      // Primary event renamed: same key, title changed, price unchanged.
      const evtsBefore = before.pricingPerEvent?.actorChargeEvents || {};
      const evtsAfter = after.pricingPerEvent?.actorChargeEvents || {};
      for (const key of Object.keys(evtsAfter)) {
        const eb = evtsBefore[key];
        const ea = evtsAfter[key];
        const wasPrimary = eb?.isPrimaryEvent;
        const isPrimary = ea?.isPrimaryEvent;
        if (
          (wasPrimary || isPrimary) &&
          (eb?.eventTitle || key) !== (ea?.eventTitle || key)
        ) {
          return { kind: "primary-renamed", label: "Primary event renamed" };
        }
      }
      // Paid tiers changed: free-tier price was the same (fell through) but the
      // visible key differed — something else in the event structure changed.
      return { kind: "paid-tiers-only", label: "Paid-plan prices changed" };
    }

    // PRICE_PER_DATASET_ITEM with a small (<5%) price movement.
    return { kind: "paid-tiers-only", label: "Paid-plan prices changed" };
  }

  /**
   * Classify every entry in a pricingInfos array, sorted by startedAt.
   * Returns an array of { kind, label, startedAt, ... } in ascending date order.
   */
  function classifyAll(pricingInfos, today) {
    today = today || todayUtc();
    if (!Array.isArray(pricingInfos) || !pricingInfos.length) return [];
    const sorted = [...pricingInfos].sort((a, b) => {
      const ta = a?.startedAt || "";
      const tb = b?.startedAt || "";
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });
    return sorted
      .map((entry, i) => ({
        ...classifyChange(i > 0 ? sorted[i - 1] : null, entry, today),
        startedAt: entry.startedAt || null,
        price: primaryPrice(entry),
        baselineOnly: Boolean(entry.baselineOnly),
      }))
      .filter((change) => !change.baselineOnly)
      .map(({ baselineOnly, ...change }) => change);
  }

  // Keep only the fields classifyChange reads, and the most recent entries, so
  // the per-Actor copy stored in the portfolio-builds view stays small.
  const MAX_STORED_PRICING_ENTRIES = 13; // 12 listed changes plus their baseline
  function compactPricingInfos(pricingInfos) {
    if (!Array.isArray(pricingInfos) || !pricingInfos.length) return null;
    const sorted = [...pricingInfos]
      .filter((entry) => entry && typeof entry === "object")
      .sort((a, b) => String(a.startedAt || "").localeCompare(String(b.startedAt || "")))
      .slice(-MAX_STORED_PRICING_ENTRIES);
    const truncated = pricingInfos.length > sorted.length;
    return sorted.map((entry, index) => {
      const out = { pricingModel: entry.pricingModel || "FREE", startedAt: entry.startedAt || null };
      // The oldest kept entry only serves as the baseline for the next one.
      if (truncated && index === 0) out.baselineOnly = true;
      if (entry.pricePerUnitUsd != null) out.pricePerUnitUsd = entry.pricePerUnitUsd;
      if (entry.unitName) out.unitName = entry.unitName;
      const events = entry.pricingPerEvent?.actorChargeEvents;
      if (events && typeof events === "object") {
        const kept = {};
        for (const [key, event] of Object.entries(events)) {
          if (!event) continue;
          kept[key] = {
            eventTitle: event.eventTitle,
            eventPriceUsd: event.eventPriceUsd,
            isPrimaryEvent: event.isPrimaryEvent,
            isOneTimeEvent: event.isOneTimeEvent,
            eventTieredPricingUsd: event.eventTieredPricingUsd,
          };
        }
        out.pricingPerEvent = { actorChargeEvents: kept };
      }
      return out;
    });
  }

  // ---- Daily data helpers ---------------------------------------------------

  /**
   * Flatten one or more monthly profitMargin responses into a day → revenue map.
   * Shape: { dailyProfitMarginStats: { "YYYY-MM-DD": { payingUsersUsd: { revenueUsd } } } }
   */
  function flatRevenue(marginResponses) {
    const result = {};
    for (const response of [].concat(marginResponses || [])) {
      const stats = response?.dailyProfitMarginStats || {};
      for (const [day, stat] of Object.entries(stats)) {
        result[day] = number(stat?.payingUsersUsd?.revenueUsd);
      }
    }
    return result;
  }

  /**
   * Flatten one or more monthly userCountStatistics responses into a
   * day → { paying, free } map.
   * Shape: { "YYYY-MM-DD": { payingUsers, freeUsers } }
   */
  function flatUsers(usersResponses) {
    const result = {};
    for (const response of [].concat(usersResponses || [])) {
      if (!response) continue;
      for (const [day, stat] of Object.entries(response)) {
        if (stat && typeof stat === "object" && ("payingUsers" in stat || "freeUsers" in stat)) {
          result[day] = { paying: number(stat.payingUsers), free: number(stat.freeUsers) };
        }
      }
    }
    return result;
  }

  /**
   * Flatten one or more monthly runStatistics responses into a day → total runs map.
   * Shape: { dailyStats: { "YYYY-MM-DD": { TOTAL } } }
   */
  function flatRuns(runsResponses) {
    const result = {};
    for (const response of [].concat(runsResponses || [])) {
      const stats = response?.dailyStats || {};
      for (const [day, stat] of Object.entries(stats)) {
        result[day] = number(stat?.TOTAL);
      }
    }
    return result;
  }

  // ---- Readout computation --------------------------------------------------

  function mean(values) {
    return values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0;
  }

  function stdDev(values) {
    if (values.length < 2) return 0;
    const avg = mean(values);
    const variance = values.reduce((s, v) => s + (v - avg) ** 2, 0) / (values.length - 1);
    return Math.sqrt(variance);
  }

  /**
   * Compute N = min(MAX_WINDOW_DAYS, days since change, days of data before change).
   * Returns null if N < MIN_WINDOW_DAYS.
   *
   * @param {string} changeDate "YYYY-MM-DD"
   * @param {string} today      "YYYY-MM-DD"
   * @param {object} revenueByDay  flat day → number map (determines days-of-data-before)
   */
  function windowSize(changeDate, today, revenueByDay) {
    if (!changeDate || !today || changeDate >= today) return null;
    const changeMs = Date.parse(changeDate + "T00:00:00Z");
    const todayMs = Date.parse(today + "T00:00:00Z");
    if (!Number.isFinite(changeMs) || !Number.isFinite(todayMs)) return null;
    const daysSinceChange = Math.floor((todayMs - changeMs) / DAY_MS);
    const daysBeforeData = Object.keys(revenueByDay || {}).filter((d) => d < changeDate).length;
    const N = Math.min(MAX_WINDOW_DAYS, daysSinceChange, daysBeforeData);
    return N >= MIN_WINDOW_DAYS ? N : null;
  }

  /**
   * Compute the before/after readout for a price change, applying the volume
   * and spread guard.
   *
   * @param {{ startedAt: string }} change
   * @param {{ revenueByDay, usersByDay, runsByDay }} data
   *   Pre-flattened daily maps for this Actor. Use flatRevenue/flatUsers/flatRuns.
   * @param {{ revenueByDay }} [controlData]
   *   Same shape but for the user's OTHER earning Actors combined.
   *   Omit or pass null to skip the control comparison.
   * @param {string} [today]  override for today's UTC date (useful in tests)
   *
   * @returns {{ status: "ok"|"too-soon"|"below-guard"|"no-data", ... }}
   */
  function computeReadout(change, data, controlData, today) {
    today = today || todayUtc();
    const changeDate = (change?.startedAt || "").slice(0, 10);
    if (!changeDate) return { status: "no-data" };

    const { revenueByDay = {}, usersByDay = {}, runsByDay = {} } = data || {};

    const N = windowSize(changeDate, today, revenueByDay);
    if (N === null) return { status: "too-soon", minDays: MIN_WINDOW_DAYS };

    // Calendar days available on each side, excluding today.
    const allDays = Object.keys(revenueByDay).filter((d) => d < today).sort();
    const beforeDays = allDays.filter((d) => d < changeDate).slice(-N);
    const afterDays = allDays.filter((d) => d >= changeDate).slice(0, N);

    if (beforeDays.length < MIN_WINDOW_DAYS || afterDays.length < MIN_WINDOW_DAYS) {
      return { status: "too-soon", minDays: MIN_WINDOW_DAYS };
    }

    const beforeRev = beforeDays.map((d) => revenueByDay[d] ?? 0);
    const afterRev = afterDays.map((d) => revenueByDay[d] ?? 0);
    const beforeRunsArr = beforeDays.map((d) => runsByDay[d] ?? 0);

    const beforeRevPerDay = mean(beforeRev);
    const afterRevPerDay = mean(afterRev);
    const beforeRunsPerDay = mean(beforeRunsArr);
    const revSpread = stdDev(beforeRev);

    // Volume + spread guard: enough activity and the change exceeds noise.
    if (
      beforeRunsPerDay < MIN_RUNS_PER_DAY ||
      beforeRevPerDay < MIN_REVENUE_PER_DAY ||
      Math.abs(afterRevPerDay - beforeRevPerDay) <= revSpread
    ) {
      return { status: "below-guard", n: N, beforeRevPerDay, afterRevPerDay, beforeRunsPerDay };
    }

    const afterRunsPerDay = mean(afterDays.map((d) => runsByDay[d] ?? 0));
    const beforePayingUsers = mean(beforeDays.map((d) => usersByDay[d]?.paying ?? 0));
    const afterPayingUsers = mean(afterDays.map((d) => usersByDay[d]?.paying ?? 0));
    const beforeFreeUsers = mean(beforeDays.map((d) => usersByDay[d]?.free ?? 0));
    const afterFreeUsers = mean(afterDays.map((d) => usersByDay[d]?.free ?? 0));

    // Prefer paying-users metrics; fall back to all-users when no paid split.
    const payingKnown = beforePayingUsers > 0 || afterPayingUsers > 0;
    const revPerPayingBefore =
      payingKnown && beforePayingUsers > 0 ? beforeRevPerDay / beforePayingUsers : null;
    const revPerPayingAfter =
      payingKnown && afterPayingUsers > 0 ? afterRevPerDay / afterPayingUsers : null;

    // Control: same windows applied to other Actors' combined data.
    let control = null;
    if (controlData?.revenueByDay) {
      const cBefore = beforeDays.map((d) => controlData.revenueByDay[d] ?? 0);
      const cAfter = afterDays.map((d) => controlData.revenueByDay[d] ?? 0);
      const cBeforePerDay = mean(cBefore);
      const cAfterPerDay = mean(cAfter);
      if (cBeforePerDay > 0) {
        control = {
          beforeRevPerDay: cBeforePerDay,
          afterRevPerDay: cAfterPerDay,
          change: (cAfterPerDay - cBeforePerDay) / cBeforePerDay,
        };
      }
    }

    return {
      status: "ok",
      n: N,
      beforeRevPerDay,
      afterRevPerDay,
      revChange: (afterRevPerDay - beforeRevPerDay) / beforeRevPerDay,
      beforeRunsPerDay,
      afterRunsPerDay,
      beforePayingUsers: payingKnown ? beforePayingUsers : null,
      afterPayingUsers: payingKnown ? afterPayingUsers : null,
      beforeFreeUsers: payingKnown ? null : beforeFreeUsers,
      afterFreeUsers: payingKnown ? null : afterFreeUsers,
      revPerPayingBefore,
      revPerPayingAfter,
      control,
    };
  }

  self.AAP_PRICE_IMPACT = {
    // Thresholds (exported so callers can display them).
    MIN_PRICE_CHANGE_PCT,
    MIN_WINDOW_DAYS,
    MAX_WINDOW_DAYS,
    MIN_RUNS_PER_DAY,
    MIN_REVENUE_PER_DAY,
    // Classification.
    classifyChange,
    classifyAll,
    compactPricingInfos,
    // Readout.
    computeReadout,
    windowSize,
    // Data helpers.
    flatRevenue,
    flatUsers,
    flatRuns,
  };
})();
