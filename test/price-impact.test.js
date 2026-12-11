const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

// Load dependencies in order: freshness → portfolio (defines primaryPrice) → price-impact.
const context = { self: {} };
vm.runInNewContext(fs.readFileSync("lib/freshness.js", "utf8"), context);
vm.runInNewContext(fs.readFileSync("lib/portfolio.js", "utf8"), context);
vm.runInNewContext(fs.readFileSync("lib/price-impact.js", "utf8"), context);
const pi = context.self.AAP_PRICE_IMPACT;

// Cross-realm array helper: deepEqual on arrays returned by the module.
function arr(value) {
  return Array.isArray(value) ? [...value] : value;
}
function obj(value) {
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, v]));
}

// ---- Pricing entry builders -----------------------------------------------

function payPerEvent({ events = {}, margin = 20, startedAt = "2026-10-01T00:00:00Z" } = {}) {
  return {
    pricingModel: "PAY_PER_EVENT",
    apifyMarginPercentage: margin,
    startedAt,
    pricingPerEvent: { actorChargeEvents: events },
  };
}

function pricePerUnit({ price = 0.001, unit = "result", margin = 20, startedAt = "2026-10-01T00:00:00Z" } = {}) {
  return {
    pricingModel: "PRICE_PER_DATASET_ITEM",
    pricePerUnitUsd: price,
    unitName: unit,
    apifyMarginPercentage: margin,
    startedAt,
  };
}

function freeEntry(startedAt = "2026-10-01T00:00:00Z") {
  return { pricingModel: "FREE", startedAt };
}

// A primary event with tiered pricing (FREE tier + BRONZE).
function tieredEvent({ freePrice = 0.001, bronzePrice = 0.0008, title = "job", key = "default" } = {}) {
  return {
    [key]: {
      eventTitle: title,
      isPrimaryEvent: true,
      eventTieredPricingUsd: {
        FREE: { tieredEventPriceUsd: freePrice },
        BRONZE: { tieredEventPriceUsd: bronzePrice },
      },
    },
  };
}

// A primary event with a flat price.
function flatEvent({ price = 0.001, title = "job", key = "default" } = {}) {
  return {
    [key]: { eventTitle: title, isPrimaryEvent: true, eventPriceUsd: price },
  };
}

const TODAY = "2026-12-10";

// ---- Classification tests -------------------------------------------------

// Free Actor.
const free = freeEntry();
assert.equal(pi.classifyChange(null, free, TODAY).kind, "free");
assert.equal(pi.classifyChange(null, free, TODAY).label, "Free");

// Scheduled: startedAt in the future.
const future = payPerEvent({ startedAt: "2026-12-20T00:00:00Z" });
const sched = pi.classifyChange(null, future, TODAY);
assert.equal(sched.kind, "scheduled");
assert.match(sched.label, /Takes effect/);
assert.match(sched.label, /Dec/);

// Initial paid entry (no before).
const initial = payPerEvent({ events: flatEvent(), startedAt: "2026-10-01T00:00:00Z" });
const initResult = pi.classifyChange(null, initial, TODAY);
assert.equal(initResult.kind, "model-change");
assert.equal(initResult.beforeModel, null);
assert.equal(initResult.afterModel, "PAY_PER_EVENT");

// Model change: PAY_PER_EVENT → PRICE_PER_DATASET_ITEM.
const ppu1 = pricePerUnit({ price: 0.001, startedAt: "2026-11-01T00:00:00Z" });
const ppe1 = payPerEvent({ events: flatEvent({ price: 0.001 }), startedAt: "2026-10-01T00:00:00Z" });
assert.equal(pi.classifyChange(ppe1, ppu1, TODAY).kind, "model-change");
assert.equal(pi.classifyChange(ppe1, ppu1, TODAY).beforeModel, "PAY_PER_EVENT");
assert.equal(pi.classifyChange(ppe1, ppu1, TODAY).afterModel, "PRICE_PER_DATASET_ITEM");

// Margin-only change: same visible structure, only apifyMarginPercentage differs.
const ppuA = pricePerUnit({ price: 0.001, margin: 20, startedAt: "2026-10-01T00:00:00Z" });
const ppuB = pricePerUnit({ price: 0.001, margin: 25, startedAt: "2026-11-01T00:00:00Z" });
assert.equal(pi.classifyChange(ppuA, ppuB, TODAY).kind, "margin-only");
assert.equal(pi.classifyChange(ppuA, ppuB, TODAY).label, "Pricing settings edited");

// Margin-only on PAY_PER_EVENT.
const ppeA = payPerEvent({ events: tieredEvent({ freePrice: 0.001 }), margin: 20, startedAt: "2026-10-01T00:00:00Z" });
const ppeB = payPerEvent({ events: tieredEvent({ freePrice: 0.001 }), margin: 25, startedAt: "2026-11-01T00:00:00Z" });
assert.equal(pi.classifyChange(ppeA, ppeB, TODAY).kind, "margin-only");

// Price down ≥5%: PRICE_PER_DATASET_ITEM (0.001 → 0.0005 is −50%).
const ppuDown = pricePerUnit({ price: 0.0005, startedAt: "2026-11-01T00:00:00Z" });
const downResult = pi.classifyChange(ppuA, ppuDown, TODAY);
assert.equal(downResult.kind, "price-down");
assert.ok(Math.abs(downResult.ratio - (-0.5)) < 1e-9);
assert.deepEqual(obj(downResult.priceBefore), { unit: "result", priceUsd: 0.001 });
assert.deepEqual(obj(downResult.priceAfter), { unit: "result", priceUsd: 0.0005 });

// Price up ≥5%: PRICE_PER_DATASET_ITEM (0.001 → 0.0012 is +20%).
const ppuUp = pricePerUnit({ price: 0.0012, startedAt: "2026-11-01T00:00:00Z" });
assert.equal(pi.classifyChange(ppuA, ppuUp, TODAY).kind, "price-up");

// Price change < 5% is NOT price-up/down: 0.001 → 0.00104 (+4%).
const ppuSmall = pricePerUnit({ price: 0.00104, startedAt: "2026-11-01T00:00:00Z" });
assert.notEqual(pi.classifyChange(ppuA, ppuSmall, TODAY).kind, "price-up");
assert.notEqual(pi.classifyChange(ppuA, ppuSmall, TODAY).kind, "price-down");

// Price change ≥5% on the FREE tier of a tiered PAY_PER_EVENT event.
const ppeFreeTierBefore = payPerEvent({ events: tieredEvent({ freePrice: 0.001, bronzePrice: 0.0008 }), startedAt: "2026-10-01T00:00:00Z" });
const ppeFreeTierDown = payPerEvent({ events: tieredEvent({ freePrice: 0.0005, bronzePrice: 0.0004 }), startedAt: "2026-11-01T00:00:00Z" });
assert.equal(pi.classifyChange(ppeFreeTierBefore, ppeFreeTierDown, TODAY).kind, "price-down");

// Paid-tier-only: FREE tier price the same, BRONZE tier price changed.
const ppePaidOnly = payPerEvent({
  events: tieredEvent({ freePrice: 0.001, bronzePrice: 0.0004 }),
  startedAt: "2026-11-01T00:00:00Z",
});
const paidOnlyResult = pi.classifyChange(ppeFreeTierBefore, ppePaidOnly, TODAY);
assert.equal(paidOnlyResult.kind, "paid-tiers-only");
assert.equal(paidOnlyResult.label, "Paid-plan prices changed");

// Events edited: an event was added.
const ppeBase = payPerEvent({
  events: { start: { eventTitle: "start", isPrimaryEvent: true, eventPriceUsd: 0.0001 } },
  startedAt: "2026-10-01T00:00:00Z",
});
const ppeAdded = payPerEvent({
  events: {
    start: { eventTitle: "start", isPrimaryEvent: true, eventPriceUsd: 0.0001 },
    extra: { eventTitle: "extra", eventPriceUsd: 0.0002 },
  },
  startedAt: "2026-11-01T00:00:00Z",
});
assert.equal(pi.classifyChange(ppeBase, ppeAdded, TODAY).kind, "events-edited");
assert.equal(pi.classifyChange(ppeBase, ppeAdded, TODAY).label, "Events edited");

// Events removed.
const ppeRemoved = payPerEvent({
  events: { start: { eventTitle: "start", isPrimaryEvent: true, eventPriceUsd: 0.0001 } },
  startedAt: "2026-11-01T00:00:00Z",
});
assert.equal(pi.classifyChange(ppeAdded, ppeRemoved, TODAY).kind, "events-edited");

// Primary event renamed.
const ppeRenamed = payPerEvent({
  events: { start: { eventTitle: "job", isPrimaryEvent: true, eventPriceUsd: 0.0001 } },
  startedAt: "2026-11-01T00:00:00Z",
});
assert.equal(pi.classifyChange(ppeBase, ppeRenamed, TODAY).kind, "primary-renamed");
assert.equal(pi.classifyChange(ppeBase, ppeRenamed, TODAY).label, "Primary event renamed");

// classifyAll: sorts entries and pairs them consecutively.
const pricingInfos = [
  pricePerUnit({ price: 0.001, margin: 20, startedAt: "2026-09-01T00:00:00Z" }),
  pricePerUnit({ price: 0.0005, margin: 20, startedAt: "2026-11-01T00:00:00Z" }), // −50%
  pricePerUnit({ price: 0.0005, margin: 25, startedAt: "2026-12-01T00:00:00Z" }), // margin only
];
const classified = pi.classifyAll(pricingInfos, TODAY);
assert.equal(arr(classified).length, 3);
assert.equal(classified[0].kind, "model-change"); // first entry, no before
assert.equal(classified[0].startedAt, "2026-09-01T00:00:00Z");
assert.equal(classified[1].kind, "price-down");
assert.equal(classified[1].startedAt, "2026-11-01T00:00:00Z");
assert.equal(classified[2].kind, "margin-only");

// classifyAll with unsorted input produces the same result.
const shuffled = [pricingInfos[2], pricingInfos[0], pricingInfos[1]];
const classifiedShuffled = pi.classifyAll(shuffled, TODAY);
assert.equal(classifiedShuffled[1].kind, "price-down");

// classifyAll returns [] for empty or non-array input.
assert.equal(arr(pi.classifyAll([], TODAY)).length, 0);
assert.equal(arr(pi.classifyAll(null, TODAY)).length, 0);

// ---- flatRevenue / flatUsers / flatRuns -----------------------------------

const marginResp = {
  dailyProfitMarginStats: {
    "2026-11-28": { payingUsersUsd: { revenueUsd: 10 } },
    "2026-11-29": { payingUsersUsd: { revenueUsd: 12 } },
  },
};
const rev = pi.flatRevenue(marginResp);
assert.equal(rev["2026-11-28"], 10);
assert.equal(rev["2026-11-29"], 12);

// Multiple months merged.
const marginResp2 = {
  dailyProfitMarginStats: {
    "2026-12-01": { payingUsersUsd: { revenueUsd: 15 } },
  },
};
const revMerged = pi.flatRevenue([marginResp, marginResp2]);
assert.equal(revMerged["2026-11-28"], 10);
assert.equal(revMerged["2026-12-01"], 15);

const usersResp = {
  "2026-11-28": { payingUsers: 3, freeUsers: 7 },
  "2026-11-29": { payingUsers: 4, freeUsers: 6 },
};
const users = pi.flatUsers(usersResp);
assert.equal(users["2026-11-28"].paying, 3);
assert.equal(users["2026-11-29"].free, 6);

const runsResp = {
  dailyStats: {
    "2026-11-28": { TOTAL: 50 },
    "2026-11-29": { TOTAL: 55 },
  },
};
const runs = pi.flatRuns(runsResp);
assert.equal(runs["2026-11-28"], 50);
assert.equal(runs["2026-11-29"], 55);

// ---- windowSize -----------------------------------------------------------

function makeRevByDay(days, start) {
  // Build a revenue map with `days` calendar days starting from `start`.
  const result = {};
  const ms = Date.parse(start + "T00:00:00Z");
  for (let i = 0; i < days; i++) {
    const day = new Date(ms + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    result[day] = 5;
  }
  return result;
}

// 30 days before the change → N = min(28, daysSince=10, 30) = 10 (< MIN_WINDOW_DAYS=7, so OK when ≥7).
// daysSince=10, daysBeforeData=30, MAX=28 → N = 10. 10 ≥ 7 → not null.
const ws1 = pi.windowSize("2026-11-30", "2026-12-10", makeRevByDay(60, "2026-10-01"));
assert.equal(ws1, 10);

// Only 5 days since the change → N = 5 < 7 → null.
const ws2 = pi.windowSize("2026-12-05", "2026-12-10", makeRevByDay(30, "2026-11-05"));
assert.equal(ws2, null);

// Only 3 days of data before the change → N = 3 < 7 → null.
const ws3 = pi.windowSize("2026-11-04", "2026-12-10", makeRevByDay(10, "2026-11-01"));
assert.equal(ws3, null);

// Exactly 7 days of data before, 20 days since change → N = min(28, 20, 7) = 7 → not null.
const revForBoundary = makeRevByDay(7, "2026-10-24"); // 7 days ending 2026-10-30
const ws4 = pi.windowSize("2026-10-31", "2026-11-20", revForBoundary);
assert.equal(ws4, 7);

// Month boundary: data crosses Oct/Nov but window still computed correctly.
const octNovRev = { ...makeRevByDay(14, "2026-10-18"), ...makeRevByDay(14, "2026-11-01") };
const wsMonthEdge = pi.windowSize("2026-11-01", "2026-11-28", octNovRev);
assert.ok(wsMonthEdge !== null, "month-edge window should be computable");
assert.ok(wsMonthEdge >= 7);

// changeDate in the future → null.
assert.equal(pi.windowSize("2026-12-15", "2026-12-10", makeRevByDay(30, "2026-11-01")), null);

// ---- computeReadout -------------------------------------------------------

// Build daily data with a clear revenue drop after the change.
function buildData({ before, after, changeDate, nBefore = 10, nAfter = 10, runsPerDay = 30 }) {
  const revByDay = {};
  const runsByDay = {};
  const usersByDay = {};
  const changeMs = Date.parse(changeDate + "T00:00:00Z");
  const DAY = 24 * 60 * 60 * 1000;
  for (let i = nBefore; i >= 1; i--) {
    const day = new Date(changeMs - i * DAY).toISOString().slice(0, 10);
    revByDay[day] = before;
    runsByDay[day] = runsPerDay;
    usersByDay[day] = { paying: 3, free: 2 };
  }
  for (let i = 0; i < nAfter; i++) {
    const day = new Date(changeMs + i * DAY).toISOString().slice(0, 10);
    revByDay[day] = after;
    runsByDay[day] = runsPerDay;
    usersByDay[day] = { paying: 3, free: 2 };
  }
  return { revenueByDay: revByDay, runsByDay, usersByDay };
}

const changeDate = "2026-11-15";
const readoutToday = "2026-12-10"; // 25 days after change, 10 days before

// Guard passes: before avg ≥$1/day, ≥20 runs/day, spread < |Δrev|.
const dataOk = buildData({ before: 10, after: 5, changeDate, runsPerDay: 30 });
const readoutOk = pi.computeReadout({ startedAt: changeDate }, dataOk, null, readoutToday);
assert.equal(readoutOk.status, "ok");
assert.ok(Math.abs(readoutOk.beforeRevPerDay - 10) < 0.001);
assert.ok(Math.abs(readoutOk.afterRevPerDay - 5) < 0.001);
assert.ok(Math.abs(readoutOk.revChange - (-0.5)) < 0.001, "revChange should be −50%");
assert.equal(readoutOk.beforePayingUsers, 3, "paying users known");
assert.ok(readoutOk.revPerPayingBefore !== null);

// Control provided: other Actors' revenue was steady.
const controlData = buildData({ before: 20, after: 20, changeDate, runsPerDay: 50 });
const readoutWithCtrl = pi.computeReadout({ startedAt: changeDate }, dataOk, controlData, readoutToday);
assert.equal(readoutWithCtrl.status, "ok");
assert.ok(readoutWithCtrl.control !== null, "control should be populated");
assert.ok(Math.abs(readoutWithCtrl.control.change) < 0.01, "control should be near 0% change");

// Control excludes the Actor itself: control data has the Actor removed,
// so if Actor's revenue goes up but control is flat, the signal is Actor-specific.
const actorData = buildData({ before: 5, after: 15, changeDate, runsPerDay: 30 });
const controlExcluded = buildData({ before: 10, after: 10, changeDate, runsPerDay: 50 });
const readoutCtrl = pi.computeReadout({ startedAt: changeDate }, actorData, controlExcluded, readoutToday);
assert.equal(readoutCtrl.status, "ok");
assert.ok(readoutCtrl.control.change < 0.01, "control is flat (Actor was excluded)");

// Guard fails: too few runs/day.
const dataLowRuns = buildData({ before: 10, after: 5, changeDate, runsPerDay: 5 });
assert.equal(pi.computeReadout({ startedAt: changeDate }, dataLowRuns, null, readoutToday).status, "below-guard");

// Guard fails: too little revenue/day.
const dataLowRev = buildData({ before: 0.3, after: 0.1, changeDate, runsPerDay: 30 });
assert.equal(pi.computeReadout({ startedAt: changeDate }, dataLowRev, null, readoutToday).status, "below-guard");

// Guard fails: |Δrev| ≤ 1 std dev (before is noisy and after is similar).
// Before values alternate 5/15 (std dev ≈ 7), Δrev = 1 (10 → 11). Too noisy.
function buildNoisyData(changeDate, runsPerDay, nBefore = 10, nAfter = 10) {
  const revByDay = {};
  const runsByDay = {};
  const changeMs = Date.parse(changeDate + "T00:00:00Z");
  const DAY = 24 * 60 * 60 * 1000;
  for (let i = nBefore; i >= 1; i--) {
    const day = new Date(changeMs - i * DAY).toISOString().slice(0, 10);
    revByDay[day] = i % 2 === 0 ? 15 : 5; // alternating, std dev ≈7
    runsByDay[day] = runsPerDay;
  }
  for (let i = 0; i < nAfter; i++) {
    const day = new Date(changeMs + i * DAY).toISOString().slice(0, 10);
    revByDay[day] = 11; // mean before = 10, Δ = 1 < std dev ≈ 7
    runsByDay[day] = runsPerDay;
  }
  return { revenueByDay: revByDay, runsByDay, usersByDay: {} };
}
const dataNoisyGuard = buildNoisyData(changeDate, 30);
assert.equal(pi.computeReadout({ startedAt: changeDate }, dataNoisyGuard, null, readoutToday).status, "below-guard");

// Too soon: change date < 7 days ago.
const recentChange = "2026-12-05";
const dataRecent = buildData({ before: 10, after: 5, changeDate: recentChange, runsPerDay: 30 });
assert.equal(pi.computeReadout({ startedAt: recentChange }, dataRecent, null, readoutToday).status, "too-soon");

// Too soon: change < 7 days after available data starts.
// If we only have 3 days of before data, N = min(28, daysSince, 3) = 3 < 7.
const dataThin = buildData({ before: 10, after: 5, changeDate, nBefore: 3, nAfter: 20, runsPerDay: 30 });
assert.equal(pi.computeReadout({ startedAt: changeDate }, dataThin, null, readoutToday).status, "too-soon");

// No data: missing startedAt.
assert.equal(pi.computeReadout({ kind: "price-down" }, {}, null, readoutToday).status, "no-data");

// Free users shown when no paying users recorded.
const dataNoPayingUsers = buildData({ before: 10, after: 5, changeDate, runsPerDay: 30 });
// Zero paying users in every day.
Object.keys(dataNoPayingUsers.usersByDay).forEach((d) => {
  dataNoPayingUsers.usersByDay[d] = { paying: 0, free: 5 };
});
const readoutFreeUsers = pi.computeReadout({ startedAt: changeDate }, dataNoPayingUsers, null, readoutToday);
assert.equal(readoutFreeUsers.status, "ok");
assert.equal(readoutFreeUsers.beforePayingUsers, null, "no paying users → use free users instead");
assert.ok(readoutFreeUsers.beforeFreeUsers !== null);

// Window capped at MAX_WINDOW_DAYS=28 even if more data exists.
const dataBig = buildData({ before: 10, after: 5, changeDate: "2026-10-01", nBefore: 60, nAfter: 60, runsPerDay: 30 });
const readoutBig = pi.computeReadout({ startedAt: "2026-10-01" }, dataBig, null, "2026-12-10");
assert.ok(readoutBig.status === "ok" || readoutBig.status === "below-guard");
if (readoutBig.status === "ok") assert.equal(readoutBig.n, 28);

console.log("Price impact tests passed");

// compactPricingInfos keeps only what the classifier reads, and a trimmed
// history doesn't invent an "Initial pricing" row for its oldest entry.
{
  const entries = Array.from({ length: 16 }, (_, i) => ({
    pricingModel: "PRICE_PER_DATASET_ITEM",
    pricePerUnitUsd: 0.001 * (i + 1),
    unitName: "result",
    startedAt: `2026-0${1 + Math.floor(i / 4)}-${String(10 + (i % 4)).padStart(2, "0")}T00:00:00.000Z`,
    apifyMarginPercentage: 0.2,
    notifiedAboutChangeAt: "2026-01-01T00:00:00.000Z",
  }));
  const compact = pi.compactPricingInfos(entries);
  assert.equal(compact.length, 13, "keeps 12 changes plus a baseline");
  assert.equal(compact[0].baselineOnly, true, "oldest kept entry is a baseline");
  assert.equal(compact[1].apifyMarginPercentage, undefined, "drops fields the classifier ignores");
  const changes = pi.classifyAll(compact, "2026-12-12");
  assert.equal(changes.length, 12, "baseline isn't listed");
  assert.ok(changes.every((c) => c.label !== "Initial pricing"), "no false initial pricing row");
  assert.ok(changes.every((c) => c.price && c.price.unit === "result"), "each change carries its primary price");
  assert.equal(pi.compactPricingInfos(null), null);
  assert.equal(pi.compactPricingInfos([]), null);
}
console.log("Price impact compaction tests passed");
