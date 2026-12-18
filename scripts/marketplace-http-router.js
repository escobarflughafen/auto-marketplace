'use strict';

// A small router for the dashboard server: routes are tried in the order they were added
// (the first that matches answers), the way the server's chain of `if` blocks did.
//
//   const router = createRouter();
//   router.get('/api/summary', async ({ response }) => { ... });
//   router.on(['GET', 'POST'], '/api/saved-queries/yaml', handler);
//   router.patch(/^\/api\/saved-queries\/([^/]+)$/, async ({ match }) => { ... match[1] ... });
//   router.use(async (ctx) => handledElsewhere(ctx));   // a mounted API: true when it answered
//   if (!(await router.handle(ctx))) notFound();
//
// A path is a string (the whole path), a RegExp (its match is passed as ctx.match), or a
// function of the path (true or a match-like value). A route whose path matches but whose
// method does not is skipped, so a later route (or the 404) answers; there is no 405.
// A route's handler answers the request: it is not asked whether it did.

const ANY = '*';

function pathMatcher(path) {
  if (typeof path === 'string') return (pathname) => (pathname === path ? [pathname] : null);
  if (path instanceof RegExp) return (pathname) => pathname.match(path);
  if (typeof path === 'function') {
    return (pathname) => {
      const result = path(pathname);
      if (!result) return null;
      return Array.isArray(result) ? result : [pathname];
    };
  }
  throw new TypeError('A route path is a string, a RegExp or a function.');
}

function methodSet(methods) {
  if (methods === ANY) return null;
  const list = (Array.isArray(methods) ? methods : [methods]).map((method) => String(method).toUpperCase());
  if (!list.length) throw new TypeError('A route needs at least one method.');
  return new Set(list);
}

function createRouter() {
  const entries = [];

  function on(methods, path, handler) {
    if (typeof handler !== 'function') throw new TypeError('A route needs a handler.');
    entries.push({ kind: 'route', methods: methodSet(methods), match: pathMatcher(path), handler, path });
    return router;
  }

  // a mounted handler: it decides for itself, and returns true when it answered
  function use(handler) {
    if (typeof handler !== 'function') throw new TypeError('use() needs a handler.');
    entries.push({ kind: 'mount', handler });
    return router;
  }

  // ctx: { request, response, requestUrl, ... }; -> true when something answered
  async function handle(ctx) {
    const pathname = ctx.requestUrl.pathname;
    const method = String(ctx.request.method || 'GET').toUpperCase();
    for (const entry of entries) {
      if (entry.kind === 'mount') {
        if (await entry.handler(ctx)) return true;
        continue;
      }
      if (entry.methods && !entry.methods.has(method)) continue;
      const match = entry.match(pathname);
      if (!match) continue;
      await entry.handler({ ...ctx, match });
      return true;
    }
    return false;
  }

  // the routes, for tests and a listing of what the server answers
  function routes() {
    return entries
      .filter((entry) => entry.kind === 'route')
      .map((entry) => ({ methods: entry.methods ? [...entry.methods] : [ANY], path: String(entry.path) }));
  }

  const router = {
    on,
    use,
    handle,
    routes,
    get: (path, handler) => on('GET', path, handler),
    post: (path, handler) => on('POST', path, handler),
    put: (path, handler) => on('PUT', path, handler),
    patch: (path, handler) => on('PATCH', path, handler),
    delete: (path, handler) => on('DELETE', path, handler),
    any: (path, handler) => on(ANY, path, handler),
  };
  return router;
}

module.exports = { createRouter, ANY };
