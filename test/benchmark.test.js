const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const context = { self: {} };
vm.runInNewContext(fs.readFileSync("lib/profile-sort.js", "utf8"), context);
vm.runInNewContext(fs.readFileSync("lib/benchmark.js", "utf8"), context);
const profile = context.self.AAP_PROFILE_SORT;
const benchmark = context.self.AAP_BENCHMARK;

assert.equal(benchmark.SNAPSHOT_TTL_MS, 24 * 60 * 60 * 1000, "benchmark snapshots refresh daily");

const actors = Array.from({ length: 350 }, (_, index) => ({
  id: `actor-${index}`,
  username: index < 200 ? "builder-a" : "builder-b",
  name: `actor-${index}`,
  userFullName: index < 200 ? "Builder A" : "Builder B",
  monthlyUsers: index % 5,
  totalUsers: index % 9,
  monthlyRuns: index < 200 ? 10 : 5,
  totalRuns: index + 1,
}));

const aggregate = benchmark.aggregateActors(actors);
assert.equal(aggregate.indexedActors, 350);
assert.equal(aggregate.builders.length, 2);
assert.equal(aggregate.builders.find((builder) => builder.key === "builder-a").actorCount, 200);
assert.equal(aggregate.builders.find((builder) => builder.key === "builder-b").actorCount, 150);

const monthlyRuns = benchmark.rankBuilders(aggregate.builders, "monthlyRuns");
assert.equal(monthlyRuns.rows[0].builder.key, "builder-a");
assert.equal(monthlyRuns.rows[0].rank, 1);
assert.equal(monthlyRuns.cohortSize, 2);

const tied = benchmark.rankBuilders([
  { key: "a", actorCount: 1, metrics: { monthlyRuns: 10 }, missing: {} },
  { key: "b", actorCount: 1, metrics: { monthlyRuns: 10 }, missing: {} },
  { key: "c", actorCount: 1, metrics: { monthlyRuns: 5 }, missing: {} },
], "monthlyRuns");
assert.deepEqual(tied.rows.map((row) => row.rank), [1, 1, 3], "ties use competition ranking");

const missing = benchmark.rankBuilders([
  { key: "complete", actorCount: 1, metrics: { totalUsers: 10 }, missing: {} },
  { key: "partial", actorCount: 2, metrics: { totalUsers: 10 }, missing: { totalUsers: 1 } },
], "totalUsers");
assert.equal(missing.cohortSize, 1, "unknown total-user data is excluded from the cohort");
assert.equal(missing.rows[0].builder.key, "complete");

const zeroMonthlyRuns = benchmark.rankBuilders([
  { key: "active", actorCount: 1, metrics: { monthlyRuns: 10 }, missing: {} },
  { key: "quiet", actorCount: 2, metrics: { monthlyRuns: 0 }, missing: { monthlyRuns: 1 } },
], "monthlyRuns");
assert.equal(zeroMonthlyRuns.cohortSize, 2, "missing 30-day run stats represent a known zero");
assert.equal(zeroMonthlyRuns.rows[1].value, 0);

const snapshot = benchmark.buildSnapshot({
  builders: aggregate.builders,
  capturedAt: "2026-10-17T00:00:00.000Z",
  actorFirstSeen: { "actor-0": "2026-10-01T00:00:00.000Z" },
  scan: { expectedActors: 350, indexedActors: 350, pageCount: 1, baseline: false },
});
assert.equal(benchmark.validateSnapshot(snapshot), true);
const compactSnapshot = benchmark.compactSnapshot(snapshot);
assert.equal(Object.keys(compactSnapshot.actorFirstSeen).length, 0, "durable compact snapshots omit per-Actor history");
assert.equal(benchmark.validateSnapshot(compactSnapshot), true, "compact rank snapshots remain valid");
const minimalSnapshot = benchmark.minimalSnapshot(snapshot);
assert.equal(Object.keys(minimalSnapshot.actorFirstSeen).length, 0, "minimal rank snapshots omit per-Actor history");
assert.equal(benchmark.validateSnapshot(minimalSnapshot), true, "minimal rank snapshots remain valid");
const largeSnapshot = benchmark.buildSnapshot({
  builders: Array.from({ length: 8_521 }, (_, index) => ({
    key: `builder-${index}`,
    displayName: `Builder ${index}`,
    actorCount: 10,
    metrics: {
      totalActors: 10,
      monthlyUsers: index + 1,
      totalUsers: index + 2,
      monthlyRuns: index + 3,
      totalRuns: index + 4,
      newlyIndexedActors: 0,
    },
    missing: {},
  })),
  actorFirstSeen: Object.fromEntries(Array.from({ length: 90_317 }, (_, index) => [
    `actor-${index}`,
    "2026-10-17T00:00:00.000Z",
  ])),
  scan: { expectedActors: 90_317, indexedActors: 90_317 },
});
assert.ok(JSON.stringify(largeSnapshot).length > 2 * 1024 * 1024, "large scan snapshots reproduce the storage-limit case");
assert.ok(JSON.stringify(benchmark.compactSnapshot(largeSnapshot)).length < 2 * 1024 * 1024, "large rank snapshots fit the cache after compaction");
assert.equal(benchmark.validateSnapshot({ ...snapshot, schemaVersion: 999 }), false);
assert.equal(benchmark.validateSnapshot({ ...snapshot, schemaVersion: 2 }), false, "previous benchmark caches are invalidated");
assert.equal(benchmark.validateSnapshot({ ...snapshot, schemaVersion: 3 }), false, "local benchmark caches are invalidated after the rank-source change");
assert.equal(benchmark.validateSnapshot({ ...snapshot, schemaVersion: 4 }), false, "multi-sort benchmark caches are invalidated after the cohort-source change");
assert.equal(benchmark.validateSnapshot({ ...snapshot, schemaVersion: 5 }), false, "partial Store benchmark caches are invalidated after the profile-source change");
assert.equal(benchmark.validateSnapshot({ ...snapshot, schemaVersion: 1 }), false, "old benchmark caches are invalidated");

const observedSnapshot = benchmark.buildSnapshot({
  builders: aggregate.builders,
  capturedAt: "2026-10-17T00:00:00.000Z",
  scan: {
    expectedActors: 1000,
    indexedActors: 350,
    sourceTotal: 1000,
    sourceWindowEnded: true,
    coverage: "observed",
  },
});
assert.equal(observedSnapshot.scan.coverage, "observed");
assert.equal(observedSnapshot.scan.sourceTotal, 1000);
assert.equal(observedSnapshot.scan.sourceWindowEnded, true);

const builderRank = benchmark.rankForBuilder(snapshot.builders, "builder-a", "monthlyRuns");
const tag = benchmark.buildTagModel({ snapshot, result: builderRank, metricKey: "monthlyRuns" });
assert.equal(tag.label, "#1 · Monthly runs");
assert.match(tag.ariaLabel, /rank 1 of 2/);
assert.equal(benchmark.buildTagModel({ snapshot, result: builderRank, metricKey: "monthlyRuns", compact: true }).label, "#1");
assert.equal(benchmark.buildTagModel({ status: "scanning", metricKey: "monthlyRuns", compact: true }).label, "…");
assert.equal(benchmark.buildTagModel({ status: "scanning", metricKey: "monthlyRuns" }).label, "Scanning…");
assert.equal(benchmark.buildTagModel({ metricKey: "monthlyRuns" }).label, "Preparing…");
assert.equal(benchmark.buildTagModel({ status: "incomplete", metricKey: "monthlyRuns" }).label, "Scan incomplete");
assert.equal(benchmark.buildTagModel({ snapshot, result: builderRank, metricKey: "monthlyRuns", stale: true }).label, "#1 · Monthly runs · stale");
const observedTag = benchmark.buildTagModel({
  snapshot: observedSnapshot,
  result: benchmark.rankForBuilder(observedSnapshot.builders, "builder-a", "monthlyRuns"),
  metricKey: "monthlyRuns",
  compact: true,
});
assert.match(observedTag.ariaLabel, /local rank 1 of 2 local observed cohort/);
assert.match(observedTag.ariaLabel, /350 of 1,000 Actors observed/);

const sharedSnapshot = benchmark.buildSnapshot({
  builders: snapshot.builders,
  scan: { ...snapshot.scan, distribution: "shared" },
});
const sharedTag = benchmark.buildTagModel({
  snapshot: sharedSnapshot,
  result: benchmark.rankForBuilder(sharedSnapshot.builders, "builder-a", "monthlyRuns"),
  metricKey: "monthlyRuns",
});
assert.match(sharedTag.ariaLabel, /shared rank 1 of 2 shared public Store cohort/);

const profileCohortSnapshot = benchmark.buildSnapshot({
  builders: snapshot.builders,
  scan: { ...snapshot.scan, distribution: "shared", sourceScope: "apify-public-profile-sitemap" },
});
const profileCohortTag = benchmark.buildTagModel({
  snapshot: profileCohortSnapshot,
  result: benchmark.rankForBuilder(profileCohortSnapshot.builders, "builder-a", "monthlyRuns"),
  metricKey: "monthlyRuns",
});
assert.match(profileCohortTag.ariaLabel, /shared rank 1 of 2 shared public profile cohort/);

const replacedBuilders = benchmark.mergeBuilder(snapshot.builders, {
  key: "builder-a",
  actorCount: 999,
  metrics: { totalUsers: 999, monthlyUsers: 888, totalRuns: 777, monthlyRuns: 666 },
  missing: {},
});
assert.equal(replacedBuilders.filter((builder) => builder.key === "builder-a").length, 1);
assert.equal(benchmark.findBuilder(replacedBuilders, "builder-a").metrics.monthlyRuns, 666);
const addedBuilders = benchmark.mergeBuilder(snapshot.builders, {
  key: "builder-c",
  actorCount: 1,
  metrics: { totalUsers: 1, monthlyUsers: 1, totalRuns: 1, monthlyRuns: 1 },
  missing: {},
});
assert.ok(benchmark.findBuilder(addedBuilders, "builder-c"));

const previousSnapshot = benchmark.buildSnapshot({
  builders: [
    { key: "builder-a", actorCount: 1, metrics: { monthlyRuns: 5 }, missing: {} },
    { key: "builder-b", actorCount: 1, metrics: { monthlyRuns: 10 }, missing: {} },
  ],
  capturedAt: "2026-10-16T00:00:00.000Z",
  scan: { definitionVersion: 1 },
});
assert.equal(benchmark.sameCohort(snapshot, previousSnapshot, "monthlyRuns"), true);
assert.equal(benchmark.rankMovement(snapshot, previousSnapshot, "builder-a", "monthlyRuns"), 1);

const history = benchmark.aggregateActors([
  { id: "actor-0", username: "builder-a", monthlyRuns: 2 },
  { id: "actor-new", username: "builder-a", monthlyRuns: 3 },
], { previousFirstSeen: { "actor-0": "2026-10-01T00:00:00.000Z" } });
assert.equal(history.builders[0].metrics.newlyIndexedActors, 1);

const normalized = profile.normalizeStoreResponse({ data: { total: 1, items: [{ id: "actor-x", username: "builder-x", title: "Actor X", stats: { publicActorRunStats30Days: { TOTAL: 7 } } }] } });
assert.equal(benchmark.aggregateActors(normalized).builders[0].metrics.monthlyRuns, 7);

const completeActor = profile.normalizeStoreResponse({ data: { items: [{
  id: "actor-complete",
  username: "builder-complete",
  title: "Complete Actor",
  stats: {
    totalRuns: 12,
    totalUsers: 8,
    totalUsers30Days: 3,
    publicActorRunStats30Days: { TOTAL: 7 },
  },
}] } });
const completeSnapshot = benchmark.buildSnapshot({
  builders: benchmark.aggregateActors(completeActor).builders,
  capturedAt: "2026-10-17T00:00:00.000Z",
  scan: { indexedActors: 1, pageCount: 1 },
});
for (const metricKey of ["totalUsers", "monthlyUsers", "totalRuns", "monthlyRuns"]) {
  assert.ok(benchmark.rankForBuilder(completeSnapshot.builders, "builder-complete", metricKey).row, `${metricKey} should produce a rank`);
}

// Since November 2026 the Store list omits 30-day runs for every Actor: a
// builder with none reported is unknown, not ranked at zero.
const storeOnlyBuilders = benchmark.aggregateActors(profile.normalizeStoreResponse({ data: { items: [
  { id: "late-1", username: "builder-late", stats: { totalRuns: 4, totalUsers: 2, totalUsers30Days: 1 } },
  { id: "late-2", username: "builder-late", stats: { totalRuns: 6, totalUsers: 1, totalUsers30Days: 1 } },
] } })).builders;
assert.equal(storeOnlyBuilders[0].missing.monthlyRuns, 2, "a missing field is counted, not read as 0");
const lateCohort = [...completeSnapshot.builders, ...storeOnlyBuilders];
const lateMonthly = benchmark.rankForBuilder(lateCohort, "builder-late", "monthlyRuns");
assert.equal(lateMonthly.row, null);
assert.equal(lateMonthly.targetMissing, true);
assert.equal(lateMonthly.cohortSize, 1, "the builder is left out, not ranked last");
const lateTag = benchmark.buildTagModel({ status: "complete", metricKey: "monthlyRuns", result: lateMonthly, snapshot: completeSnapshot, compact: true });
assert.equal(lateTag.state, "unavailable");
assert.equal(lateTag.label, "—");
assert.match(lateTag.ariaLabel, /no longer includes 30-day runs/);
assert.ok(benchmark.rankForBuilder(lateCohort, "builder-late", "totalRuns").row, "other metrics still rank");
const emptyMonthly = benchmark.rankForBuilder(storeOnlyBuilders, "builder-late", "monthlyRuns");
assert.equal(emptyMonthly.cohortSize, 0);
assert.equal(benchmark.buildTagModel({ status: "complete", metricKey: "monthlyRuns", result: emptyMonthly, snapshot: completeSnapshot }).state, "unavailable");
// Some Actors reporting it still means the rest had no public runs.
const partial = benchmark.aggregateActors([
  { id: "p-1", username: "builder-partial", monthlyRuns: 5 },
  { id: "p-2", username: "builder-partial", monthlyRuns: null },
]).builders;
assert.equal(benchmark.rankForBuilder(partial, "builder-partial", "monthlyRuns").row.value, 5);

// --- attachMovement ---

function makeMovementSnapshot(capturedAt, aRuns, bRuns, defVer = 2) {
  return benchmark.buildSnapshot({
    builders: [
      { key: "builder-a", actorCount: 1, metrics: { totalUsers: aRuns, monthlyUsers: aRuns, totalRuns: aRuns, monthlyRuns: aRuns }, missing: {} },
      { key: "builder-b", actorCount: 1, metrics: { totalUsers: bRuns, monthlyUsers: bRuns, totalRuns: bRuns, monthlyRuns: bRuns }, missing: {} },
    ],
    capturedAt,
    scan: { definitionVersion: defVer },
  });
}

const prevSnapshot = makeMovementSnapshot("2026-12-05T00:00:00.000Z", 10, 20);  // b ranks #1
const currSnapshot = makeMovementSnapshot("2026-12-12T00:00:00.000Z", 25, 15);  // a now #1 (moved up 1)

const withMovement = benchmark.attachMovement(currSnapshot, prevSnapshot);
assert.ok(withMovement.rankDelta7d, "attachMovement adds rankDelta7d");
assert.equal(withMovement.scan.movementSince, "2026-12-05T00:00:00.000Z", "movementSince set to previous capturedAt");

// builder-a: was #2 (b=20 > a=10), now #1 (a=25 > b=15) → moved up 1
const aDeltas = withMovement.rankDelta7d["builder-a"];
assert.ok(Array.isArray(aDeltas), "builder-a has deltas array");
assert.ok(aDeltas.some((d) => d === 1), "builder-a moved up 1 on at least one metric");

// builder-b: was #1, now #2 → moved down 1
const bDeltas = withMovement.rankDelta7d["builder-b"];
assert.ok(Array.isArray(bDeltas), "builder-b has deltas array");
assert.ok(bDeltas.some((d) => d === -1), "builder-b moved down 1 on at least one metric");

// Unchanged: same ranks as previous
const prevSame = makeMovementSnapshot("2026-12-05T00:00:00.000Z", 10, 20);
const currSame = makeMovementSnapshot("2026-12-12T00:00:00.000Z", 10, 20);
const withSame = benchmark.attachMovement(currSame, prevSame);
// Unchanged builders aren't stored (keeps the file small); their tag reads "No change".
assert.ok(withSame.rankDelta7d, "rankDelta7d present for unchanged snapshot");
assert.equal(withSame.rankDelta7d["builder-a"], undefined, "unchanged builder isn't stored");
const sameTag = benchmark.buildTagModel({
  snapshot: withSame,
  result: benchmark.rankForBuilder(withSame.builders, "builder-a", "monthlyUsers"),
  metricKey: "monthlyUsers",
});
assert.equal(sameTag.movement, null, "unchanged builder has no arrow");
assert.match(sameTag.ariaLabel, /No change since/);

// Builders join between snapshots: movement is computed among builders ranked on
// both days, so a newcomer doesn't hide everyone else's move.
const prevOneBuilder = benchmark.buildSnapshot({
  builders: [
    { key: "builder-b", actorCount: 1, metrics: { totalUsers: 20, monthlyUsers: 20, totalRuns: 20, monthlyRuns: 20 }, missing: {} },
    { key: "builder-c", actorCount: 1, metrics: { totalUsers: 30, monthlyUsers: 30, totalRuns: 30, monthlyRuns: 30 }, missing: {} },
  ],
  capturedAt: "2026-12-05T00:00:00.000Z",
  scan: { definitionVersion: 2 },
});
const currWithNewcomer = benchmark.buildSnapshot({
  builders: [
    { key: "builder-a", actorCount: 1, metrics: { totalUsers: 99, monthlyUsers: 99, totalRuns: 99, monthlyRuns: 99 }, missing: {} },
    { key: "builder-b", actorCount: 1, metrics: { totalUsers: 40, monthlyUsers: 40, totalRuns: 40, monthlyRuns: 40 }, missing: {} },
    { key: "builder-c", actorCount: 1, metrics: { totalUsers: 30, monthlyUsers: 30, totalRuns: 30, monthlyRuns: 30 }, missing: {} },
  ],
  capturedAt: "2026-12-12T00:00:00.000Z",
  scan: { definitionVersion: 2 },
});
const withPartial = benchmark.attachMovement(currWithNewcomer, prevOneBuilder);
assert.equal(withPartial.rankDelta7d["builder-a"], undefined, "newcomer has no movement");
assert.deepEqual([...withPartial.movementNew], ["builder-a"], "newcomer is listed as new");
assert.deepEqual([...withPartial.rankDelta7d["builder-b"]], [1, 1, 1], "builder-b overtook builder-c despite the newcomer");
assert.deepEqual([...withPartial.rankDelta7d["builder-c"]], [-1, -1, -1], "builder-c fell one place among shared builders");
assert.deepEqual([...withPartial.scan.movementCohort], [2, 2, 2], "shared cohort size per metric");
const newcomerTag = benchmark.buildTagModel({
  snapshot: withPartial,
  result: benchmark.rankForBuilder(withPartial.builders, "builder-a", "monthlyUsers"),
  metricKey: "monthlyUsers",
});
assert.equal(newcomerTag.movement, null, "newcomer tag has no arrow");
assert.ok(!/since/.test(newcomerTag.ariaLabel), "newcomer tag has no movement text");
const moverTag = benchmark.buildTagModel({
  snapshot: withPartial,
  result: benchmark.rankForBuilder(withPartial.builders, "builder-b", "monthlyUsers"),
  metricKey: "monthlyUsers",
});
assert.equal(moverTag.movement, "▲1");
assert.match(moverTag.ariaLabel, /among the 2 builders ranked on both days/);

// Definition version mismatch → no movement attached
const prevDiff = makeMovementSnapshot("2026-12-05T00:00:00.000Z", 10, 20, 1);
const withMismatch = benchmark.attachMovement(currSnapshot, prevDiff);
assert.equal(withMismatch.rankDelta7d, undefined, "definition mismatch omits rankDelta7d");
assert.equal(withMismatch.scan.movementSince, undefined, "definition mismatch omits movementSince");

// compactSnapshot and minimalSnapshot preserve rankDelta7d
const compactWithMovement = benchmark.compactSnapshot(withMovement);
assert.deepEqual(compactWithMovement.rankDelta7d, withMovement.rankDelta7d, "compactSnapshot preserves rankDelta7d");
assert.equal(compactWithMovement.scan.movementSince, withMovement.scan.movementSince, "compactSnapshot preserves movementSince");
const minimalWithMovement = benchmark.minimalSnapshot(withMovement);
assert.deepEqual(minimalWithMovement.rankDelta7d, withMovement.rankDelta7d, "minimalSnapshot preserves rankDelta7d");

// --- buildTagModel with movement ---

const tagWithUp = benchmark.buildTagModel({
  snapshot: withMovement,
  result: benchmark.rankForBuilder(withMovement.builders, "builder-a", "totalUsers"),
  metricKey: "totalUsers",
});
assert.ok(tagWithUp.movement, "movement set when rank improved");
assert.equal(tagWithUp.movementDirection, "up", "movementDirection is up");
assert.match(tagWithUp.label, /▲/, "label contains up arrow");
assert.match(tagWithUp.ariaLabel, /Up 1 place since/, "ariaLabel contains Up text");
assert.match(tagWithUp.ariaLabel, /5 Dec/, "ariaLabel contains formatted date");

const tagWithDown = benchmark.buildTagModel({
  snapshot: withMovement,
  result: benchmark.rankForBuilder(withMovement.builders, "builder-b", "totalUsers"),
  metricKey: "totalUsers",
});
assert.ok(tagWithDown.movement, "movement set when rank fell");
assert.equal(tagWithDown.movementDirection, "down", "movementDirection is down");
assert.match(tagWithDown.label, /▼/, "label contains down arrow");
assert.match(tagWithDown.ariaLabel, /Down 1 place since/, "ariaLabel contains Down text");

const tagUnchanged = benchmark.buildTagModel({
  snapshot: withSame,
  result: benchmark.rankForBuilder(withSame.builders, "builder-a", "totalUsers"),
  metricKey: "totalUsers",
});
assert.equal(tagUnchanged.movement, null, "no movement when rank unchanged");
assert.match(tagUnchanged.ariaLabel, /No change since/, "ariaLabel says No change for unchanged");

// No movement when builder not in both snapshots
const tagNoComparison = benchmark.buildTagModel({
  snapshot: withPartial,
  result: benchmark.rankForBuilder(withPartial.builders, "builder-a", "totalUsers"),
  metricKey: "totalUsers",
});
assert.equal(tagNoComparison.movement, null, "no movement for builder not in both snapshots");
assert.doesNotMatch(tagNoComparison.ariaLabel, /since/, "ariaLabel has no date for not-in-both");

// Stale snapshot hides movement arrow even if rankDelta7d is present
const tagStale = benchmark.buildTagModel({
  snapshot: withMovement,
  result: benchmark.rankForBuilder(withMovement.builders, "builder-a", "totalUsers"),
  metricKey: "totalUsers",
  stale: true,
});
assert.equal(tagStale.movement, null, "stale snapshot hides movement");
assert.doesNotMatch(tagStale.label, /▲|▼/, "stale label has no arrow");

// compact label format: #1▲1
const tagCompactUp = benchmark.buildTagModel({
  snapshot: withMovement,
  result: benchmark.rankForBuilder(withMovement.builders, "builder-a", "totalUsers"),
  metricKey: "totalUsers",
  compact: true,
});
assert.match(tagCompactUp.label, /^#\d+▲\d+$/, "compact label format: rank▲delta");

// full label format: #1 · Total users ▲1
const tagFullUp = benchmark.buildTagModel({
  snapshot: withMovement,
  result: benchmark.rankForBuilder(withMovement.builders, "builder-a", "totalUsers"),
  metricKey: "totalUsers",
  compact: false,
});
assert.match(tagFullUp.label, /▲/, "full label contains arrow");
assert.match(tagFullUp.label, /Total users/, "full label contains metric name");

// --- Byte measurement: synthetic 13,600-builder snapshot with movement ---

const syntheticBuilders = Array.from({ length: 13_600 }, (_, i) => ({
  key: `builder-${i}`,
  displayName: `Builder ${i}`,
  actorCount: 2,
  metrics: { totalUsers: i + 1, monthlyUsers: i + 1, totalRuns: i + 1, monthlyRuns: i + 1 },
  missing: {},
}));
const synthCurr = benchmark.buildSnapshot({
  builders: syntheticBuilders,
  capturedAt: "2026-12-12T00:00:00.000Z",
  scan: { definitionVersion: 2 },
});
const synthPrev = benchmark.buildSnapshot({
  builders: syntheticBuilders.map((b, i) => ({ ...b, metrics: { totalUsers: i + 2, monthlyUsers: i + 2, totalRuns: i + 2, monthlyRuns: i + 2 } })),
  capturedAt: "2026-12-05T00:00:00.000Z",
  scan: { definitionVersion: 2 },
});
const synthWithMovement = benchmark.attachMovement(synthCurr, synthPrev);
const synthBytes = Buffer.byteLength(JSON.stringify(synthWithMovement));
const baseBytes = Buffer.byteLength(JSON.stringify(synthCurr));
const addedKB = Math.round((synthBytes - baseBytes) / 1024);
console.log(`[size] rankDelta7d adds ~${addedKB} KB on a 13,600-builder snapshot (total ${Math.round(synthBytes / 1024)} KB)`);
assert.ok(synthBytes < 3 * 1024 * 1024, `enriched snapshot stays under 3 MB cache cap (got ${Math.round(synthBytes / 1024)} KB)`);

console.log("Builder Benchmark aggregation and ranking tests passed");
