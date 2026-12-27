const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync("lib/actor-dates.js", "utf8");

function setup({ saved = null, records = {}, delay = 0 } = {}) {
  const calls = { fetched: [], priorities: [], promoted: [], saves: [] };
  let scope = "token-a";
  let now = Date.parse("2026-12-27T12:00:00.000Z");
  const timers = new Map();
  let timerId = 0;
  const context = {
    self: {},
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    setTimeout: (fn) => {
      timers.set(++timerId, fn);
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    Promise,
    Object,
    Number,
    Array,
  };
  context.Date.parse = Date.parse;
  context.self.AAP_API = {
    authScope: () => scope,
    promote: (tag) => calls.promoted.push(tag),
    publicActorDetails: async (ref, options) => {
      calls.fetched.push(ref);
      calls.priorities.push(options.priority);
      if (delay) await new Promise((resolve) => setImmediate(resolve));
      if (!(ref in records)) {
        const error = new Error("not found");
        error.status = 404;
        throw error;
      }
      if (records[ref] instanceof Error) throw records[ref];
      return { data: { createdAt: records[ref] } };
    },
    pooled: async (items, fn, options) => {
      let done = 0;
      for (const [index, item] of items.entries()) {
        await fn(item, index, { priority: options.priority });
        options.onProgress?.(++done, items.length);
      }
      return [];
    },
  };
  context.self.AAP_CACHE = {
    getView: async () => (saved ? { hit: true, data: saved } : { hit: false }),
    setView: async (name, data, key) => {
      calls.saves.push({ name, key, data: JSON.parse(JSON.stringify(data)) });
      return true;
    },
  };
  vm.runInNewContext(source, context);
  return {
    dates: context.self.AAP_ACTOR_DATES,
    calls,
    flushSaves: () => {
      const pending = [...timers.values()];
      timers.clear();
      pending.forEach((fn) => fn());
    },
    setScope: (next) => {
      scope = next;
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

const actor = (id, extra = {}) => ({ id, username: "me", name: `actor-${id}`, ...extra });

(async () => {
  // Fetches only the Actors without a date, and records 404s as private.
  {
    const t = setup({ records: { "me/actor-a": "2026-01-01T00:00:00.000Z", "me/actor-b": "2026-02-01T00:00:00.000Z" } });
    t.dates.record("c", "2026-03-01T00:00:00.000Z");
    const progress = [];
    t.dates.subscribe(() => progress.push(t.dates.snapshot().done));
    await t.dates.ensure([actor("a"), actor("b"), actor("c"), actor("p"), actor("known", { createdAt: "2025-01-01T00:00:00.000Z" }), { id: "x" }]);
    assert.deepEqual(t.calls.fetched, ["me/actor-a", "me/actor-b", "me/actor-p"], "recorded, dated and unnamed Actors are skipped");
    const snap = t.dates.snapshot();
    assert.deepEqual({ ...snap.dates }, { a: "2026-01-01T00:00:00.000Z", b: "2026-02-01T00:00:00.000Z", c: "2026-03-01T00:00:00.000Z" });
    assert.equal(snap.loading, false);
    assert.ok(progress.includes(3), "progress is reported");

    // Saved once the writes settle, per account.
    t.flushSaves();
    assert.equal(t.calls.saves.length, 1);
    assert.equal(t.calls.saves[0].key, "token-a|personal");
    assert.equal(t.calls.saves[0].data.byId.p.c, null, "a private Actor is remembered");

    // Nothing is fetched again the same day; a private Actor is checked after a day.
    t.calls.fetched.length = 0;
    await t.dates.ensure([actor("a"), actor("b"), actor("p")]);
    assert.deepEqual(t.calls.fetched, []);
    t.advance(t.dates.RECHECK_MS + 1);
    await t.dates.ensure([actor("a"), actor("p")]);
    assert.deepEqual(t.calls.fetched, ["me/actor-p"], "only the private one is rechecked");
  }

  // Other failures are not stored, so the next load retries them.
  {
    const t = setup({ records: { "me/actor-a": new Error("network") } });
    await t.dates.ensure([actor("a")]);
    await t.dates.ensure([actor("a")]);
    assert.deepEqual(t.calls.fetched, ["me/actor-a", "me/actor-a"]);
  }

  // A saved copy is restored before anything is fetched.
  {
    const t = setup({ saved: { byId: { a: { c: "2026-05-05T00:00:00.000Z", t: 0 } } } });
    await t.dates.ensure([actor("a")]);
    assert.deepEqual(t.calls.fetched, []);
    assert.equal(t.dates.snapshot().dates.a, "2026-05-05T00:00:00.000Z");
  }

  // A date the portfolio records while an Actor waits in line skips its fetch.
  {
    const t = setup({ records: { "me/actor-a": "2026-01-01T00:00:00.000Z", "me/actor-b": "2026-02-02T00:00:00.000Z" }, delay: 1 });
    const load = t.dates.ensure([actor("a"), actor("b")]);
    await new Promise((resolve) => setImmediate(resolve));
    t.dates.record("b", "2026-02-02T00:00:00.000Z");
    await load;
    assert.deepEqual(t.calls.fetched, ["me/actor-a"]);
  }

  // A second call while loading shares the load and raises its priority.
  {
    const t = setup({ records: { "me/actor-a": "2026-01-01T00:00:00.000Z" }, delay: 1 });
    const first = t.dates.ensure([actor("a")]);
    await new Promise((resolve) => setImmediate(resolve));
    const second = t.dates.ensure([actor("a")], { priority: "foreground" });
    assert.equal(first, second);
    await first;
    assert.equal(t.calls.promoted.length, 1);
    assert.equal(t.calls.fetched.length, 1);
  }

  // Opening the picker mid-load moves every request still to start ahead.
  {
    const t = setup({ records: { "me/actor-a": "2026-01-01T00:00:00.000Z", "me/actor-b": "2026-01-02T00:00:00.000Z", "me/actor-c": "2026-01-03T00:00:00.000Z" }, delay: 1 });
    const load = t.dates.ensure([actor("a"), actor("b"), actor("c")]);
    await new Promise((resolve) => setImmediate(resolve));
    t.dates.ensure([actor("a")], { priority: "foreground" });
    await load;
    assert.deepEqual(t.calls.priorities, ["background", "foreground", "foreground"]);
  }

  // Another account starts empty.
  {
    const t = setup();
    t.dates.record("a", "2026-01-01T00:00:00.000Z");
    t.setScope("token-b");
    assert.deepEqual({ ...t.dates.snapshot().dates }, {});
    t.dates.record("z", "not a date");
    assert.deepEqual({ ...t.dates.snapshot().dates }, {}, "invalid dates are ignored");
  }

  console.log("actor-dates tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
