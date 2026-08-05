// THROWAWAY — routes-phase structural gate. Delete before final commit.
// Imports { app } from index.js (no side effects: listen/DB are behind
// isMainModule). Walks app._router.stack (Express 4), recursing into mounted
// routers, and prints the flattened {METHOD path} set + app-level middleware
// order. Routers use ABSOLUTE paths mounted via app.use(router) (no prefix),
// so nested route paths need no regexp decoding. Compare baseline vs post with
// `diff`; a byte-identical route set == behavior-identical routing.
import { app } from '../index.js';

function collectRoutes(stack, out) {
  for (const layer of stack) {
    if (layer.route) {
      const methods = Object.keys(layer.route.methods || {}).filter((m) => layer.route.methods[m]);
      for (const m of methods) out.push(`${m.toUpperCase()} ${layer.route.path}`);
    } else if (layer.name === 'router' && layer.handle && Array.isArray(layer.handle.stack)) {
      collectRoutes(layer.handle.stack, out); // absolute paths — no prefix
    }
  }
}

const routes = [];
collectRoutes(app._router.stack, routes);
routes.sort();

// app-level middleware order (non-route, non-mounted-router layers, in order)
const mw = app._router.stack
  .filter((l) => !l.route && l.name !== 'router')
  .map((l) => l.name || '<anon>');

console.log('== ROUTES (%d) ==', routes.length);
for (const r of routes) console.log(r);
console.log('== APP-MIDDLEWARE-ORDER (%d) ==', mw.length);
console.log(mw.join(' -> '));
