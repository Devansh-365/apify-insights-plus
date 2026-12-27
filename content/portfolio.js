/*
 * Actor portfolio: replaces Apify's alphabetical per-Actor table on the
 * Monetization page (Plus view only) with a revenue-ranked table. Each Actor
 * has a group (how much it matters) and actions (what to do), and Actors
 * whose group or actions changed since an earlier day are marked. Each
 * Actor's last build date comes from its public record, loaded in the
 * background. range.js owns the data and calls render()/remove(); the
 * analysis lives in lib/portfolio.js and lib/freshness.js.
 */
(function () {
  const HOST_CLASS = "aap-portfolio";
  const ACTIVE_CLASS = "aap-portfolio-active";
  const PAGE_SIZE = 25;
  const PREVIOUS_RETRY_MS = 60 * 1000;
  // Each range's classification is remembered per day so the table can say
  // what changed since an earlier day. Only the most recently used ranges
  // are kept.
  const SNAPSHOT_KEY = "aap.portfolio.snapshots";
  const SNAPSHOT_SCOPES = 12;
  const PACE_ACTIONS = ["declining", "growing"];
  const MODEL = self.AAP_PORTFOLIO_MODEL;
  const FRESHNESS = self.AAP_FRESHNESS;
  const BUILD_IMPACT = self.AAP_BUILD_IMPACT || null;
  // Build dates: one public request per Actor, kept for hours (an Actor
  // gets a new build a few times a day at most).
  const BUILDS_CACHE_NAME = "portfolio-builds";
  const BUILDS_TTL_MS = 6 * 60 * 60 * 1000;
  const BUILDS_RETRY_MS = 60 * 1000;
  const BUILDS_RENDER_EVERY = 25;
  // Pricing-history disclosure: lazy-loaded daily data + computed readouts.
  const PRICE_IMPACT_MODEL = self.AAP_PRICE_IMPACT;
  // Bump the suffix when the stored readout shape changes, so old entries are ignored.
  const PRICE_IMPACT_VIEW = "price-impact-v2";
  const PRICE_IMPACT_TTL_MS = 6 * 60 * 60 * 1000;
  // Build regression: run-statistics per Actor, re-fetched alongside builds.
  const BUILD_IMPACT_TTL_MS = 6 * 60 * 60 * 1000;
  const BUILD_IMPACT_RETRY_MS = 60 * 1000;

  const ui = {
    group: "all",
    // An action key, "changed", or null for any.
    action: null,
    // A freshness bucket key (lib/freshness.js), or null for any.
    freshness: null,
    // "auto" sorts by what the filter is about: an action by its dollar
    // impact, core earners by profit, everything else by revenue.
    sort: "auto",
    direction: "desc",
    query: "",
    page: 0,
  };
  let host = null;
  let lastInput = null;
  let lastAnalysis = null;
  // { [scope]: { latest, baseline, usedAt } } once read from storage.
  let snapshots = null;
  let snapshotsRead = false;
  const previousRowsCache = new Map();
  const previousRowsLoading = new Set();
  // Build dates for the signed-in account: { [actorId]: { builtAt,
  // modifiedAt, buildNumber, buildHistory } | null }, null meaning the Actor
  // has no public record. buildHistory is an array of the last HISTORY_MAX
  // observed builds ({ buildNumber, finishedAt, seenAt }).
  const builds = {
    scope: null,
    byId: null,
    loadedAt: 0,
    status: "idle",
    done: 0,
    total: 0,
    promise: null,
    failedAt: 0,
    // Actors whose last request failed (not 404): fetched again on retry.
    failedIds: new Set(),
    retryTimer: null,
    tag: null,
  };

  // Per-Actor pricing history state: { [actorId]: { status, changes, readout } }.
  // Populated lazily when the user opens the "Pricing history" disclosure.
  const priceImpactData = new Map();
  const priceImpactLoading = new Set();
  // Actors whose pricing disclosure is currently open.
  const openPricingDisclosures = new Set();
  // Run-statistics regression results: Map<actorId, regressionResult>.
  // Loaded after builds so each result has the build date and history.
  const buildImpact = {
    scope: null,
    byId: null,
    loadedAt: 0,
    status: "idle",
    done: 0,
    total: 0,
    promise: null,
    failedAt: 0,
    failedIds: new Set(),
    retryTimer: null,
    tag: null,
  };

  function createElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function money(value) {
    const amount = Number(value) || 0;
    if (Math.abs(amount) < 0.005) return "$0.00";
    return AAPF.money(amount);
  }

  function count(value) {
    return Math.round(Number(value) || 0).toLocaleString("en-US");
  }

  function percent(value, digits = 0) {
    return value == null ? "–" : `${(value * 100).toFixed(digits)}%`;
  }

  function monthLabel(month) {
    return month ? AAPR.formatDate(month, { month: "short", year: "numeric" }) : "";
  }

  function dayLabel(day) {
    // Accepts "YYYY-MM-DD" or a full ISO timestamp (pricing entries carry both).
    return day ? AAPR.formatDate(String(day).slice(0, 10), { month: "short", day: "numeric" }) : "";
  }

  const groupOf = (key) => MODEL.GROUPS.find((group) => group.key === key);
  const actionOf = (key) => MODEL.ACTIONS.find((action) => action.key === key);

  function nativeTableWrapper() {
    return document.querySelector('[class*="InsightsChartsWrapper"] [class*="simple_table_wrapper"]');
  }

  function actorHref(id) {
    const organization = location.pathname.match(/^\/organization\/[^/]+/)?.[0] || "";
    return `${organization}/actors/${encodeURIComponent(id)}`;
  }

  function accountScope() {
    const auth = self.AAP_API?.authScope?.() || "";
    const organization = self.AAP_CONTEXT?.organizationKey?.() || "personal";
    return `${auth}|${organization}`;
  }

  function scopeKey(month) {
    return `${accountScope()}|${month}`;
  }

  function rerender() {
    if (lastInput) render(lastInput.data, lastInput.context, true);
  }

  // Stops a running load; what arrived so far stays.
  function stopBuilds() {
    if (builds.tag) self.AAP_API?.cancel?.(builds.tag);
    clearTimeout(builds.retryTimer);
    Object.assign(builds, { promise: null, tag: null, retryTimer: null });
    if (builds.status !== "done") builds.status = "idle";
  }

  function resetBuilds(scope) {
    stopBuilds();
    Object.assign(builds, { scope, byId: null, loadedAt: 0, status: "idle", done: 0, total: 0, failedAt: 0, failedIds: new Set() });
  }

  // Range redraws reuse the same data and skip render(), so a failed load
  // sets its own timer for the "Retrying in a minute" it promises.
  function retryBuildsLater() {
    clearTimeout(builds.retryTimer);
    builds.retryTimer = setTimeout(() => {
      builds.retryTimer = null;
      if (host && lastAnalysis) loadBuilds(lastAnalysis.rows);
    }, BUILDS_RETRY_MS + 1000);
  }

  // --- Build regression loading (run-statistics per Actor) ----------------

  function stopBuildImpact() {
    if (buildImpact.tag) self.AAP_API?.cancel?.(buildImpact.tag);
    clearTimeout(buildImpact.retryTimer);
    Object.assign(buildImpact, { promise: null, tag: null, retryTimer: null });
    if (buildImpact.status !== "done") buildImpact.status = "idle";
  }

  function resetBuildImpact(scope) {
    stopBuildImpact();
    Object.assign(buildImpact, { scope, byId: null, loadedAt: 0, status: "idle", done: 0, total: 0, failedAt: 0, failedIds: new Set() });
  }

  function retryBuildImpactLater() {
    clearTimeout(buildImpact.retryTimer);
    buildImpact.retryTimer = setTimeout(() => {
      buildImpact.retryTimer = null;
      if (host && lastAnalysis) loadBuildImpact(lastAnalysis.rows);
    }, BUILD_IMPACT_RETRY_MS + 1000);
  }

  // Loads run-statistics for Actors that matter (core earners, paying users,
  // top quarter by users) and have a build date. Computes a regression result
  // per Actor using BUILD_IMPACT.checkRegression. Mirrors loadBuilds in
  // structure: operation token, failed-retry timer, early returns.
  function loadBuildImpact(rows) {
    if (!BUILD_IMPACT || !self.AAP_API?.runStatistics || !self.AAP_API?.pooled) return;
    const scope = accountScope();
    if (buildImpact.scope !== scope) resetBuildImpact(scope);
    if (buildImpact.promise) return;

    // Only check Actors that matter and have a build date loaded.
    const overdueUsers = lastAnalysis?.thresholds?.overdueUsers ?? 5;
    const targets = rows.filter(
      (row) =>
        (row.isCore || row.payingUsers > 0 || row.users >= overdueUsers) &&
        row.id &&
        row.builtAt &&
        builds.byId?.has(row.id),
    );
    if (!targets.length) return;

    const known = buildImpact.byId || new Map();
    const stale = !buildImpact.byId || Date.now() - buildImpact.loadedAt >= BUILD_IMPACT_TTL_MS;
    if (buildImpact.status === "failed" && Date.now() - buildImpact.failedAt < BUILD_IMPACT_RETRY_MS) return;
    const toFetch = targets.filter(
      (row) => stale || !known.has(row.id) || buildImpact.failedIds.has(row.id),
    );
    if (!toFetch.length) {
      if (!buildImpact.byId) { buildImpact.byId = known; buildImpact.status = "done"; }
      return;
    }

    const operation = Promise.resolve().then(async () => {
      const next = new Map(known);
      buildImpact.byId = next;
      buildImpact.status = "loading";
      buildImpact.done = 0;
      buildImpact.total = toFetch.length;
      const tag = `portfolio-build-impact:${Date.now()}`;
      buildImpact.tag = tag;
      const failedIds = new Set();
      const todayUtc = new Date().toISOString().slice(0, 10);

      const results = await self.AAP_API.pooled(
        toFetch,
        async (row, _index, { priority }) => {
          try {
            const buildEntry = builds.byId?.get(row.id);
            if (!buildEntry?.builtAt) return null;

            const buildDay = buildEntry.builtAt.slice(0, 10);
            const history = buildEntry.buildHistory || [];
            // Previous build: the second-to-last in history.
            const prevEntry = history.length >= 2 ? history[history.length - 2] : null;
            const prevBuildDay = prevEntry?.finishedAt ? prevEntry.finishedAt.slice(0, 10) : null;
            const buildNumber = buildEntry.buildNumber || null;

            // Determine months to fetch: month of (builtAt − 14d), build month,
            // current month. Deduped; at most 2–3 calls, past months are cached.
            const buildMs = Date.parse(buildDay + "T00:00:00Z");
            const beforeStartDay = new Date(buildMs - BUILD_IMPACT.BEFORE_WINDOW_DAYS * BUILD_IMPACT.DAY_MS)
              .toISOString()
              .slice(0, 10);
            const monthOf = (day) => day.slice(0, 7) + "-01";
            const monthsNeeded = [...new Set([monthOf(beforeStartDay), monthOf(buildDay), monthOf(todayUtc)])].sort();

            const statsList = await Promise.all(
              monthsNeeded.map((month) =>
                self.AAP_API.runStatistics(month, [row.id], { priority, tag })
                  .then((raw) => raw?.dailyStats || {})
                  .catch(() => ({})),
              ),
            );
            const dailyStats = BUILD_IMPACT.mergeDailyStats(statsList);
            const regression = BUILD_IMPACT.checkRegression({ dailyStats, buildDay, prevBuildDay, todayUtc, buildNumber });
            next.set(row.id, regression);
          } catch {
            failedIds.add(row.id);
          }
          return true;
        },
        {
          priority: "background",
          onProgress: (done) => {
            if (buildImpact.tag !== tag) return;
            buildImpact.done = done;
          },
        },
      );

      if (buildImpact.promise !== operation || buildImpact.tag !== tag) return;
      buildImpact.tag = null;
      if (stale) buildImpact.loadedAt = Date.now();
      buildImpact.failedIds = failedIds;
      const failed = failedIds.size || results.failures?.length || 0;
      buildImpact.status = failed ? "failed" : "done";
      if (failed) {
        buildImpact.failedAt = Date.now();
        retryBuildImpactLater();
      }
    })
      .catch(() => {
        if (buildImpact.promise !== operation) return;
        buildImpact.tag = null;
        buildImpact.status = "failed";
        buildImpact.failedAt = Date.now();
        retryBuildImpactLater();
      })
      .finally(() => {
        if (buildImpact.promise !== operation) return;
        buildImpact.promise = null;
        rerender();
      });
    buildImpact.promise = operation;
  }

  // -------------------------------------------------------------------------

  // Each Actor's live build date, from its public record (the Console's
  // analytics rows carry none). Loads in the background with progress,
  // fetching only Actors missing from the saved copy until it is stale.
  // A 404 means the Actor has no public record (private or unpublished).
  function loadBuilds(rows) {
    if (!FRESHNESS || !self.AAP_API?.publicActorDetails || !self.AAP_API?.pooled) return;
    const scope = accountScope();
    if (builds.scope !== scope) resetBuilds(scope);
    if (builds.promise) return;
    const actors = rows.filter((row) => row.id && row.username && row.name);
    // Nothing to look up. (Returning here also keeps the finish re-render
    // from starting another empty load, and so on.)
    if (!actors.length) return;
    const complete = !!builds.byId && actors.every((row) => builds.byId.has(row.id) && !builds.failedIds.has(row.id));
    if (complete && Date.now() - builds.loadedAt < BUILDS_TTL_MS) return;
    if (builds.status === "failed" && Date.now() - builds.failedAt < BUILDS_RETRY_MS) return;
    // Started on a later tick, so its re-renders never run inside render().
    const operation = Promise.resolve().then(async () => {
      if (!builds.byId && self.AAP_CACHE?.getView) {
        const persisted = await self.AAP_CACHE.getView(BUILDS_CACHE_NAME, BUILDS_TTL_MS, scope).catch(() => null);
        // Stopped, or the account changed, while reading the saved copy.
        if (builds.promise !== operation) return;
        const saved = persisted?.hit && persisted.data?.builds && typeof persisted.data.builds === "object" ? persisted.data.builds : null;
        if (saved) {
          builds.byId = new Map(Object.entries(saved));
          builds.loadedAt = Number(persisted.data.loadedAt) || persisted.updatedAt || 0;
          // The picker's "Newest" picks reuse these records' creation dates.
          for (const [id, entry] of builds.byId) if (entry?.createdAt) self.AAP_ACTOR_DATES?.record(id, entry.createdAt);
        }
      }
      const known = builds.byId || new Map();
      const stale = !builds.byId || Date.now() - builds.loadedAt >= BUILDS_TTL_MS;
      const targets = actors.filter((row) => stale || !known.has(row.id) || builds.failedIds.has(row.id));
      if (!targets.length) {
        builds.status = "done";
        return;
      }
      // Arrivals show as they land; a failed refresh keeps the older date.
      const next = new Map(known);
      builds.byId = next;
      builds.status = "loading";
      builds.done = 0;
      builds.total = targets.length;
      const tag = `portfolio-builds:${Date.now()}`;
      builds.tag = tag;
      const failedIds = new Set();
      rerender();
      const results = await self.AAP_API.pooled(
        targets,
        async (row, index, { priority }) => {
          try {
            const response = await self.AAP_API.publicActorDetails(`${row.username}/${row.name}`, { priority, cacheMode: "no-store", tag });
            const data = response?.data && typeof response.data === "object" ? response.data : response;
            const builtAt = FRESHNESS.builtAtOf(response);
            const buildNumber = data?.taggedBuilds?.latest?.buildNumber || null;
            const existing = known.get(row.id);
            const prevHistory = existing?.buildHistory || [];
            const buildHistory = BUILD_IMPACT
              ? BUILD_IMPACT.updateHistory({ buildNumber, finishedAt: builtAt }, prevHistory)
              : prevHistory;
            self.AAP_ACTOR_DATES?.record(row.id, data?.createdAt);
            next.set(row.id, {
              builtAt,
              createdAt: data?.createdAt || null,
              modifiedAt: data?.modifiedAt || null,
              buildNumber,
              buildHistory,
              pricingInfos: PRICE_IMPACT_MODEL?.compactPricingInfos
                ? PRICE_IMPACT_MODEL.compactPricingInfos(data?.pricingInfos)
                : null,
            });
          } catch (error) {
            if (error?.status !== 404) {
              failedIds.add(row.id);
              throw error;
            }
            self.AAP_ACTOR_DATES?.record(row.id, null);
            next.set(row.id, null);
          }
          return true;
        },
        {
          priority: "background",
          onProgress: (done) => {
            if (builds.tag !== tag) return;
            builds.done = done;
            if (done % BUILDS_RENDER_EVERY === 0 && done < targets.length) rerender();
          },
        },
      );
      if (builds.promise !== operation || builds.tag !== tag) return;
      builds.tag = null;
      // Failed Actors keep their older date and are fetched again on retry.
      if (stale) builds.loadedAt = Date.now();
      builds.failedIds = failedIds;
      const failed = failedIds.size || results.failures?.length || 0;
      builds.status = failed ? "failed" : "done";
      if (failed) {
        builds.failedAt = Date.now();
        retryBuildsLater();
      }
      self.AAP_CACHE?.setView?.(BUILDS_CACHE_NAME, { loadedAt: builds.loadedAt, builds: Object.fromEntries(next) }, scope)?.catch?.(() => {});
    })
      .catch(() => {
        if (builds.promise !== operation) return;
        builds.tag = null;
        builds.status = "failed";
        builds.failedAt = Date.now();
        retryBuildsLater();
      })
      .finally(() => {
        if (builds.promise !== operation) return;
        builds.promise = null;
        rerender();
      });
    builds.promise = operation;
  }

  // Lazily load per-Actor daily data (profitMargin, runStatistics,
  // userCountStatistics) for the window around its latest real price change,
  // compute the readout, and cache the result. Called when the user opens the
  // "Pricing history" disclosure for a row.
  function loadPriceImpactData(actorId, pricingInfos) {
    if (!PRICE_IMPACT_MODEL || !self.AAP_API?.profitMargin || priceImpactLoading.has(actorId)) return;
    priceImpactLoading.add(actorId);
    const scope = accountScope();
    const today = new Date().toISOString().slice(0, 10);

    Promise.resolve().then(async () => {
      // Check view cache first.
      if (self.AAP_CACHE?.getView) {
        const cached = await self.AAP_CACHE.getView(PRICE_IMPACT_VIEW, PRICE_IMPACT_TTL_MS, `${scope}:${actorId}`).catch(() => null);
        if (cached?.hit && !cached.stale && cached.data) {
          priceImpactData.set(actorId, cached.data);
          return;
        }
      }
      const changes = PRICE_IMPACT_MODEL.classifyAll(pricingInfos, today);
      // Find the latest entry that has a readout (price-up/down or model-change, excluding initial).
      const readoutChange = [...changes].reverse().find((c) =>
        (c.kind === "price-up" || c.kind === "price-down" || c.kind === "model-change") &&
        c.beforeModel !== null
      );
      if (!readoutChange?.startedAt) {
        const result = { status: "no-change", changes };
        priceImpactData.set(actorId, result);
        rerender();
        return;
      }
      const changeDate = readoutChange.startedAt.slice(0, 10);
      // Months covering [changeDate − MAX_WINDOW_DAYS, today].
      const windowStart = new Date(changeDate + "T00:00:00Z");
      windowStart.setUTCDate(windowStart.getUTCDate() - PRICE_IMPACT_MODEL.MAX_WINDOW_DAYS);
      const monthStart = `${windowStart.getUTCFullYear()}-${String(windowStart.getUTCMonth() + 1).padStart(2, "0")}-01`;
      const months = AAPR.monthKeysBetween(monthStart, today);
      const opts = { priority: "background" };
      const monthData = await Promise.all(months.map(async (month) => {
        const [margin, runs, users] = await Promise.all([
          self.AAP_API.profitMargin(month, [actorId], opts).catch(() => null),
          self.AAP_API.runStatistics(month, [actorId], opts).catch(() => null),
          self.AAP_API.userCountStatistics(month, [actorId], opts).catch(() => null),
        ]);
        return { margin, runs, users };
      }));
      const revenueByDay = PRICE_IMPACT_MODEL.flatRevenue(monthData.map((m) => m.margin));
      const runsByDay = PRICE_IMPACT_MODEL.flatRuns(monthData.map((m) => m.runs));
      const usersByDay = PRICE_IMPACT_MODEL.flatUsers(monthData.map((m) => m.users));
      const readout = PRICE_IMPACT_MODEL.computeReadout(
        readoutChange,
        { revenueByDay, runsByDay, usersByDay },
        null,
        today,
      );
      const result = { status: "loaded", changes, readoutChange, readout };
      priceImpactData.set(actorId, result);
      self.AAP_CACHE?.setView?.(PRICE_IMPACT_VIEW, result, `${scope}:${actorId}`)?.catch?.(() => {});
    })
      .catch(() => {
        priceImpactData.set(actorId, { status: "failed" });
      })
      .finally(() => {
        priceImpactLoading.delete(actorId);
        rerender();
      });
  }

  // Pace needs the month before the latest month. When the range does not
  // include it, fetch that one breakdown (cached by the API layer) once.
  // `loading` says pace is still on its way, as opposed to unavailable.
  function previousRowsFor(data, rowsByMonth) {
    const none = { rows: null, loading: false };
    const months = Object.keys(rowsByMonth).sort();
    const latest = months[months.length - 1];
    if (!latest) return none;
    const previous = MODEL.previousMonthKey(latest);
    if (rowsByMonth[previous]) return none;
    // rangeData fetches the previous month in the same batch as the range.
    if (data?.previousBreakdownRows?.month === previous) return { rows: data.previousBreakdownRows.rows, loading: false };
    const key = scopeKey(previous);
    const cached = previousRowsCache.get(key);
    if (cached?.rows) return { rows: cached.rows, loading: false };
    // A failed fetch is retried after a minute instead of disabling pace.
    if (cached && Date.now() - cached.failedAt < PREVIOUS_RETRY_MS) return none;
    if (!self.AAP_API?.actorBreakdown) return none;
    if (!previousRowsLoading.has(key)) {
      previousRowsLoading.add(key);
      self.AAP_API.actorBreakdown(previous, [], { priority: "foreground" })
        .then((raw) => previousRowsCache.set(key, { rows: MODEL.normalizeRows(raw) }))
        .catch(() => previousRowsCache.set(key, { failedAt: Date.now() }))
        .finally(() => {
          previousRowsLoading.delete(key);
          if (lastInput) render(lastInput.data, lastInput.context, true);
        });
    }
    return { rows: null, loading: true };
  }

  // Snapshots are read once per page; the table waits for them so an Actor
  // is never first shown without the tags it holds and then moved.
  function readSnapshots() {
    if (snapshotsRead) return;
    snapshotsRead = true;
    Promise.resolve()
      .then(() => chrome.storage.local.get(SNAPSHOT_KEY))
      .then((result) => result?.[SNAPSHOT_KEY])
      .catch(() => null)
      .then((value) => {
        snapshots = value && typeof value === "object" ? value : {};
        if (lastInput) render(lastInput.data, lastInput.context, true);
      });
  }

  function saveSnapshot(scope, entry) {
    const next = { ...snapshots, [scope]: entry };
    snapshots = Object.fromEntries(Object.entries(next)
      .sort((left, right) => (right[1]?.usedAt || 0) - (left[1]?.usedAt || 0))
      .slice(0, SNAPSHOT_SCOPES));
    try {
      chrome.storage.local.set({ [SNAPSHOT_KEY]: snapshots })?.catch?.(() => {});
    } catch {
      // Remembering is a convenience; the table works without it.
    }
  }

  // Today's date where the user is, so "since yesterday" follows their day.
  function localDay(now = new Date()) {
    const pad = (value) => String(value).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }

  // Classify with what this range had last time (so tags hold until clearly
  // past their line), mark what changed since an earlier day, and remember
  // today's result. A classification still waiting for pace or build dates
  // is not saved.
  function classify(rowsByMonth, previous) {
    const months = Object.keys(rowsByMonth).sort();
    const scope = `${self.AAP_CONTEXT?.decisionScope?.() || "personal"}|${months[0] || ""}|${months[months.length - 1] || ""}`;
    const entry = snapshots[scope] || {};
    const today = localDay();
    const baseline = entry.latest && entry.latest.day !== today ? entry.latest : entry.baseline || null;
    const analysis = MODEL.analyze({
      rowsByMonth,
      previousRows: previous.rows,
      paceLoading: previous.loading,
      sticky: entry.latest || null,
      builds: builds.scope === accountScope() ? builds.byId : null,
      buildsLoading: builds.status === "loading" || !!builds.promise,
      buildImpact: buildImpact.scope === accountScope() ? buildImpact.byId : null,
    });
    MODEL.compareSnapshot(analysis, baseline);
    if (!analysis.thresholds.paceLoading && !analysis.thresholds.buildsLoading) {
      const latest = MODEL.snapshot(analysis, today);
      if (baseline !== entry.baseline || JSON.stringify(latest) !== JSON.stringify(entry.latest)) {
        saveSnapshot(scope, { latest, baseline, usedAt: Date.now() });
      }
    }
    return analysis;
  }

  function matches(row, group = ui.group, action = ui.action, freshness = ui.freshness) {
    if (group !== "all" && row.group !== group) return false;
    if (freshness && row.freshness !== freshness) return false;
    if (action === "changed") return !!row.change;
    return !action || MODEL.hasAction(row, action);
  }

  // The column the automatic sort uses, or "impact" for the selected action.
  function autoSortKey() {
    if (actionOf(ui.action)) return "impact";
    return ui.group === "core" && !ui.action ? "profit" : "revenue";
  }

  function sortValue(row, key) {
    if (key === "name") return row.title.toLowerCase();
    if (key === "users") return row.payingUsers * 1e6 + row.freeUsers;
    if (key === "impact") return row.actions.find((item) => item.key === ui.action)?.impact ?? -Infinity;
    if (key === "updated") return row.builtAt ? Date.parse(row.builtAt) : null;
    return row[key] ?? -Infinity;
  }

  function visibleRows(analysis) {
    const query = ui.query.trim().toLowerCase();
    const rows = analysis.rows.filter((row) => (
      matches(row)
      && (!query || `${row.title} ${row.name}`.toLowerCase().includes(query))
    ));
    const sign = ui.direction === "asc" ? 1 : -1;
    const key = ui.sort === "auto" ? autoSortKey() : ui.sort;
    return rows.sort((left, right) => {
      const a = sortValue(left, key);
      const b = sortValue(right, key);
      // Actors without a build date stay last in either direction.
      if (a == null || b == null) {
        if (a != null) return -1;
        if (b != null) return 1;
        return right.revenue - left.revenue || left.title.localeCompare(right.title);
      }
      if (a < b) return -1 * sign;
      if (a > b) return 1 * sign;
      return right.revenue - left.revenue || left.title.localeCompare(right.title);
    });
  }

  function summaryTile(label, value, detail, tone = "neutral", title = "") {
    const tile = createElement("div", `aap-range-insight aap-range-insight-${tone}`);
    if (title) tile.title = title;
    tile.append(
      createElement("span", "aap-range-insight-label", label),
      createElement("strong", "aap-range-insight-value", value),
      createElement("span", "aap-range-insight-detail", detail),
    );
    return tile;
  }

  // The Monetization chart and these rows come from different Apify endpoints
  // (daily totals vs. per-Actor rows), saved at different moments, so their
  // sums can differ by cents while revenue is still landing. When the chart
  // covers the same days, the headline uses its totals so the two agree.
  function headlineTotals(analysis) {
    const data = lastInput?.data;
    const totals = data?.totals;
    if (!totals || data.start !== analysis.months[0]) return analysis.summary;
    return { totalRevenue: totals.revenue, totalProfit: totals.profit, margin: totals.margin };
  }

  function renderSummary(analysis) {
    const { summary, thresholds } = analysis;
    const grid = createElement("div", "aap-range-insights-grid aap-portfolio-summary");
    const leader = summary.topThree[0];
    const headline = headlineTotals(analysis);
    grid.append(
      summaryTile(
        "Revenue",
        money(headline.totalRevenue),
        `${money(headline.totalProfit)} profit · ${percent(headline.margin)} margin`,
      ),
      summaryTile(
        "Needs action",
        count(summary.actionCount),
        needsActionDetail(summary),
        summary.actionCount ? "bad" : "good",
        "Actors to fix, investigate, reprice, or rebuild. The stake adds revenue at risk from failures, monthly revenue lost, and money lost to cost.",
      ),
      summaryTile(
        "Growing",
        count(summary.growingCount),
        thresholds.paceLoading
          ? "Checking trends…"
          : thresholds.paceReady
            ? (summary.growingCount ? `+${money(summary.growingGain)}/mo pace` : "No material growth yet")
            : `Pace starts after ${thresholds.minPaceDays} days of the month`,
        summary.growingCount ? "good" : "neutral",
      ),
      summaryTile(
        "Profit concentration",
        percent(summary.topThreeShare),
        leader ? `Top 3 Actors · led by ${leader.title}` : "No profit in this range",
        summary.topThreeShare >= 0.6 ? "warning" : "neutral",
        "Share of profit from the three most profitable Actors. Above 60% means the business depends on very few Actors.",
      ),
    );
    const freshness = freshnessTile(summary.freshness);
    if (freshness) grid.appendChild(freshness);
    return grid;
  }

  function needsActionDetail(summary) {
    if (!summary.actionCount) return "Nothing failing, declining, or losing money";
    const parts = [];
    if (summary.moneyActionCount) parts.push(`≈${money(summary.atRisk)} at stake`);
    if (summary.overdueCount) parts.push(`${count(summary.overdueCount)} update overdue`);
    return parts.join(" · ");
  }

  // Counts that depend on build dates wait while Actors are still unchecked
  // (a refresh of known dates keeps showing the older counts).
  function buildsPending(analysis) {
    if (builds.status !== "loading" && !builds.promise) return false;
    return analysis.rows.some((row) => row.username && row.name && !row.buildChecked);
  }

  // "Checking build dates 120 of 487…" while they load, else null.
  function buildsProgress() {
    if (builds.status !== "loading") return null;
    return builds.total ? `Checking build dates ${count(builds.done)} of ${count(builds.total)}…` : "Checking build dates…";
  }

  // Share of Actors built in the last 7 days, with a bar of all four ages.
  function freshnessTile(freshness) {
    const progress = buildsProgress();
    if (!freshness?.known) {
      if (progress) return summaryTile("Updated this week", "…", progress);
      if (builds.status === "failed") return summaryTile("Updated this week", "–", "Couldn't load build dates. Retrying in a minute.");
      return null;
    }
    const tile = summaryTile(
      "Updated this week",
      percent(freshness.weekShare),
      progress || `${count(freshness.counts.week)} of ${count(freshness.known)} Actors with a Store page`,
      "neutral",
      "Share of your Actors whose live version was built in the last 7 days. The bar shows all four ages; the Updated filter below lists them.",
    );
    tile.classList.add("aap-portfolio-freshness-tile");
    const bar = createElement("span", "aap-portfolio-freshness-bar");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", FRESHNESS.BUCKETS.map((bucket) => `${bucket.label}: ${count(freshness.counts[bucket.key])}`).join(", "));
    for (const bucket of FRESHNESS.BUCKETS) {
      const value = freshness.counts[bucket.key];
      if (!value) continue;
      const segment = createElement("span", `aap-portfolio-freshness-segment aap-portfolio-fresh-${bucket.key}`);
      segment.style.flexGrow = String(value);
      segment.title = `${bucket.label}: ${count(value)}`;
      bar.appendChild(segment);
    }
    tile.querySelector(".aap-range-insight-value").after(bar);
    return tile;
  }

  function filterChip(kind, key, label, total, { pressed = false, tone = null, title = "", pending = false } = {}) {
    const button = createElement("button", "aap-portfolio-tab");
    button.type = "button";
    button.dataset[kind] = key;
    button.setAttribute("aria-pressed", String(pressed));
    if (title) button.title = title;
    if (tone) button.appendChild(createElement("span", `aap-portfolio-tab-dot aap-portfolio-tab-dot-${tone}`));
    button.append(createElement("span", null, label), createElement("span", "aap-portfolio-tab-count", pending ? "…" : count(total)));
    if (pending) {
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
    } else if (!total && !pressed) {
      button.classList.add("aap-portfolio-tab-empty");
    }
    return button;
  }

  function filterRow(label, className, { visibleLabel = false } = {}) {
    const row = createElement("div", `aap-portfolio-filter-row ${className}`);
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", label);
    if (visibleLabel) row.appendChild(createElement("span", "aap-portfolio-filter-label", label));
    const chips = createElement("div", "aap-portfolio-tabs");
    row.appendChild(chips);
    return { row, chips };
  }

  // Two filters that combine on one line: a segmented control for the group
  // (exactly one applies) and toggle chips for the action an Actor needs. Each
  // count is the Actors it would show with the other filter kept, and every
  // chip stays in place (empty ones dim) so the line does not shift.
  function renderFilters(analysis) {
    const filters = createElement("div", "aap-portfolio-filters");
    const tally = (group, action, freshness = ui.freshness) => analysis.rows.filter((row) => matches(row, group, action, freshness)).length;
    const groups = filterRow("Group", "aap-portfolio-segmented");
    groups.chips.appendChild(filterChip("group", "all", "All", tally("all", ui.action), { pressed: ui.group === "all" }));
    for (const group of MODEL.GROUPS) {
      groups.chips.appendChild(filterChip("group", group.key, group.label, tally(group.key, ui.action), {
        pressed: ui.group === group.key,
        title: group.action,
      }));
    }
    const actions = filterRow("Needs action", "aap-portfolio-action-filters", { visibleLabel: true });
    const { paceLoading } = analysis.thresholds;
    const datesPending = buildsPending(analysis);
    for (const action of MODEL.ACTIONS) {
      const pacePending = paceLoading && PACE_ACTIONS.includes(action.key);
      const buildPending = datesPending && action.key === "overdue";
      actions.chips.appendChild(filterChip("action", action.key, action.label, tally(ui.group, action.key), {
        pressed: ui.action === action.key,
        tone: action.tone,
        title: pacePending
          ? `Checking trends against ${monthLabel(MODEL.previousMonthKey(analysis.latestMonth))}…`
          : buildPending ? buildsProgress() || "Checking build dates…" : action.action,
        pending: pacePending || buildPending,
      }));
    }
    if (analysis.changes) {
      actions.chips.appendChild(createElement("span", "aap-portfolio-filter-sep"));
      actions.chips.appendChild(filterChip("action", "changed", `Changed since ${dayLabel(analysis.changes.since)}`, tally(ui.group, "changed"), {
        pressed: ui.action === "changed",
        tone: "accent",
        title: `Actors whose group or actions are different from ${dayLabel(analysis.changes.since)}.`,
      }));
    }
    filters.append(groups.row, actions.row);
    const freshness = freshnessFilters(analysis, tally);
    if (freshness) filters.appendChild(freshness);
    return filters;
  }

  // The last build's age, as toggle chips like the actions. Counts keep the
  // group and action filters. Hidden until some build date is known.
  function freshnessFilters(analysis, tally) {
    const loading = builds.status === "loading";
    if (!analysis.summary.freshness?.known && !loading) return null;
    const row = filterRow("Updated", "aap-portfolio-freshness-filters", { visibleLabel: true });
    for (const bucket of FRESHNESS.BUCKETS) {
      row.chips.appendChild(filterChip("freshness", bucket.key, bucket.label, tally(ui.group, ui.action, bucket.key), {
        pressed: ui.freshness === bucket.key,
        tone: `fresh-${bucket.key}`,
        title: loading ? buildsProgress() : `Actors whose live version was built ${bucket.key === "week" ? "in the last 7 days" : `${bucket.label.toLowerCase()} ago`}.`,
        pending: buildsPending(analysis),
      }));
    }
    return row.row;
  }

  function renderNote(analysis) {
    const note = createElement("div", "aap-portfolio-segment-note");
    const action = actionOf(ui.action);
    const group = groupOf(ui.group);
    const explain = (item) => note.append(
      createElement("strong", null, item.action),
      createElement("span", null, ` Rule: ${item.rule(analysis.thresholds)}`),
    );
    if (ui.action === "changed" && analysis.changes) {
      note.append(
        createElement("strong", null, `What moved since ${dayLabel(analysis.changes.since)}.`),
        createElement("span", null, " An Actor is listed when its group changed or it gained or lost an action. Growing and Declining are compared only when both days had a month to compare against, and Update overdue only when both days had every build date."),
      );
    } else if (action) {
      explain(action);
    } else if (group) {
      explain(group);
    } else if (ui.freshness) {
      note.append(
        createElement("strong", null, "Last build: when the version users run was built."),
        createElement("span", null, " Not the Store's \"Last modified\", which also moves on settings edits and test builds. Actors without a Store page have no date. Sorted by revenue."),
      );
    } else {
      return null;
    }
    return note;
  }

  const COLUMNS = [
    { key: "name", label: "Actor", align: "left" },
    { key: "revenue", label: "Revenue" },
    { key: "profit", label: "Profit" },
    { key: "users", label: "Users" },
    { key: "runs", label: "Runs" },
    { key: "results", label: "Results" },
    { key: "updated", label: "Updated" },
  ];

  function renderHead() {
    const head = document.createElement("thead");
    const row = document.createElement("tr");
    for (const column of COLUMNS) {
      const cell = createElement("th", column.align === "left" ? "aap-portfolio-left" : null);
      const active = ui.sort === column.key || (ui.sort === "auto" && autoSortKey() === column.key);
      cell.setAttribute("aria-sort", active ? (ui.direction === "asc" ? "ascending" : "descending") : "none");
      const button = createElement("button", "aap-portfolio-sort", column.label);
      button.type = "button";
      button.dataset.sort = column.key;
      if (active) button.appendChild(createElement("span", "aap-portfolio-sort-arrow", ui.direction === "asc" ? " ↑" : " ↓"));
      cell.appendChild(button);
      row.appendChild(cell);
    }
    head.appendChild(row);
    return head;
  }

  function cell(value, detail, className = "", detailTone = "") {
    const element = createElement("td", className);
    element.appendChild(createElement("strong", "aap-portfolio-value", value));
    if (detail) element.appendChild(createElement("span", `aap-portfolio-detail ${detailTone}`.trim(), detail));
    return element;
  }

  // A build time in the user's own time zone ("Dec 3", or "Dec 3, 2026").
  function buildDate(value, withYear = false) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "–";
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });
  }

  function missingBuildText(row) {
    if (!row.username || !row.name) return "no Store page";
    if (!row.buildChecked) {
      if (builds.status === "loading" || builds.promise) return "checking…";
      return builds.status === "failed" ? "couldn't load" : "";
    }
    return row.publicRecord ? "no build" : "not in Store";
  }

  function updatedCell(row) {
    const element = createElement("td", "aap-portfolio-updated");
    if (row.buildAge == null) {
      element.appendChild(createElement("strong", "aap-portfolio-value", "–"));
      const why = missingBuildText(row);
      if (why) element.appendChild(createElement("span", "aap-portfolio-detail", why));
      return element;
    }
    const value = createElement("strong", "aap-portfolio-value");
    value.append(createElement("span", `aap-portfolio-fresh-dot aap-portfolio-fresh-${row.freshness}`), document.createTextNode(FRESHNESS.ageLabel(row.buildAge)));
    element.appendChild(value);
    element.appendChild(createElement("span", `aap-portfolio-detail${MODEL.hasAction(row, "overdue") ? " aap-portfolio-bad" : ""}`, buildDate(row.builtAt)));
    const lines = [`Live version built ${buildDate(row.builtAt, true)}`];
    const modifiedAge = FRESHNESS.ageDays(row.modifiedAt);
    if (modifiedAge != null && modifiedAge < row.buildAge) {
      lines.push(`Store shows last modified ${buildDate(row.modifiedAt, true)}: a settings change or test build, not a new live version`);
    }
    element.title = lines.join("\n");
    return element;
  }

  function paceText(pace) {
    if (!pace) return null;
    if (pace.change == null) return pace.latestPerDay > 0 ? { text: "first revenue", tone: "aap-portfolio-good" } : null;
    const change = Math.round(pace.change * 100);
    if (Math.abs(change) < 5) return { text: "→ steady", tone: "" };
    return {
      text: `${change > 0 ? "↑ +" : "↓ −"}${Math.abs(change)}% pace`,
      tone: change > 0 ? "aap-portfolio-good" : "aap-portfolio-bad",
    };
  }

  // "Since Oct 29: Long tail → Core earners · now Growing · no longer Declining".
  function changeText(row, since) {
    const { change } = row;
    const labels = (keys) => keys.map((key) => actionOf(key)?.label || key).join(", ");
    const parts = [];
    if (change.group) parts.push(`${groupOf(change.group)?.label || change.group} → ${groupOf(row.group)?.label || row.group}`);
    if (change.added.length) parts.push(`now ${labels(change.added)}`);
    if (change.removed.length) parts.push(`no longer ${labels(change.removed)}`);
    return `Since ${dayLabel(since)}: ${parts.join(" · ")}`;
  }

  function renderRow(row, analysis) {
    const tr = document.createElement("tr");
    if (row.group === "idle") tr.className = "aap-portfolio-row-idle";

    const actor = createElement("td", "aap-portfolio-actor aap-portfolio-left");
    const link = createElement("a", "aap-portfolio-actor-link");
    link.href = actorHref(row.id);
    if (row.pictureUrl) {
      const image = document.createElement("img");
      image.src = row.pictureUrl;
      image.alt = "";
      image.loading = "lazy";
      link.appendChild(image);
    } else {
      link.appendChild(createElement("span", "aap-portfolio-actor-placeholder"));
    }
    const text = createElement("span", "aap-portfolio-actor-text");
    text.appendChild(createElement("strong", null, row.title));
    const meta = [row.name];
    if (row.price) meta.push(`${money(row.price.priceUsd * 1000)} / 1K ${row.price.unit}`);
    text.appendChild(createElement("small", null, meta.filter(Boolean).join(" · ")));
    link.appendChild(text);
    actor.appendChild(link);
    // One line under the name: action tags (label plus the number behind it;
    // the money impact and rule are in the tooltip), then context as text.
    if (row.actions.length || row.notes.length) {
      const chips = createElement("span", "aap-portfolio-signals");
      for (const item of row.actions) {
        const action = actionOf(item.key);
        const tag = createElement("span", `aap-portfolio-signal aap-portfolio-signal-${action.tone}`);
        tag.append(createElement("strong", null, action.label));
        if (item.text) tag.append(createElement("span", null, item.text));
        tag.title = `${item.detail ? `${item.detail}. ` : ""}${action.action} Rule: ${action.rule(analysis.thresholds)}`;
        chips.appendChild(tag);
      }
      if (row.notes.length) {
        const notes = createElement("span", "aap-portfolio-signal-notes");
        row.notes.forEach((note, index) => {
          if (index) notes.append(document.createTextNode(" · "));
          notes.appendChild(createElement("span", `aap-portfolio-note-${note.tone}`, note.text));
        });
        chips.appendChild(notes);
      }
      actor.appendChild(chips);
    }
    if (row.change && analysis.changes) {
      actor.appendChild(createElement("span", "aap-portfolio-change", changeText(row, analysis.changes.since)));
    }
    const pricingChanges = listedPricingChanges(row.id).filter((change) => !isInitialPricing(change));
    if (pricingChanges.length) {
      const isOpen = openPricingDisclosures.has(row.id);
      if (isOpen) tr.classList.add("aap-portfolio-row-open");
      const toggle = createElement(
        "button",
        "aap-portfolio-pricing-toggle",
        `${pricingChanges.length} price change${pricingChanges.length === 1 ? "" : "s"}`,
      );
      toggle.type = "button";
      toggle.dataset.pricingId = row.id;
      toggle.setAttribute("aria-expanded", isOpen ? "true" : "false");
      toggle.setAttribute("aria-controls", pricingPanelId(row.id));
      actor.appendChild(toggle);
    }

    const revenue = createElement("td", "aap-portfolio-revenue");
    revenue.appendChild(createElement("strong", "aap-portfolio-value", money(row.revenue)));
    const bar = createElement("span", "aap-portfolio-share");
    const fill = createElement("span", "aap-portfolio-share-fill");
    fill.style.width = `${Math.min(100, row.revenueShare * 100)}%`;
    bar.appendChild(fill);
    revenue.appendChild(bar);
    const pace = paceText(row.pace);
    const revenueDetail = createElement("span", "aap-portfolio-detail");
    revenueDetail.append(document.createTextNode(row.revenue > 0 ? `${percent(row.revenueShare, row.revenueShare < 0.01 ? 1 : 0)} of total` : "no revenue"));
    if (pace) {
      revenueDetail.append(document.createTextNode(" · "));
      revenueDetail.appendChild(createElement("span", pace.tone, pace.text));
    }
    revenue.appendChild(revenueDetail);

    const losing = row.profit < 0 && MODEL.hasAction(row, "reprice");
    const profit = cell(
      money(row.profit),
      row.margin == null ? (row.cost > 0 ? `${money(row.cost)} cost` : "–") : `${percent(row.margin)} margin`,
      losing ? "aap-portfolio-negative" : "",
      losing ? "aap-portfolio-bad" : "",
    );

    const users = cell(
      `${count(row.payingUsers)} paying`,
      row.users ? `${count(row.freeUsers)} free · ${percent(row.payingShare)} pay` : "no users",
      "",
      MODEL.hasAction(row, "untapped") ? "aap-portfolio-warning" : "",
    );

    const runs = cell(
      count(row.runs),
      !row.runs ? "no runs" : row.failures ? `${percent(row.failureRate, 1)} failed` : "no failures",
      "",
      MODEL.hasAction(row, "fix") ? "aap-portfolio-bad" : "",
    );

    const results = cell(
      count(row.results),
      row.revenuePerThousand == null || row.revenue <= 0 ? null : `${money(row.revenuePerThousand)} / 1K earned`,
    );

    tr.append(actor, revenue, profit, users, runs, results, updatedCell(row));
    return tr;
  }

  function pageButton(label, page, { current = false, disabled = false, ariaLabel = "" } = {}) {
    const button = createElement("button", "aap-portfolio-page", label);
    button.type = "button";
    button.dataset.page = String(page);
    if (ariaLabel) button.setAttribute("aria-label", ariaLabel);
    if (current) button.setAttribute("aria-current", "page");
    button.disabled = disabled;
    return button;
  }

  function renderPager(page, pageCount) {
    const pager = createElement("nav", "aap-portfolio-pager");
    pager.setAttribute("aria-label", "Actor pages");
    pager.appendChild(pageButton("‹ Prev", page - 1, { disabled: page === 0, ariaLabel: "Previous page" }));
    for (const index of MODEL.pageButtons(page, pageCount)) {
      if (index == null) pager.appendChild(createElement("span", "aap-portfolio-page-gap", "…"));
      else pager.appendChild(pageButton(count(index + 1), index, { current: index === page, ariaLabel: `Page ${index + 1}` }));
    }
    pager.appendChild(pageButton("Next ›", page + 1, { disabled: page === pageCount - 1, ariaLabel: "Next page" }));
    return pager;
  }

  const PRICING_MODEL_NAMES = {
    FREE: "Free",
    PRICE_PER_DATASET_ITEM: "Pay per result",
    PAY_PER_EVENT: "Pay per event",
    FLAT_PRICE_PER_MONTH: "Rental",
  };
  const pricingModelName = (model) => PRICING_MODEL_NAMES[model] || (model ? String(model) : "Free");
  const perThousand = (price) => (price ? `${money(price.priceUsd * 1000)} / 1K ${price.unit}` : null);

  // One line saying what changed, in the same per-1K terms as the row meta.
  function pricingChangeDetail(change) {
    if (change.priceBefore && change.priceAfter) {
      return change.priceBefore.unit === change.priceAfter.unit
        ? `${money(change.priceBefore.priceUsd * 1000)} → ${perThousand(change.priceAfter)}`
        : `${perThousand(change.priceBefore)} → ${perThousand(change.priceAfter)}`;
    }
    if (change.kind === "model-change") {
      const after = pricingModelName(change.afterModel);
      const price = perThousand(change.price);
      return change.beforeModel == null
        ? [after, price].filter(Boolean).join(" · ")
        : `${pricingModelName(change.beforeModel)} → ${after}${price ? ` · ${price}` : ""}`;
    }
    if (change.kind === "margin-only") return "No price change users can see";
    const price = perThousand(change.price);
    if (change.kind === "paid-tiers-only") return price ? `Free-plan price stays ${price}` : "Free-plan price unchanged";
    if (change.kind === "events-edited" || change.kind === "primary-renamed") return price ? `Main price ${price}` : "";
    return price || "";
  }

  const isInitialPricing = (change) => change.kind === "model-change" && change.beforeModel == null;
  const pricingPanelId = (actorId) => `aap-pricing-${actorId}`;

  // Changes a user could notice, oldest first. Margin-only edits change nothing
  // users see, so they aren't listed or counted.
  function listedPricingChanges(actorId) {
    const pricingInfos = builds.byId?.get?.(actorId)?.pricingInfos;
    if (!PRICE_IMPACT_MODEL || !pricingInfos?.length) return [];
    return PRICE_IMPACT_MODEL.classifyAll(pricingInfos).filter((change) => change.kind !== "margin-only");
  }

  function pricingChangeName(change) {
    const size = change.ratio != null ? ` of ${Math.round(Math.abs(change.ratio) * 100)}%` : "";
    if (change.kind === "price-up") return `Price rise${size}`;
    if (change.kind === "price-down") return `Price cut${size}`;
    return `Switch to ${pricingModelName(change.afterModel)}`;
  }

  // The answer first: what revenue did after the latest comparable change.
  function renderPricingReadout(row, impactState) {
    const box = createElement("div", "aap-portfolio-pricing-readout");
    box.setAttribute("aria-live", "polite");
    if (!impactState) {
      box.appendChild(createElement("small", null, "Loading revenue around the latest price change…"));
      return box;
    }
    if (impactState.status === "failed") {
      box.appendChild(createElement("small", null, "Couldn't load revenue around the change. "));
      const retry = createElement("button", "aap-portfolio-pricing-retry", "Retry");
      retry.type = "button";
      retry.dataset.pricingId = row.id;
      retry.dataset.pricingRetry = "1";
      box.lastChild.appendChild(retry);
      return box;
    }
    const change = impactState.readoutChange;
    const readout = impactState.readout;
    if (!change || !readout) {
      box.appendChild(createElement("small", null, "Revenue before and after is compared for price rises, cuts and model switches. None of these changes is one."));
      return box;
    }
    const heading = `${pricingChangeName(change)} on ${dayLabel(change.startedAt)}`;
    if (readout.status === "ok") {
      const signed = (ratio) => `${ratio >= 0 ? "+" : "−"}${Math.round(Math.abs(ratio) * 100)}%`;
      box.appendChild(createElement(
        "strong",
        null,
        `${heading}: revenue/day ${money(readout.beforeRevPerDay)} → ${money(readout.afterRevPerDay)} (${signed(readout.revChange)})`,
      ));
      const details = [`${Math.round(readout.beforeRunsPerDay)} → ${Math.round(readout.afterRunsPerDay)} runs/day`];
      const usersBefore = readout.beforePayingUsers ?? readout.beforeFreeUsers;
      const usersAfter = readout.afterPayingUsers ?? readout.afterFreeUsers;
      if (usersBefore != null && usersAfter != null) {
        details.push(`${usersBefore.toFixed(1)} → ${usersAfter.toFixed(1)} ${readout.beforePayingUsers != null ? "paying users/day" : "users/day"}`);
      }
      if (readout.revPerPayingBefore != null && readout.revPerPayingAfter != null) {
        details.push(`${money(readout.revPerPayingBefore)} → ${money(readout.revPerPayingAfter)} per paying user`);
      }
      if (readout.control != null) details.push(`your other Actors ${signed(readout.control.change)}`);
      details.push(`${readout.n} days before vs ${readout.n} days after`);
      box.appendChild(createElement("small", null, details.join(" · ")));
      return box;
    }
    const reason = {
      "too-soon": "revenue is compared once 7 full days have passed.",
      "below-guard": "too few runs or too little revenue to compare.",
      "no-data": "no daily revenue for that period.",
    }[readout.status] || "no comparison available.";
    box.appendChild(createElement("small", null, `${heading}: ${reason}`));
    return box;
  }

  function renderPricingHistoryRow(row, impactState) {
    const tr = createElement("tr", "aap-portfolio-pricing-row");
    const td = createElement("td", "aap-portfolio-pricing-history");
    td.colSpan = COLUMNS.length;
    td.id = pricingPanelId(row.id);
    td.appendChild(renderPricingReadout(row, impactState));
    const list = createElement("ol", "aap-portfolio-pricing-list");
    list.setAttribute("aria-label", "Price changes, newest first");
    for (const change of listedPricingChanges(row.id).reverse()) {
      const item = document.createElement("li");
      const date = createElement("time", "aap-portfolio-pricing-date", dayLabel(change.startedAt) || "–");
      if (change.startedAt) date.dateTime = change.startedAt.slice(0, 10);
      const detail = createElement("span", "aap-portfolio-pricing-detail", pricingChangeDetail(change));
      detail.title = detail.textContent;
      item.append(date, createElement("span", "aap-portfolio-pricing-kind", change.label || change.kind), detail);
      list.appendChild(item);
    }
    td.appendChild(list);
    tr.appendChild(td);
    return tr;
  }

  function renderTable(analysis) {
    const rows = visibleRows(analysis);
    const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    // A rescan can shrink the list under the page being read.
    ui.page = Math.min(ui.page, pageCount - 1);
    const first = ui.page * PAGE_SIZE;
    const shell = createElement("div", "aap-portfolio-table-shell");
    const scroll = createElement("div", "aap-portfolio-table-scroll");
    const table = createElement("table", "aap-portfolio-table");
    table.setAttribute("aria-label", "Actor portfolio");
    table.appendChild(renderHead());
    const body = document.createElement("tbody");
    for (const row of rows.slice(first, first + PAGE_SIZE)) {
      body.appendChild(renderRow(row, analysis));
      if (openPricingDisclosures.has(row.id)) {
        body.appendChild(renderPricingHistoryRow(row, priceImpactData.get(row.id)));
      }
    }
    if (!rows.length) {
      const empty = document.createElement("tr");
      const freshnessLabel = FRESHNESS?.BUCKETS.find((bucket) => bucket.key === ui.freshness)?.label;
      const filters = [groupOf(ui.group)?.label, actionOf(ui.action)?.label, freshnessLabel && `Updated ${freshnessLabel.toLowerCase()}`].filter(Boolean).map((label) => `“${label}”`).join(" with ");
      const message = createElement("td", "aap-portfolio-empty", ui.query
        ? "No Actors match this search."
        : ui.action === "changed"
          ? `Nothing changed since ${dayLabel(analysis.changes?.since)}${groupOf(ui.group) ? ` in “${groupOf(ui.group).label}”` : ""}.`
          : `No Actors in ${filters || "this view"} right now.`);
      message.colSpan = COLUMNS.length;
      empty.appendChild(message);
      body.appendChild(empty);
    }
    table.appendChild(body);
    scroll.appendChild(table);
    shell.appendChild(scroll);

    const footer = createElement("div", "aap-portfolio-footer");
    const range = createElement(
      "span",
      null,
      rows.length ? `Showing ${count(first + 1)}–${count(Math.min(rows.length, first + PAGE_SIZE))} of ${count(rows.length)} Actors` : "No Actors",
    );
    range.setAttribute("aria-live", "polite");
    footer.appendChild(range);
    if (pageCount > 1) footer.appendChild(renderPager(ui.page, pageCount));
    return [shell, footer];
  }

  function renderLoading() {
    const placeholder = createElement("div", "aap-portfolio-loading");
    placeholder.setAttribute("aria-busy", "true");
    for (let index = 0; index < 6; index++) {
      const line = createElement("span", "aap-skeleton");
      line.style.setProperty("--aap-skeleton-width", `${index % 2 ? 72 : 100}%`);
      line.style.setProperty("--aap-skeleton-height", "18px");
      placeholder.appendChild(line);
    }
    return placeholder;
  }

  function onHostClick(event) {
    const group = event.target.closest("[data-group]");
    const action = event.target.closest("[data-action]");
    const freshness = event.target.closest("[data-freshness]");
    const sort = event.target.closest("[data-sort]");
    const page = event.target.closest("[data-page]");
    if (group || action || freshness) {
      if (group) ui.group = group.dataset.group;
      // Clicking the selected chip again shows every action or age.
      else if (action) ui.action = ui.action === action.dataset.action ? null : action.dataset.action;
      else ui.freshness = ui.freshness === freshness.dataset.freshness ? null : freshness.dataset.freshness;
      ui.sort = "auto";
      ui.direction = "desc";
      ui.page = 0;
    } else if (sort) {
      const key = sort.dataset.sort;
      // The automatic sort's column flips when clicked.
      const isCurrentSort = ui.sort === key || (ui.sort === "auto" && autoSortKey() === key);
      if (isCurrentSort) ui.direction = ui.direction === "asc" ? "desc" : "asc";
      else {
        ui.sort = key;
        // Newest build first for Updated; click again for the oldest.
        ui.direction = key === "name" ? "asc" : "desc";
      }
      ui.page = 0;
    } else if (page && !page.disabled) {
      ui.page = Number(page.dataset.page);
      renderBody();
      // Start the new page at its first row when the table top is scrolled away.
      const table = host.querySelector(".aap-portfolio-table-shell");
      if (table && table.getBoundingClientRect().top < 0) table.scrollIntoView({ block: "start" });
      host.querySelector(".aap-portfolio-page[aria-current]")?.focus({ preventScroll: true });
      return;
    } else {
      const pricingTarget = event.target.closest("[data-pricing-id]");
      if (pricingTarget) {
        const actorId = pricingTarget.dataset.pricingId;
        const isRetry = !!pricingTarget.dataset.pricingRetry;
        if (isRetry) priceImpactData.delete(actorId);
        if (openPricingDisclosures.has(actorId) && !isRetry) {
          openPricingDisclosures.delete(actorId);
        } else {
          openPricingDisclosures.add(actorId);
          if (!priceImpactData.has(actorId)) {
            const pricingInfos = builds.byId?.get?.(actorId)?.pricingInfos;
            if (pricingInfos) loadPriceImpactData(actorId, pricingInfos);
          }
        }
        renderBody();
      }
      return;
    }
    renderBody();
  }

  function ensureHost() {
    const native = nativeTableWrapper();
    if (!native?.parentElement) return null;
    if (!host) {
      host = createElement("section", HOST_CLASS);
      host.setAttribute("aria-label", "Actor portfolio");
      host.addEventListener("click", onHostClick);
      const header = createElement("div", "aap-portfolio-header");
      const heading = createElement("div", "aap-portfolio-heading");
      heading.append(createElement("h3", null, "Actor portfolio"), createElement("p", "aap-portfolio-caption"));
      const search = document.createElement("input");
      search.type = "search";
      search.className = "aap-portfolio-search";
      search.placeholder = "Filter Actors";
      search.setAttribute("aria-label", "Filter Actors");
      search.addEventListener("input", () => {
        ui.query = search.value;
        ui.page = 0;
        renderBody();
      });
      header.append(heading, search);
      host.append(header, createElement("div", "aap-portfolio-body"));
    }
    if (host.nextElementSibling !== native) native.parentElement.insertBefore(host, native);
    document.documentElement.classList.add(ACTIVE_CLASS);
    return host;
  }

  function renderBody() {
    if (!host) return;
    const body = host.querySelector(".aap-portfolio-body");
    if (!lastAnalysis) {
      // Keep the running shimmer instead of rebuilding it on every poll.
      if (!body.querySelector(".aap-portfolio-loading")) body.replaceChildren(renderLoading());
      return;
    }
    // "Changed" goes away when there is nothing to compare against.
    if (ui.action === "changed" && !lastAnalysis.changes) ui.action = null;
    // Likewise the Updated filter, when no build date is known (its row hides).
    if (ui.freshness && !lastAnalysis.summary.freshness?.known && builds.status !== "loading") ui.freshness = null;
    body.replaceChildren(...[renderSummary(lastAnalysis), renderFilters(lastAnalysis), renderNote(lastAnalysis), ...renderTable(lastAnalysis)].filter(Boolean));
  }

  function render(data, context = {}, force = false) {
    // Switched off in the popup: the Console's own table stays.
    if (!(self.AAP_FEATURES?.enabled("portfolio") ?? true)) {
      if (host) remove();
      return;
    }
    if (!MODEL || !ensureHost()) return;
    readSnapshots();
    const rowsByMonth = data?.actorBreakdownRows || null;
    const previous = rowsByMonth ? previousRowsFor(data, rowsByMonth) : { rows: null, loading: false };
    if (!force && lastInput && lastInput.data === data && lastInput.previousRows === previous.rows) {
      // Same data: still refresh build dates once they pass their 6 hours.
      if (lastAnalysis) loadBuilds(lastAnalysis.rows);
      if (lastAnalysis) loadBuildImpact(lastAnalysis.rows);
      return;
    }
    lastInput = { data, context, previousRows: previous.rows };
    lastAnalysis = rowsByMonth && snapshots ? classify(rowsByMonth, previous) : null;
    if (lastAnalysis) loadBuilds(lastAnalysis.rows);
    if (lastAnalysis) loadBuildImpact(lastAnalysis.rows);

    const caption = host.querySelector(".aap-portfolio-caption");
    if (lastAnalysis) {
      const months = lastAnalysis.months;
      const period = months.length > 1 ? `${monthLabel(months[0])} – ${monthLabel(months[months.length - 1])}` : monthLabel(months[0]);
      const { thresholds } = lastAnalysis;
      const pace = thresholds.paceLoading
        ? ` Checking trends against ${monthLabel(MODEL.previousMonthKey(lastAnalysis.latestMonth))}…`
        : !lastAnalysis.comparisonMonth
          ? ""
          : thresholds.paceReady
            ? ` Pace compares revenue per day in ${monthLabel(lastAnalysis.latestMonth)} with ${monthLabel(lastAnalysis.comparisonMonth)}.`
            : ` Pace starts after ${thresholds.minPaceDays} days of ${monthLabel(lastAnalysis.latestMonth)}.`;
      caption.textContent = `Monthly totals for ${period}. Changes under ${money(thresholds.materiality)}/month are treated as noise.${pace}`;
    } else {
      caption.textContent = "Loading Actor performance…";
    }
    renderBody();
  }

  function remove() {
    stopBuilds();
    stopBuildImpact();
    host?.remove();
    host = null;
    lastInput = null;
    lastAnalysis = null;
    document.documentElement.classList.remove(ACTIVE_CLASS);
  }

  self.AAP_PORTFOLIO = { render, remove };
})();
