/* Creation dates of the signed-in account's Actors, for the picker's
   "Newest 5 / 10 / 15". A date only comes with an Actor's public record, one
   request per Actor, so every record any feature already fetched is reused:
   the portfolio records each date it sees, and the picker fetches only what is
   still missing, in the background from page load. Dates are saved per
   account; a date never changes, so later visits fetch only new Actors.
   Actors without a public record (private ones) are checked again after a
   day. */
(function () {
  const CACHE_NAME = "actor-created-v1";
  const RECHECK_MS = 24 * 60 * 60 * 1000;
  const SAVE_DELAY_MS = 1500;

  let runs = 0;
  let store = fresh(null);
  const listeners = new Set();

  function fresh(scope) {
    return { scope, byId: {}, restore: null, load: null, tag: null, priority: "background", done: 0, total: 0, saveTimer: null, run: ++runs };
  }

  function currentScope() {
    const auth = self.AAP_API?.authScope?.() || "anonymous";
    const organization = self.AAP_CONTEXT?.organizationKey?.() || "personal";
    return `${auth}|${organization}`;
  }

  // Another account's dates mean nothing here.
  function active() {
    const scope = currentScope();
    if (store.scope !== scope) {
      clearTimeout(store.saveTimer);
      store = fresh(scope);
    }
    return store;
  }

  function notify() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // One broken listener must not stop the others.
      }
    }
  }

  function validDate(value) {
    return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
  }

  function scheduleSave(state) {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      if (state !== store) return;
      self.AAP_CACHE?.setView?.(CACHE_NAME, { byId: state.byId }, state.scope)?.catch?.(() => {});
    }, SAVE_DELAY_MS);
  }

  function restore(state = active()) {
    if (!state.restore) {
      state.restore = Promise.resolve(self.AAP_CACHE?.getView?.(CACHE_NAME, Infinity, state.scope))
        .catch(() => null)
        .then((saved) => {
          const byId = saved?.hit && saved.data?.byId && typeof saved.data.byId === "object" ? saved.data.byId : {};
          // Dates recorded while the saved copy was being read win.
          state.byId = { ...byId, ...state.byId };
          if (state === store) notify();
        });
    }
    return state.restore;
  }

  // A date seen in any public Actor record. A record without a date (or a
  // 404) is stored as null, so it is not asked again until the recheck.
  function record(actorId, createdAt) {
    if (!actorId) return;
    const state = active();
    const date = validDate(createdAt);
    const existing = state.byId[actorId];
    if (existing?.c && existing.c === date) return;
    state.byId[actorId] = { c: date, t: Date.now() };
    scheduleSave(state);
    notify();
  }

  function needs(state, actor, now = Date.now()) {
    if (!actor?.id || actor.createdAt) return false;
    const entry = state.byId[actor.id];
    return !entry || (!entry.c && now - (Number(entry.t) || 0) >= RECHECK_MS);
  }

  // Fetches the dates these Actors still lack, in the order given. A later
  // call while one runs only raises its priority, for the requests already
  // queued and for every one still to start; the owned list is the same for
  // both calls.
  function ensure(actors, { priority = "background" } = {}) {
    const state = active();
    if (priority === "foreground") state.priority = "foreground";
    if (state.load) {
      if (priority === "foreground" && state.tag) self.AAP_API?.promote?.(state.tag);
      return state.load;
    }
    const api = self.AAP_API;
    if (!api?.publicActorDetails || !api?.pooled) return Promise.resolve();
    const list = (Array.isArray(actors) ? actors : []).filter((actor) => actor?.username && actor?.name);
    state.load = (async () => {
      await restore(state);
      if (state !== store) return;
      const targets = list.filter((actor) => needs(state, actor));
      if (!targets.length) return;
      const tag = `actor-dates-${state.run}`;
      state.tag = tag;
      state.done = 0;
      state.total = targets.length;
      notify();
      await api.pooled(targets, async (actor) => {
        // The portfolio may have fetched this one while it waited in line.
        if (state !== store || !needs(state, actor)) return true;
        try {
          const response = await api.publicActorDetails(`${actor.username}/${actor.name}`, {
            priority: state.priority,
            cacheMode: "no-store",
            tag,
          });
          const data = response?.data && typeof response.data === "object" ? response.data : response;
          if (state === store) record(actor.id, data?.createdAt);
        } catch (error) {
          // No public record: a private Actor. Other failures retry next time.
          if (error?.status === 404 && state === store) record(actor.id, null);
        }
        return true;
      }, {
        priority: state.priority,
        onProgress: (done) => {
          if (state !== store) return;
          state.done = done;
          notify();
        },
      });
    })().finally(() => {
      state.load = null;
      state.tag = null;
      state.done = 0;
      state.total = 0;
      if (state === store) notify();
    });
    return state.load;
  }

  // { [actorId]: ISO date } for the current account, plus load progress.
  function snapshot() {
    const state = active();
    const dates = {};
    for (const [id, entry] of Object.entries(state.byId)) if (entry?.c) dates[id] = entry.c;
    return { dates, loading: Boolean(state.load), done: state.done, total: state.total };
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  self.AAP_ACTOR_DATES = { record, restore: () => restore(), ensure, snapshot, subscribe, RECHECK_MS };
})();
