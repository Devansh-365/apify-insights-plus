const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const context = { self: {} };
vm.runInNewContext(fs.readFileSync("lib/profile-sort.js", "utf8"), context);
const helpers = context.self.AAP_PROFILE_SORT;

// No monthly-runs rank: the shared benchmark has no 30-day runs since Nov 2026.
assert.deepEqual(Array.from(helpers.RANK_METRIC_KEYS), ["totalUsers", "monthlyUsers", "totalRuns"]);

assert.equal(helpers.profileRoute("/builder-name").key, "builder-name");
assert.equal(helpers.profileRoute("/builder-name").username, "builder-name");
assert.equal(helpers.profileRoute("/store"), null);

const response = {
  data: {
    total: 4,
    items: [
      {
        id: "actor-a",
        name: "actor-a",
        title: "Actor A",
        username: "builder",
        stats: {
          totalRuns: 12,
          publicActorRunStats30Days: { TOTAL: 7 },
          totalUsers30Days: 3,
          totalUsers: 8,
          bookmarkCount: 2,
          actorReviewCount: 2,
        },
      },
      {
        id: "actor-b",
        name: "actor-b",
        title: "Actor B",
        username: "builder",
        stats: {
          totalRuns: 40,
          publicActorRunStats30Days: { TOTAL: 11 },
          totalUsers30Days: 1,
          totalUsers: 20,
          bookmarkCount: 5,
        },
        actorReviewCount: 5,
      },
      {
        id: "actor-c",
        name: "actor-c",
        title: "Actor C",
        username: "builder",
        stats: { totalRuns: 0, totalUsers30Days: 0, totalUsers: 0, bookmarkCount: 0, actorReviewCount: 0 },
      },
      { id: "actor-d", name: "actor-d", title: "Actor D", username: "builder", stats: {} },
    ],
  },
};

const actors = helpers.normalizeStoreResponse(response);
assert.equal(helpers.storeTotal(response), 4);
assert.equal(helpers.actorKey(actors[0]), "builder/actor-a");
assert.equal(actors[0].mau, 3);
assert.equal(actors[0].monthlyUsers, 3);
assert.equal(actors[0].monthlyRuns, 7);
assert.equal(actors[0].totalRuns, 12);
assert.equal(actors[0].totalUsers, 8);
assert.equal(actors[1].bookmarks, 5);
assert.equal(actors[0].actorReviewCount, 2);
assert.equal(actors[1].actorReviewCount, 5);
assert.equal(actors[2].runs, 0, "zero is a known metric value");
assert.equal(actors[2].monthlyRuns, null, "missing monthly run metrics remain missing");
assert.equal(actors[3].users, null, "missing metrics remain missing");
const aggregate = helpers.aggregateActorStats(actors);
assert.equal(aggregate.totalRuns, 52);
assert.equal(aggregate.monthlyRuns, 18);
assert.equal(aggregate.totalReviews, 7);
assert.equal(aggregate.totalBookmarks, 7);

assert.deepEqual(Array.from(helpers.sortActors(actors, "runs"), (actor) => actor.name), [
  "actor-b",
  "actor-a",
  "actor-c",
  "actor-d",
]);
assert.deepEqual(Array.from(helpers.sortActors(actors, "monthlyRuns"), (actor) => actor.name), [
  "actor-b",
  "actor-a",
  "actor-c",
  "actor-d",
]);
assert.deepEqual(Array.from(helpers.sortActors(actors, "users", "asc"), (actor) => actor.name), [
  "actor-c",
  "actor-a",
  "actor-b",
  "actor-d",
]);
assert.deepEqual(Array.from(helpers.sortActors(actors, "bookmarks"), (actor) => actor.name), [
  "actor-b",
  "actor-a",
  "actor-c",
  "actor-d",
]);
assert.deepEqual(Array.from(helpers.sortActors(actors, "default"), (actor) => actor.name), [
  "actor-a",
  "actor-b",
  "actor-c",
  "actor-d",
]);
// The Store list has no dates and ignores sortBy (Nov 2026), so the date
// sorts use each Actor's own record. The Store's order is not a date order.
assert.equal(helpers.metricValue(actors[0], "newest"), null, "no date is unknown, not the Store position");
assert.equal(helpers.metricValue(actors[0], "updated"), null);
assert.equal(helpers.SORT_OPTIONS.filter((option) => option.storeSort).length, 0, "no sort relies on the Store's sortBy");
// "Recently updated" follows the live build, not the Store's modifiedAt
// (which also moves on settings edits): actor-b was edited last but built
// first.
const dated = helpers.applyActorDetails(actors, {
  "actor-a": { createdAt: "2026-01-05T00:00:00.000Z", modifiedAt: "2026-11-01T00:00:00.000Z", builtAt: "2026-10-20T00:00:00.000Z", lastRunAt: "2026-12-01T10:00:00.000Z" },
  "actor-b": { createdAt: "2026-03-01T00:00:00.000Z", modifiedAt: "2026-12-02T00:00:00.000Z", builtAt: "2026-09-01T00:00:00.000Z" },
  "actor-c": { createdAt: "2025-12-01T00:00:00.000Z", modifiedAt: "2026-12-01T00:00:00.000Z", builtAt: "2026-12-01T00:00:00.000Z" },
});
assert.equal(dated[0].lastRunAt, "2026-12-01T10:00:00.000Z");
assert.deepEqual(Array.from(helpers.sortActors(dated, "newest"), (actor) => actor.name), ["actor-b", "actor-a", "actor-c", "actor-d"]);
assert.deepEqual(Array.from(helpers.sortActors(dated, "newest", "asc"), (actor) => actor.name), ["actor-c", "actor-a", "actor-b", "actor-d"]);
assert.deepEqual(Array.from(helpers.sortActors(dated, "updated"), (actor) => actor.name), ["actor-c", "actor-a", "actor-b", "actor-d"]);
assert.deepEqual(Array.from(helpers.sortActors(dated, "updated", "asc"), (actor) => actor.name), ["actor-b", "actor-a", "actor-c", "actor-d"]);
assert.equal(helpers.optionLabel("updated"), "Recently updated");
assert.deepEqual(Array.from(helpers.orderLabels("updated")), ["Latest update first", "Oldest update first"]);
assert.equal(helpers.orderLabels("runs"), null);

assert.deepEqual(Array.from(helpers.filterActors(actors, "mau", "gte", 2), (actor) => actor.name), ["actor-a"]);
assert.deepEqual(Array.from(helpers.filterActors(actors, "runs", "gt", 12), (actor) => actor.name), ["actor-b"]);
assert.deepEqual(Array.from(helpers.filterActors(actors, "monthlyRuns", "lte", 7), (actor) => actor.name), ["actor-a"]);
assert.deepEqual(Array.from(helpers.filterActors(actors, "users", "eq", 0), (actor) => actor.name), ["actor-c"]);
assert.deepEqual(Array.from(helpers.filterActors(actors, "bookmarks", "lt", 5), (actor) => actor.name), ["actor-a", "actor-c"]);
assert.deepEqual(Array.from(helpers.filterActors(actors, "runs", "gte", "not-a-number")), []);

// Quick views. Fields are the normalized Actor shape.
const viewActor = (name, fields) => ({ name, title: name, users: 0, users7: 0, mau: 0, users90: 0, ...fields });
const viewSample = [
  // Last 30 days at 30 of a 90-day 150 (average month at least 50): -40%.
  viewActor("monthly-drop", { users: 400, users90: 150, mau: 30, users7: 7 }),
  // Steady month, but 1 user in 7 days against an expected 7: a weekly drop.
  viewActor("weekly-drop", { users: 400, users90: 60, mau: 30, users7: 1 }),
  viewActor("steady", { users: 400, users90: 60, mau: 30, users7: 9 }),
  // Every user arrived within 90 days, so it is a launch, not a drop.
  viewActor("launch", { users: 40, users90: 40, mau: 5, users7: 0 }),
  // Too few users for either comparison to mean anything.
  viewActor("tiny", { users: 12, users90: 12 - 1, mau: 1, users7: 0 }),
  viewActor("dormant", { users: 90, users90: 4, mau: 0, users7: 0 }),
  viewActor("maintenance", { users: 50, users90: 20, mau: 10, users7: 3, notice: "UNDER_MAINTENANCE" }),
  viewActor("low-rated", { users: 50, users90: 20, mau: 8, users7: 2, actorReviewRating: 3.4, actorReviewCount: 5 }),
  viewActor("few-reviews", { users: 50, users90: 20, mau: 8, users7: 2, actorReviewRating: 2, actorReviewCount: 2 }),
];
const viewNames = (key) => Array.from(helpers.viewActors(viewSample, key), (actor) => actor.name);
assert.deepEqual(viewNames("losing"), ["monthly-drop", "weekly-drop"]);
assert.deepEqual(viewNames("new"), ["launch"]);
assert.deepEqual(viewNames("inactive"), ["dormant"]);
assert.deepEqual(viewNames("fix"), ["maintenance", "low-rated"], "a rating needs 3+ reviews to count");
assert.equal(viewNames("all").length, viewSample.length);
assert.equal(helpers.viewCounts(viewSample).losing, 2);
const monthlyDrop = helpers.userDrop(viewSample[0]);
assert.equal(monthlyDrop.window, "30 days");
assert.equal(Math.round(monthlyDrop.change * 100), -40);
assert.equal(helpers.userDrop(viewSample[1]).window, "7 days");
assert.equal(helpers.userDrop(viewSample[3]), null, "launches have no past to drop from");
assert.equal(helpers.viewFor("unknown").key, "all");
assert.equal(helpers.normalizeActor({ stats: { totalUsers7Days: 3, totalUsers90Days: 9 } }).users90, 9);
const shareSample = Array.from({ length: 12 }, (_, index) => ({ mau: index < 10 ? 10 : 50 }));
assert.equal(helpers.topShare(shareSample), (2 * 50 + 8 * 10) / 200);
assert.equal(helpers.topShare(shareSample.slice(0, 5)), null, "no share line when every Actor is in the top 10");

// The profile page's embedded data, escaped as it sits inside a script string.
const profilePayload = String.raw`self.__next_f.push([1,"22:[[\"$\",\"$L6d\",null,{\"user\":{\"_id\":\"R6H\",\"username\":\"Builder-Name\",\"profile\":{\"bio\":\"Scrapers\",\"githubUsername\":null},\"dnsFriendlyUsername\":\"builder-name\",\"stats\":{\"activeUsers30Days\":2194,\"runSuccessRate\":0.988},\"createdAt\":\"2022-10-18T05:50:12.185Z\"},\"actorsCount\":464,\"actorsTotalUsers\":6553,\"actors\":[{\"name\":\"a\",\"stats\":{\"totalUsers\":6000},\"username\":\"builder-name\"}]}]]"])`;
assert.deepEqual({ ...helpers.parseDeveloperUserStats(profilePayload, "builder-name") }, { totalUsers: 6553, monthlyUsers: 2194 });
assert.equal(helpers.parseDeveloperUserStats(profilePayload, "someone-else"), null, "another profile's data is ignored");
assert.equal(helpers.parseDeveloperUserStats("<html></html>", "builder-name"), null);
assert.deepEqual(
  { ...helpers.parseDeveloperUserStats(profilePayload.replace(/\\"activeUsers30Days\\":2194,/, ""), "builder-name") },
  { totalUsers: 6553, monthlyUsers: null },
  "a missing monthly count leaves Apify's rounded value",
);

// Since November 2026 the Store list has neither 30-day runs nor bookmarks.
const storeOnly = helpers.normalizeStoreResponse({ data: { items: [
  { id: "s1", name: "s1", username: "builder", stats: { totalRuns: 10, totalUsers: 2 } },
  { id: "s2", name: "s2", username: "builder", stats: { totalRuns: 5, totalUsers: 1 } },
] } });
const storeOnlyStats = helpers.aggregateActorStats(storeOnly);
assert.equal(storeOnlyStats.totalRuns, 15);
assert.equal(storeOnlyStats.monthlyRuns, null, "unknown 30-day runs never add up to 0");
assert.equal(storeOnlyStats.totalBookmarks, null, "unknown bookmarks never add up to 0");
assert.equal(helpers.hasMetricForAll(storeOnly, "monthlyRuns"), false);
assert.equal(helpers.hasMetricForAll([], "monthlyRuns"), false);

// Each Actor's public detail still carries them, and its dates.
assert.deepEqual(
  { ...helpers.actorDetailStats({
    data: {
      createdAt: "2026-06-10T06:03:37.607Z",
      modifiedAt: "2026-12-03T09:28:24.071Z",
      taggedBuilds: { latest: { buildNumber: "0.1.6", finishedAt: "2026-12-01T13:04:17.064Z" } },
      stats: { publicActorRunStats30Days: { SUCCEEDED: 27, TOTAL: 30 }, bookmarkCount: 4, lastRunStartedAt: "2026-12-04T15:03:19.017Z" },
    },
  }) },
  {
    monthlyRuns: 30,
    bookmarks: 4,
    createdAt: "2026-06-10T06:03:37.607Z",
    modifiedAt: "2026-12-03T09:28:24.071Z",
    lastRunAt: "2026-12-04T15:03:19.017Z",
    // The live version's build, not the Store's "Last modified".
    builtAt: "2026-12-01T13:04:17.064Z",
  },
);
assert.deepEqual(
  { ...helpers.actorDetailStats({ data: { stats: { publicActorRunStats30Days: { SUCCEEDED: 2, FAILED: 1 }, bookmarkCount: 0 } } }) },
  { monthlyRuns: 3, bookmarks: 0, createdAt: null, modifiedAt: null, lastRunAt: null, builtAt: null },
  "statuses add up when TOTAL is missing",
);
assert.deepEqual(
  { ...helpers.actorDetailStats({ data: { stats: { bookmarkCount: 1 } } }) },
  { monthlyRuns: 0, bookmarks: 1, createdAt: null, modifiedAt: null, lastRunAt: null, builtAt: null },
  "Apify omits the 30-day block when nothing ran",
);
assert.equal(helpers.actorDetailStats({ data: {} }), null);

const detailed = helpers.applyActorDetails(storeOnly, new Map([["s1", { monthlyRuns: 4, bookmarks: 1 }]]));
assert.equal(detailed[0].monthlyRuns, 4);
assert.equal(detailed[0].bookmarks, 1);
assert.equal(detailed[1], storeOnly[1], "Actors without details stay as they were");
assert.equal(helpers.hasMetricForAll(detailed, "monthlyRuns"), false, "a sum waits for every Actor");
const allDetailed = helpers.applyActorDetails(detailed, { s2: { monthlyRuns: 0, bookmarks: 2 } });
assert.equal(helpers.hasMetricForAll(allDetailed, "monthlyRuns"), true);
assert.equal(helpers.aggregateActorStats(allDetailed).monthlyRuns, 4);
assert.equal(helpers.aggregateActorStats(allDetailed).totalBookmarks, 3);
assert.equal(helpers.applyActorDetails(actors, { "actor-a": { monthlyRuns: 99 } })[0].monthlyRuns, 7, "the catalog's own value wins");
const built = helpers.applyActorDetails(storeOnly, { s1: { monthlyRuns: 1, builtAt: "2026-12-01T13:04:17.064Z" } });
assert.equal(built[0].builtAt, "2026-12-01T13:04:17.064Z", "the build date reaches the Actor for the profile's freshness row");

// catalogueStats: concentration, launch rhythm, and freshness.
// Fixed "now": 2026-12-12T00:00:00.000Z
const CAT_NOW = Date.parse("2026-12-12T00:00:00.000Z");

// Single Actor: concentration rows hidden (null).
const singleActors = [{ id: "s1", mau: 100, createdAt: "2026-11-01T00:00:00.000Z" }];
const singleCat = helpers.catalogueStats(singleActors, CAT_NOW);
assert.equal(singleCat.totalActors, 1);
assert.equal(singleCat.halfUsersFromCount, null, "single Actor: no concentration");
assert.equal(singleCat.topActorSharePercent, null, "single Actor: no top share");
assert.equal(singleCat.newActors12m, 1, "single Actor still counts for date rows");
assert.equal(singleCat.missingCreatedAt, 0);

// Multiple Actors with full data.
// totalMau = 100+70+20+10+0 = 200. Sorted [100, 70, 20, 10, 0].
// halfUsers: 100*2=200>=200 → count=1. topShare=100/200*100=50%.
const catActors = [
  { id: "a", mau: 100, createdAt: "2026-10-01T00:00:00.000Z" }, // 72 days ago, in 12m
  { id: "b", mau: 70,  createdAt: "2026-06-01T00:00:00.000Z" }, // 194 days ago, in 12m
  { id: "c", mau: 20,  createdAt: "2025-12-15T00:00:00.000Z" }, // 362 days ago, in 12m
  { id: "d", mau: 10,  createdAt: "2024-01-01T00:00:00.000Z" }, // over 12m ago
  { id: "e", mau: 0,   createdAt: null },                        // no createdAt
];
const catMulti = helpers.catalogueStats(catActors, CAT_NOW);
assert.equal(catMulti.totalActors, 5);
assert.equal(catMulti.halfUsersFromCount, 1, "top Actor alone covers ≥50%");
assert.equal(catMulti.topActorSharePercent, 50);
assert.equal(catMulti.newActors12m, 3, "a, b, c are within 12 months");
assert.equal(catMulti.missingCreatedAt, 1, "actor-e has no createdAt");
// Newest is actor-a: 2026-10-01, age = 72 days.
const catNewestDays = Math.floor(catMulti.newestActorAgeMs / 86400000);
assert.equal(catNewestDays, 72);

// Concentration with two Actors where neither alone reaches 50%.
// A=40, B=40, C=20 → sorted [40, 40, 20], totalMau=100.
// running: 40→80<100; 40→80 (cumulative 80→80*2=160>=100) → count=2.
const threeActors = [
  { id: "x", mau: 40, createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "y", mau: 40, createdAt: "2026-02-01T00:00:00.000Z" },
  { id: "z", mau: 20, createdAt: "2026-03-01T00:00:00.000Z" },
];
const catThree = helpers.catalogueStats(threeActors, CAT_NOW);
assert.equal(catThree.halfUsersFromCount, 2, "two Actors needed to reach 50%");
assert.equal(catThree.topActorSharePercent, 40);

// No monthly users: concentration both null, date rows still work.
const noMauActors = [
  { id: "a", mau: 0,   createdAt: "2026-11-01T00:00:00.000Z" },
  { id: "b", mau: null, createdAt: "2026-10-01T00:00:00.000Z" },
];
const catNoMau = helpers.catalogueStats(noMauActors, CAT_NOW);
assert.equal(catNoMau.halfUsersFromCount, null, "no monthly users → no concentration");
assert.equal(catNoMau.topActorSharePercent, null);
assert.equal(catNoMau.newActors12m, 2, "createdAt rows still work with zero mau");

// Zero new Actors in 12 months.
const oldActors = [
  { id: "a", mau: 50, createdAt: "2024-01-01T00:00:00.000Z" },
  { id: "b", mau: 30, createdAt: "2023-06-01T00:00:00.000Z" },
];
const catOld = helpers.catalogueStats(oldActors, CAT_NOW);
assert.equal(catOld.newActors12m, 0, "both Actors older than 12 months");
// Newest is actor-a (2024-01-01), age > 365 days.
assert.ok(catOld.newestActorAgeMs > 365 * 86400000);

// No createdAt at all: date fields null, concentration still works.
const noDates = [{ id: "a", mau: 100 }, { id: "b", mau: 50 }];
const catNoDates = helpers.catalogueStats(noDates, CAT_NOW);
assert.equal(catNoDates.newActors12m, null, "null until any actor has a date");
assert.equal(catNoDates.newestActorAgeMs, null);
assert.equal(catNoDates.missingCreatedAt, 2);
assert.equal(catNoDates.halfUsersFromCount, 1, "concentration still computed from mau");

// Empty catalog.
const catEmpty = helpers.catalogueStats([], CAT_NOW);
assert.equal(catEmpty.totalActors, 0);
assert.equal(catEmpty.halfUsersFromCount, null);
assert.equal(catEmpty.newActors12m, null);

console.log("Profile Actor sorting tests passed");
