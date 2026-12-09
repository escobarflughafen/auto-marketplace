'use strict';

// Modular task lifecycle hook registry.
//
// Keeps secondary workflows (sold/recheck tracking, price-drop alerts, tagging,
// enrichment, notifications) decoupled from core task ingestion & scheduling.
// Every hook invocation is fail-isolated: a hook error is logged and never
// breaks task lease commits or listing projections.

const HOOK_EVENTS = Object.freeze([
  'afterCollectBatch',
  'afterListingResolved',
  'afterListingResolveFailed',
  'beforeResolveQuerySchedule',
]);

function createTaskHookRegistry({ logger = console } = {}) {
  const hooks = [];

  function register(hook) {
    if (!hook || typeof hook !== 'object') {
      throw new Error('Task hook must be an object.');
    }
    const name = String(hook.name || '').trim();
    if (!name) {
      throw new Error('Task hook requires a non-empty name.');
    }
    if (hooks.some((entry) => entry.name === name)) {
      throw new Error(`Duplicate task hook name: ${name}`);
    }
    const entry = { name };
    for (const eventName of HOOK_EVENTS) {
      if (typeof hook[eventName] === 'function') {
        entry[eventName] = hook[eventName];
      }
    }
    hooks.push(entry);
    return function unregister() {
      const idx = hooks.indexOf(entry);
      if (idx >= 0) hooks.splice(idx, 1);
    };
  }

  function list() {
    return hooks.map((entry) => ({
      name: entry.name,
      events: HOOK_EVENTS.filter((eventName) => typeof entry[eventName] === 'function'),
    }));
  }

  // Runs all hooks listening to eventName sequentially, isolating errors.
  async function run(eventName, context = {}) {
    if (!HOOK_EVENTS.includes(eventName)) {
      throw new Error(`Unknown task hook event: ${eventName}`);
    }
    const results = [];
    for (const entry of hooks) {
      const fn = entry[eventName];
      if (typeof fn !== 'function') continue;
      try {
        const value = await fn(context);
        results.push({ name: entry.name, ok: true, value });
      } catch (error) {
        const message = error?.message || String(error);
        try {
          logger?.warn?.(`[task-hooks] ${entry.name}.${eventName} failed: ${message}`);
        } catch {}
        results.push({ name: entry.name, ok: false, error: message });
      }
    }
    return results;
  }

  // Pipeline variant (used by beforeResolveQuerySchedule): each hook may return
  // a plain object of overrides that merges into the running state.
  async function pipe(eventName, initialState = {}, context = {}) {
    if (!HOOK_EVENTS.includes(eventName)) {
      throw new Error(`Unknown task hook event: ${eventName}`);
    }
    let state = { ...initialState };
    for (const entry of hooks) {
      const fn = entry[eventName];
      if (typeof fn !== 'function') continue;
      try {
        const patch = await fn({ ...context, state });
        if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
          state = { ...state, ...patch };
        }
      } catch (error) {
        const message = error?.message || String(error);
        try {
          logger?.warn?.(`[task-hooks] ${entry.name}.${eventName} failed: ${message}`);
        } catch {}
      }
    }
    return state;
  }

  return {
    register,
    list,
    run,
    pipe,
  };
}

module.exports = {
  HOOK_EVENTS,
  createTaskHookRegistry,
};
