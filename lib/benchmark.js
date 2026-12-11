/* Pure aggregation, ranking, snapshot, and compact-tag helpers for the local Builder Benchmark. */
(function () {
  // Bump when the normalized metric contract changes so older snapshots are
  // rebuilt instead of publishing incomplete ranks from a previous scan.
  const SCHEMA_VERSION = 6;
  const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
  const SOURCE = "public-store-local-scan";
  const METRIC_DEFINITIONS = [
    {
      key: "totalActors",
      label: "Total Actors",
      shortLabel: "Actors",
      sourceLabel: "public Actors",
    },
    {
      key: "monthlyUsers",
      label: "Monthly users",
      shortLabel: "Monthly users",
      sourceLabel: "summed Actor instances",
    },
    {
      key: "totalUsers",
      label: "Total users",
      shortLabel: "Total users",
      sourceLabel: "summed Actor instances",
    },
    {
      key: "monthlyRuns",
      label: "Monthly runs",
      shortLabel: "Monthly runs",
      sourceLabel: "public 30-day field",
      unavailableText: "Monthly runs can't be ranked: Apify's Store list no longer includes 30-day runs",
    },
    {
      key: "totalRuns",
      label: "Total runs",
      shortLabel: "Total runs",
      sourceLabel: "owner-inclusive source scope",
    },
    {
      key: "newlyIndexedActors",
      label: "Newly indexed Actors",
      shortLabel: "New Actors",
      sourceLabel: "local history",
    },
  ];
  const METRIC_KEYS = new Set(METRIC_DEFINITIONS.map((metric) => metric.key));
  const ACTOR_METRICS = ["monthlyUsers", "totalUsers", "monthlyRuns", "totalRuns"];
  // Keys used by profile rank tags; must match RANK_METRIC_KEYS in lib/profile-sort.js.
  const RANK_METRIC_KEYS = ["totalUsers", "monthlyUsers", "totalRuns"];
  // Apify omits publicActorRunStats30Days when an Actor has no public runs in
  // the window. That is a known zero, not an unknown value, so it should not
  // remove an otherwise valid builder from the monthly-runs cohort. Since
  // November 2026 the Store list omits it for every Actor, though, so a
  // builder with none of their Actors carrying it is unknown, not zero.
  const MISSING_METRIC_DEFAULTS = { monthlyRuns: 0 };

  function metricDefinition(key) {
    return METRIC_DEFINITIONS.find((metric) => metric.key === key) || METRIC_DEFINITIONS[3];
  }

  // null and "" are unknown, not zero (Number(null) is 0).
  function finiteNonNegative(value) {
    if (value == null || value === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  function normalizeBuilderKey(value) {
    const key = String(value || "").trim().replace(/^@+/, "").toLowerCase();
    return key && !/[/?#\s]/.test(key) ? key : "";
  }

  function actorIdentity(actor) {
    const id = String(actor?.id || "").trim();
    if (id) return id;
    const username = normalizeBuilderKey(actor?.username);
    const name = String(actor?.name || actor?.title || "").trim().toLowerCase();
    return username && name ? `${username}/${name}` : "";
  }

  function actorSignature(actor) {
    return [
      actor?.id,
      actor?.username,
      actor?.name,
      ...ACTOR_METRICS.map((key) => actor?.[key] == null ? "" : actor[key]),
    ].map((value) => String(value ?? "")).join("\u001f");
  }

  function createAccumulator(options = {}) {
    return {
      builders: new Map(),
      actors: new Map(),
      previousFirstSeen: options.previousFirstSeen && typeof options.previousFirstSeen === "object"
        ? options.previousFirstSeen
        : null,
      firstSeenAt: options.firstSeenAt || new Date().toISOString(),
      indexedActors: 0,
      duplicateActors: 0,
      conflictingActors: 0,
      missingBuilderKeys: 0,
      newlyIndexedActors: 0,
    };
  }

  function ensureBuilder(accumulator, actor, builderKey) {
    let builder = accumulator.builders.get(builderKey);
    if (builder) return builder;
    builder = {
      key: builderKey,
      displayName: String(actor?.userFullName || actor?.username || builderKey).trim() || builderKey,
      actorCount: 0,
      metrics: {
        totalActors: 0,
        monthlyUsers: 0,
        totalUsers: 0,
        monthlyRuns: 0,
        totalRuns: 0,
        newlyIndexedActors: 0,
      },
      missing: Object.create(null),
    };
    accumulator.builders.set(builderKey, builder);
    return builder;
  }

  function addActor(accumulator, actor) {
    if (!accumulator || !actor || typeof actor !== "object") return false;
    const id = actorIdentity(actor);
    if (!id) return false;
    const signature = actorSignature(actor);
    const existing = accumulator.actors.get(id);
    if (existing) {
      accumulator.duplicateActors++;
      if (existing !== signature) accumulator.conflictingActors++;
      return false;
    }
    accumulator.actors.set(id, signature);
    accumulator.indexedActors++;

    const builderKey = normalizeBuilderKey(actor.username);
    if (!builderKey) {
      accumulator.missingBuilderKeys++;
      return true;
    }
    const builder = ensureBuilder(accumulator, actor, builderKey);
    builder.actorCount++;
    builder.metrics.totalActors = builder.actorCount;

    const isNewActor = accumulator.previousFirstSeen
      && !Object.prototype.hasOwnProperty.call(accumulator.previousFirstSeen, id);
    if (accumulator.previousFirstSeen) {
      if (isNewActor) {
        builder.metrics.newlyIndexedActors++;
        accumulator.newlyIndexedActors++;
      }
    } else {
      builder.missing.newlyIndexedActors = builder.actorCount;
    }

    for (const key of ACTOR_METRICS) {
      const value = finiteNonNegative(actor[key]);
      if (value == null) {
        builder.missing[key] = (builder.missing[key] || 0) + 1;
      } else {
        builder.metrics[key] += value;
      }
    }
    return true;
  }

  function addActors(accumulator, actors) {
    for (const actor of Array.isArray(actors) ? actors : []) addActor(accumulator, actor);
    return accumulator;
  }

  function finalizeBuilders(accumulator) {
    return [...(accumulator?.builders?.values() || [])]
      .map((builder) => ({
        key: builder.key,
        displayName: builder.displayName,
        actorCount: builder.actorCount,
        metrics: { ...builder.metrics },
        missing: { ...builder.missing },
      }))
      .sort((left, right) => left.key.localeCompare(right.key));
  }

  function aggregateActors(actors, options = {}) {
    const accumulator = createAccumulator(options);
    addActors(accumulator, actors);
    return {
      builders: finalizeBuilders(accumulator),
      indexedActors: accumulator.indexedActors,
      duplicateActors: accumulator.duplicateActors,
      conflictingActors: accumulator.conflictingActors,
      missingBuilderKeys: accumulator.missingBuilderKeys,
      newlyIndexedActors: accumulator.newlyIndexedActors,
    };
  }

  function metricValue(builder, metricKey) {
    if (!METRIC_KEYS.has(metricKey) || !builder) return null;
    const missing = finiteNonNegative(builder.missing?.[metricKey]) || 0;
    if (missing) {
      if (!Object.prototype.hasOwnProperty.call(MISSING_METRIC_DEFAULTS, metricKey)) return null;
      const actorCount = finiteNonNegative(builder.actorCount ?? builder.metrics?.totalActors);
      if (actorCount == null || missing >= actorCount) return null;
    }
    const value = finiteNonNegative(builder.metrics?.[metricKey]);
    if (value != null) return value;
    return Object.prototype.hasOwnProperty.call(MISSING_METRIC_DEFAULTS, metricKey)
      ? MISSING_METRIC_DEFAULTS[metricKey]
      : null;
  }

  function compareBuilderKeys(left, right) {
    return String(left?.key || "").localeCompare(String(right?.key || ""), undefined, { sensitivity: "base" });
  }

  function rankBuilders(builders, metricKey = "monthlyRuns") {
    const source = Array.isArray(builders) ? builders : [];
    const eligible = source
      .map((builder) => ({ builder, value: metricValue(builder, metricKey) }))
      .filter((entry) => entry.value != null)
      .sort((left, right) => right.value - left.value || compareBuilderKeys(left.builder, right.builder));
    const cohortSize = eligible.length;
    let previousValue = null;
    let previousRank = 0;
    const rows = eligible.map((entry, index) => {
      const rank = previousValue === entry.value ? previousRank : index + 1;
      previousValue = entry.value;
      previousRank = rank;
      const percentile = cohortSize >= 2 ? (100 * (cohortSize - rank)) / (cohortSize - 1) : null;
      return {
        builder: entry.builder,
        value: entry.value,
        rank,
        percentile,
      };
    });
    return {
      metricKey,
      metric: metricDefinition(metricKey),
      rows,
      cohortSize,
      indexedBuilderCount: source.length,
      missingBuilderCount: source.length - cohortSize,
    };
  }

  function findBuilder(builders, builderKey) {
    const normalized = normalizeBuilderKey(builderKey);
    return (Array.isArray(builders) ? builders : []).find((builder) => builder.key === normalized) || null;
  }

  function mergeBuilder(builders, override) {
    const source = Array.isArray(builders) ? builders : [];
    const key = normalizeBuilderKey(override?.key);
    if (!key) return [...source];
    const replacement = {
      ...override,
      key,
      metrics: { ...(override.metrics || {}) },
      missing: { ...(override.missing || {}) },
    };
    let replaced = false;
    const result = source.map((builder) => {
      if (builder.key !== key) return builder;
      replaced = true;
      return replacement;
    });
    if (!replaced) result.push(replacement);
    return result;
  }

  function rankForBuilder(builders, builderKey, metricKey = "monthlyRuns") {
    const result = rankBuilders(builders, metricKey);
    const key = normalizeBuilderKey(builderKey);
    const row = result.rows.find((entry) => entry.builder.key === key) || null;
    const target = row ? null : findBuilder(builders, key);
    // Observed, but without this number (no 30-day runs, say).
    return { ...result, row, targetMissing: Boolean(target) && metricValue(target, metricKey) == null };
  }

  function sameCohort(left, right, metricKey = "monthlyRuns") {
    const leftResult = rankBuilders(left?.builders || left, metricKey);
    const rightResult = rankBuilders(right?.builders || right, metricKey);
    if (leftResult.cohortSize !== rightResult.cohortSize) return false;
    const rightKeys = new Set(rightResult.rows.map((entry) => entry.builder.key));
    return leftResult.rows.every((entry) => rightKeys.has(entry.builder.key));
  }

  function rankMovement(snapshot, previousSnapshot, builderKey, metricKey = "monthlyRuns") {
    if (!snapshot || !previousSnapshot || snapshot.scan?.definitionVersion !== previousSnapshot.scan?.definitionVersion) {
      return null;
    }
    if (!sameCohort(snapshot, previousSnapshot, metricKey)) return null;
    const current = rankForBuilder(snapshot.builders, builderKey, metricKey).row;
    const previous = rankForBuilder(previousSnapshot.builders, builderKey, metricKey).row;
    if (!current || !previous) return null;
    return previous.rank - current.rank;
  }

  function buildSnapshot(options = {}) {
    const builders = Array.isArray(options.builders) ? options.builders : [];
    const actorFirstSeen = options.actorFirstSeen && typeof options.actorFirstSeen === "object"
      ? { ...options.actorFirstSeen }
      : {};
    const scan = options.scan && typeof options.scan === "object" ? { ...options.scan } : {};
    return {
      schemaVersion: SCHEMA_VERSION,
      state: "complete",
      source: SOURCE,
      capturedAt: options.capturedAt || new Date().toISOString(),
      scan: {
        expectedActors: Number.isFinite(Number(scan.expectedActors)) ? Number(scan.expectedActors) : builders.reduce((sum, builder) => sum + builder.actorCount, 0),
        indexedActors: Number.isFinite(Number(scan.indexedActors)) ? Number(scan.indexedActors) : builders.reduce((sum, builder) => sum + builder.actorCount, 0),
        sourceTotal: finiteNonNegative(scan.sourceTotal),
        sourceTotalChanged: Boolean(scan.sourceTotalChanged),
        sourceWindowEnded: Boolean(scan.sourceWindowEnded),
        coverage: scan.coverage === "observed" ? "observed" : "complete",
        builderCount: builders.length,
        pageCount: Number.isFinite(Number(scan.pageCount)) ? Number(scan.pageCount) : 0,
        missingFields: scan.missingFields && typeof scan.missingFields === "object" ? { ...scan.missingFields } : {},
        definitionVersion: Number.isFinite(Number(scan.definitionVersion)) ? Number(scan.definitionVersion) : 1,
        baseline: Boolean(scan.baseline),
        distribution: scan.distribution === "shared" ? "shared" : "local",
        sourceScope: typeof scan.sourceScope === "string" ? scan.sourceScope : "",
        profileCount: Number.isFinite(Number(scan.profileCount)) ? Number(scan.profileCount) : 0,
        // Profiles that could not be scanned (published as "observed" coverage)
        // and 429 responses seen, for diagnosing a slow or partial refresh.
        failedProfiles: finiteNonNegative(scan.failedProfiles) ?? 0,
        rateLimitedResponses: finiteNonNegative(scan.rateLimitedResponses) ?? 0,
        completedProfiles: Number.isFinite(Number(scan.completedProfiles)) ? Number(scan.completedProfiles) : 0,
      },
      builders: builders.map((builder) => ({
        key: normalizeBuilderKey(builder.key),
        displayName: String(builder.displayName || builder.key || "Builder").trim(),
        actorCount: finiteNonNegative(builder.actorCount) || 0,
        metrics: { ...(builder.metrics || {}) },
        missing: { ...(builder.missing || {}) },
      })).filter((builder) => builder.key),
      actorFirstSeen,
    };
  }

  // A complete scan keeps actorFirstSeen in memory so the current page can
  // calculate history-based metrics. That map is not needed to rank the four
  // profile tags, however, and can make a global snapshot exceed Chrome's
  // per-entry storage limit. Keep a durable compact form for reloads.
  function compactSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return snapshot;
    return {
      ...snapshot,
      builders: (Array.isArray(snapshot.builders) ? snapshot.builders : []).map((builder) => ({
        key: builder.key,
        displayName: builder.displayName,
        actorCount: builder.actorCount,
        metrics: { ...(builder.metrics || {}) },
        missing: { ...(builder.missing || {}) },
      })),
      actorFirstSeen: {},
    };
  }

  // The rank-only fallback retains only data needed by the profile tags. It
  // is used only if a large compact snapshot still exceeds the view limit.
  function minimalSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return snapshot;
    return {
      ...snapshot,
      builders: (Array.isArray(snapshot.builders) ? snapshot.builders : []).map((builder) => ({
        key: builder.key,
        actorCount: finiteNonNegative(builder.actorCount) || 0,
        metrics: Object.fromEntries(ACTOR_METRICS
          .filter((key) => builder.metrics?.[key] != null)
          .map((key) => [key, builder.metrics[key]])),
        missing: Object.fromEntries(ACTOR_METRICS
          .filter((key) => builder.missing?.[key])
          .map((key) => [key, builder.missing[key]])),
      })),
      actorFirstSeen: {},
    };
  }

  function validateSnapshot(snapshot) {
    if (!snapshot || snapshot.schemaVersion !== SCHEMA_VERSION || snapshot.state !== "complete" || snapshot.source !== SOURCE) return false;
    if (!Number.isFinite(Date.parse(snapshot.capturedAt))) return false;
    if (!Array.isArray(snapshot.builders) || !snapshot.scan || typeof snapshot.scan !== "object") return false;
    if (!Number.isFinite(Number(snapshot.scan.expectedActors)) || Number(snapshot.scan.expectedActors) < 0) return false;
    if (!Number.isFinite(Number(snapshot.scan.indexedActors)) || Number(snapshot.scan.indexedActors) < 0) return false;
    const keys = new Set();
    for (const builder of snapshot.builders) {
      if (!builder || !normalizeBuilderKey(builder.key) || keys.has(builder.key)) return false;
      keys.add(builder.key);
      if (!builder.metrics || typeof builder.metrics !== "object" || !builder.missing || typeof builder.missing !== "object") return false;
      if (!Number.isFinite(Number(builder.actorCount)) || Number(builder.actorCount) < 0) return false;
      for (const key of METRIC_DEFINITIONS.map((metric) => metric.key)) {
        if (builder.metrics[key] != null && !Number.isFinite(Number(builder.metrics[key]))) return false;
        if (builder.missing[key] != null && (!Number.isFinite(Number(builder.missing[key])) || Number(builder.missing[key]) < 0)) return false;
      }
    }
    return true;
  }

  function formatMovementDate(isoDate) {
    try {
      return new Date(isoDate).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
    } catch {
      return String(isoDate || "").slice(0, 10);
    }
  }

  // Enrich a snapshot with per-builder weekly rank deltas by comparing it
  // against a previous snapshot. Returns snapshot unchanged on any mismatch.
  // Network code (fetching the previous snapshot) stays in the caller.
  function attachMovement(snapshot, previousSnapshot) {
    if (!snapshot || !previousSnapshot) return snapshot;
    if (snapshot.scan?.definitionVersion !== previousSnapshot.scan?.definitionVersion) return snapshot;
    const movementSince = previousSnapshot.capturedAt;
    if (!movementSince) return snapshot;

    // Builders join and leave the Store every day, so a full-cohort match never
    // holds. Rank each metric among the builders ranked on both days only, so a
    // move reflects other builders overtaking or falling behind, not arrivals.
    const currentBuilders = Array.isArray(snapshot.builders) ? snapshot.builders : [];
    const previousBuilders = Array.isArray(previousSnapshot.builders) ? previousSnapshot.builders : [];
    const movementCohort = [];
    const previousAll = new Set(previousBuilders.map((builder) => builder.key));
    const movementNew = currentBuilders.map((builder) => builder.key).filter((key) => !previousAll.has(key));
    const perMetric = RANK_METRIC_KEYS.map((metricKey) => {
      const rankedKeys = (builders) => new Set(
        builders.filter((builder) => metricValue(builder, metricKey) != null).map((builder) => builder.key),
      );
      const previousKeys = rankedKeys(previousBuilders);
      const shared = new Set([...rankedKeys(currentBuilders)].filter((key) => previousKeys.has(key)));
      movementCohort.push(shared.size);
      if (shared.size < 2) return null;
      const rankMap = (builders) => new Map(
        rankBuilders(builders.filter((builder) => shared.has(builder.key)), metricKey).rows
          .map((row) => [row.builder.key, row.rank]),
      );
      return { currentMap: rankMap(currentBuilders), previousMap: rankMap(previousBuilders) };
    });

    const rankDelta7d = {};
    for (const builder of currentBuilders) {
      const key = builder.key;
      const deltas = perMetric.map((maps) => {
        if (!maps) return null;
        const current = maps.currentMap.get(key);
        const previous = maps.previousMap.get(key);
        if (current == null || previous == null) return null;
        return previous - current;
      });
      // Store only builders that moved on some metric; a missing entry reads as
      // "no change" when the builder was ranked on both days.
      if (!deltas.some((delta) => typeof delta === "number" && delta !== 0)) continue;
      rankDelta7d[key] = deltas.map((delta) => (delta === 0 ? 0 : delta));
    }

    return { ...snapshot, scan: { ...snapshot.scan, movementSince, movementCohort }, rankDelta7d, movementNew };
  }

  function buildTagModel(options = {}) {
    const metric = metricDefinition(options.metricKey);
    const status = options.status || "idle";
    const result = options.result;
    const compact = Boolean(options.compact);
    if (status === "scanning") {
      return { state: "scanning", label: compact ? "…" : "Scanning…", ariaLabel: "Builder benchmark scan in progress", metric };
    }
    if (!options.snapshot) {
      if (status === "incomplete") {
        return {
          state: "incomplete",
          label: compact ? "—" : "Scan incomplete",
          ariaLabel: "Builder benchmark scan incomplete; no rank published",
          metric,
        };
      }
      if (status === "unavailable") {
        return {
          state: "unavailable",
          label: compact ? "—" : "Unavailable",
          ariaLabel: `${metric.label} benchmark is unavailable`,
          metric,
        };
      }
      return {
        state: "preparing",
        label: compact ? "…" : "Preparing…",
        ariaLabel: "Builder Benchmark is being prepared automatically",
        metric,
      };
    }
    // No builder in the cohort has this number at all, or the visited one lacks it.
    if (result && (!result.cohortSize || result.targetMissing)) {
      return {
        state: "unavailable",
        label: compact ? "—" : "Unavailable",
        ariaLabel: metric.unavailableText || `${metric.label} ranking is unavailable in this snapshot`,
        metric,
      };
    }
    if (!result?.row) {
      return {
        state: options.stale ? "stale" : "not-observed",
        label: compact ? "—" : options.stale ? "Not ranked · stale" : "Not observed",
        ariaLabel: options.stale ? `The visited builder is not ranked in the latest ${metric.label} snapshot` : "The visited builder is not in this local scan",
        metric,
      };
    }
    const scan = options.snapshot.scan || {};
    const localOnly = scan.coverage === "observed" || scan.sourceWindowEnded || Number(scan.indexedActors) < Number(scan.expectedActors);
    const cohortText = scan.distribution === "shared"
      ? scan.sourceScope === "apify-public-profile-sitemap"
        ? "shared public profile cohort"
        : "shared public Store cohort"
      : localOnly
        ? "local observed cohort"
        : "local public Store cohort";
    const rankText = scan.distribution === "shared" ? "shared rank" : "local rank";
    const coverageText = localOnly && Number.isFinite(Number(scan.indexedActors)) && Number.isFinite(Number(scan.expectedActors))
      ? `; ${Number(scan.indexedActors).toLocaleString()} of ${Number(scan.expectedActors).toLocaleString()} Actors observed`
      : "";

    // Weekly rank movement — omitted when stale.
    let movement = null;
    let movementDirection = null;
    let movementAriaAppend = "";
    if (!options.stale && options.snapshot.rankDelta7d && scan.movementSince) {
      const metricIndex = RANK_METRIC_KEYS.indexOf(options.metricKey);
      if (metricIndex >= 0) {
        const builderKey = result.row.builder.key;
        const deltas = options.snapshot.rankDelta7d[builderKey];
        const isNew = Array.isArray(options.snapshot.movementNew) && options.snapshot.movementNew.includes(builderKey);
        // Not stored and not new means the builder was ranked on both days and held its place.
        const delta = deltas != null ? deltas[metricIndex] : (isNew ? null : 0);
        const sharedCohort = Number(scan.movementCohort?.[metricIndex]) || result.cohortSize;
        const dateStr = formatMovementDate(scan.movementSince);
        if (typeof delta === "number" && delta !== 0) {
          const abs = Math.abs(delta);
          movement = `${delta > 0 ? "▲" : "▼"}${abs}`;
          movementDirection = delta > 0 ? "up" : "down";
          movementAriaAppend = ` · ${delta > 0 ? "Up" : "Down"} ${abs} place${abs !== 1 ? "s" : ""} since ${dateStr}, among the ${sharedCohort.toLocaleString()} builders ranked on both days`;
        } else if (delta === 0) {
          movementAriaAppend = ` · No change since ${dateStr}`;
        }
      }
    }

    const label = compact
      ? `#${result.row.rank}${movement || ""}`
      : `#${result.row.rank} · ${metric.shortLabel}${movement ? ` ${movement}` : ""}${options.stale ? " · stale" : ""}`;
    return {
      state: options.stale ? "stale" : "complete",
      label,
      ariaLabel: `${metric.label} ${rankText} ${result.row.rank} of ${result.cohortSize} ${cohortText}${coverageText}${options.stale ? " from a stale snapshot" : ""}${movementAriaAppend}`,
      metric,
      rank: result.row.rank,
      value: result.row.value,
      percentile: result.row.percentile,
      cohortSize: result.cohortSize,
      movement,
      movementDirection,
    };
  }

  self.AAP_BENCHMARK = {
    ACTOR_METRICS,
    METRIC_DEFINITIONS,
    RANK_METRIC_KEYS,
    SCHEMA_VERSION,
    SNAPSHOT_TTL_MS,
    SOURCE,
    addActor,
    addActors,
    aggregateActors,
    attachMovement,
    buildSnapshot,
    buildTagModel,
    compactSnapshot,
    createAccumulator,
    finalizeBuilders,
    findBuilder,
    formatMovementDate,
    metricDefinition,
    metricValue,
    minimalSnapshot,
    mergeBuilder,
    normalizeBuilderKey,
    rankBuilders,
    rankForBuilder,
    rankMovement,
    sameCohort,
    validateSnapshot,
  };
})();
