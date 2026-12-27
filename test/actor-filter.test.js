const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const context = { self: {} };
vm.runInNewContext(fs.readFileSync("lib/actor-filter.js", "utf8"), context);
const model = context.self.AAP_ACTOR_FILTER;
const plain = (value) => JSON.parse(JSON.stringify(value));

// Apify's owned-Actor list in any of its wrappers; deduplicated, ids required.
const owned = model.normalize({
  items: [
    { _id: "b", name: "2gis-reviews-scraper", title: "2GIS Reviews Scraper", username: "getascraper" },
    { _id: "a", name: "17zwd-wholesale", title: "17ZWD Wholesale Fashion Scraper", username: "getascraper" },
    { _id: "a", name: "duplicate" },
    { name: "no-id" },
    { id: "c", name: "plain-name" },
  ],
});
assert.deepEqual(plain(owned.map((actor) => actor.id)), ["b", "a", "c"]);
assert.equal(owned[2].title, "plain-name", "the name stands in for a missing title");
assert.deepEqual(plain(model.normalize(null)), []);
assert.deepEqual(plain(model.normalize([{ actorId: "x", title: "From catalog" }]).map((actor) => actor.id)), ["x"]);

// The catalog adds Actors the owned list lacks, and only fills gaps.
const merged = model.merge(owned, model.normalize([{ id: "a", title: "Catalog title" }, { id: "gone", title: "Deleted Actor" }]));
assert.equal(merged.find((actor) => actor.id === "a").title, "17ZWD Wholesale Fashion Scraper", "owned titles win");
assert.equal(merged.find((actor) => actor.id === "gone").title, "Deleted Actor");
assert.equal(merged.length, 4);

// username/name, as the second line of Apify's picker.
assert.equal(model.slug(owned[0]), "getascraper/2gis-reviews-scraper");
assert.equal(model.slug({ name: "solo" }), "solo");
assert.equal(model.slug({ name: "" }), "");

// Search matches title or slug, any case, every word in any order.
assert.equal(model.matches(owned[0], ""), true);
assert.equal(model.matches(owned[0], "2gis"), true);
assert.equal(model.matches(owned[0], "REVIEWS gis"), true);
assert.equal(model.matches(owned[0], "getascraper/2gis"), true);
assert.equal(model.matches(owned[0], "fashion"), false);

// Plain alphabetical order like Apify's picker; chosen Actors first when the list opens.
assert.deepEqual(plain(model.order(owned).map((actor) => actor.id)), ["a", "b", "c"], "17ZWD before 2GIS, as in Apify's own picker");
assert.deepEqual(plain(model.order(owned, ["c"]).map((actor) => actor.id)), ["c", "a", "b"]);

// Selections compare as sets.
assert.deepEqual(plain(model.normalizeIds(["b", "a", "b", "", null])), ["a", "b"]);
assert.equal(model.sameIds(["a", "b"], ["b", "a"]), true);
assert.equal(model.sameIds([], ["a"]), false);

// The button label.
assert.equal(model.summary([], owned), "All Actors");
assert.equal(model.summary(["b"], owned), "2GIS Reviews Scraper");
assert.equal(model.summary(["unknown"], owned), "1 Actor");
assert.equal(model.summary(["a", "b", "a"], owned), "2 Actors");

// Newest Actors: creation dates come from the list or are filled in later.
const many = model.normalize(Array.from({ length: 18 }, (_, index) => ({
  _id: `n${String(index).padStart(2, "0")}`,
  name: `actor-${index}`,
  title: `Actor ${index}`,
  username: "me",
  // n17 is the newest; n00 and n01 have no date.
  createdAt: index < 2 ? undefined : new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
})));
assert.equal(many[0].createdAt, null, "a missing date is null");
assert.equal(model.normalize([{ _id: "x", createdAt: "not a date" }])[0].createdAt, null);
assert.deepEqual(plain(model.newestSizes(many)), [5, 10, 15], "16 dated Actors allow every size");
assert.deepEqual(plain(model.newestIds(many, 5)), ["n13", "n14", "n15", "n16", "n17"]);
assert.equal(model.newestActors(many, 5)[0].id, "n17", "newest first");
assert.equal(model.newestIds(many, 15).includes("n00"), false, "undated Actors never count");

// A size that would take every dated Actor isn't offered.
assert.deepEqual(plain(model.newestSizes(many.slice(0, 12))), [5], "10 dated Actors: only 5");
assert.deepEqual(plain(model.newestSizes(many.slice(0, 7))), [], "5 dated Actors: nothing to narrow");

// Dates filled in from the public records, keeping known ones.
const undated = model.normalize([{ _id: "p" }, { _id: "q", createdAt: "2026-05-01T00:00:00.000Z" }]);
const filled = model.withCreatedAt(undated, { p: "2026-06-01T00:00:00.000Z", q: "2020-01-01T00:00:00.000Z" });
assert.equal(filled[0].createdAt, "2026-06-01T00:00:00.000Z");
assert.equal(filled[1].createdAt, "2026-05-01T00:00:00.000Z", "a known date wins");
assert.equal(model.withCreatedAt(undated, { p: "bad" })[0].createdAt, null);
assert.equal(model.merge(model.normalize([{ _id: "m" }]), model.normalize([{ _id: "m", createdAt: "2026-02-02T00:00:00.000Z" }]))[0].createdAt, "2026-02-02T00:00:00.000Z");

// A selection that equals a pick is named after it; any other stays a count.
const newestFive = model.newestIds(many, 5);
assert.equal(model.newestSize(newestFive, many), 5);
assert.equal(model.newestSize([...newestFive].reverse(), many), 5, "order doesn't matter");
assert.equal(model.newestSize(newestFive.slice(1), many), null);
assert.equal(model.newestSize([], many), null);
assert.equal(model.summary(newestFive, many), "Newest 5 Actors");
assert.equal(model.summary(model.newestIds(many, 10), many), "Newest 10 Actors");
assert.equal(model.summary(["n13", "n14"], many), "2 Actors");
// Once a newer Actor exists, the old pick is just five Actors.
const withNewer = [...many, ...model.normalize([{ _id: "z", title: "Brand new", createdAt: "2026-12-20T00:00:00.000Z" }])];
assert.equal(model.summary(newestFive, withNewer), "5 Actors");

console.log("actor-filter tests passed");
