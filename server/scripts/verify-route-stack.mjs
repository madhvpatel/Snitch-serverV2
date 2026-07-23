// Characterization gate for the index.js modularization (docs/backend-modularization-plan.md).
// Snapshots the HTTP surface so any extraction that drops a route, changes a
// path/method, or reorders the global middleware chain fails LOUD.
//
// Two independent signatures (per the plan's Step 0):
//   1. routes      — sorted, FLATTENED "METHOD /path" across nested routers.
//                    Sorted + flattened on purpose: it survives Phase G moving
//                    routes into express.Router() (which nests app._router.stack)
//                    and it does not care about registration order (our paths
//                    are distinct, so express match order is irrelevant).
//   2. middleware  — the ordered names of the GLOBAL app.use() chain. Excludes
//                    'router' layers, so mounting sub-routers in Phase G does
//                    not perturb it. This is the "middleware ordering unchanged"
//                    brief constraint, enforced.
//
//   node scripts/verify-route-stack.mjs           # compare against baseline (exit 1 on drift)
//   node scripts/verify-route-stack.mjs --update  # (re)write the baseline
//
// Importing index.js is side-effect-safe: listen/worker/keep-warm are all behind
// the isMainModule guard, so this registers routes without starting a server.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { app } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BASELINE = path.join(here, 'route-stack.baseline.json');

// Reconstruct a router's mount prefix from its layer.regexp. No nested routers
// exist yet (Phase G introduces the first ones); when they land, the snapshot
// must still match — if this reconstruction is wrong, that step goes red and we
// fix it there. That IS the incremental gate doing its job.
const mountPrefix = (layer) => {
    if (layer.regexp?.fast_slash) return '';
    const src = layer.regexp?.toString() ?? '';
    // Express encodes app.use('/foo', r) as /^\/foo\/?(?=\/|$)/i
    const m = src.match(/^\/\^\\\/(.*?)\\\/\?\(\?=\\\/\|\$\)\/i?$/);
    return m ? '/' + m[1].replace(/\\\//g, '/') : '';
};

const collectRoutes = (stack, prefix = '') => {
    const out = [];
    for (const layer of stack) {
        if (layer.route) {
            const p = prefix + layer.route.path;
            for (const method of Object.keys(layer.route.methods)) {
                if (layer.route.methods[method]) out.push(`${method.toUpperCase()} ${p}`);
            }
        } else if (layer.name === 'router' && layer.handle?.stack) {
            out.push(...collectRoutes(layer.handle.stack, prefix + mountPrefix(layer)));
        }
    }
    return out;
};

// Global middleware chain: top-level layers that are neither routes nor mounted
// routers, in registration order.
const collectMiddleware = (stack) =>
    stack
        .filter((layer) => !layer.route && layer.name !== 'router' && layer.name !== 'bound dispatch')
        .map((layer) => layer.name || '<anon>');

const stack = app._router?.stack ?? app.router?.stack ?? [];
const snapshot = {
    routes: [...new Set(collectRoutes(stack))].sort(),
    middleware: collectMiddleware(stack),
};

const updating = process.argv.includes('--update');
if (updating || !fs.existsSync(BASELINE)) {
    fs.writeFileSync(BASELINE, JSON.stringify(snapshot, null, 2) + '\n');
    console.log(`baseline ${updating ? 'updated' : 'written'}: ${snapshot.routes.length} routes, ${snapshot.middleware.length} global middleware`);
    console.log('middleware order:', snapshot.middleware.join(' → '));
    process.exit(0);
}

const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
const diff = (label, before, after) => {
    const removed = before.filter((x) => !after.includes(x));
    const added = after.filter((x) => !before.includes(x));
    if (removed.length || added.length) {
        console.error(`FAIL ${label}:`);
        removed.forEach((x) => console.error(`   - ${x}`));
        added.forEach((x) => console.error(`   + ${x}`));
        return 1;
    }
    console.log(`ok   ${label} (${after.length})`);
    return 0;
};

let failures = 0;
failures += diff('routes', baseline.routes, snapshot.routes);
// Middleware must match in ORDER, so compare the joined sequences.
if (baseline.middleware.join('|') !== snapshot.middleware.join('|')) {
    console.error('FAIL middleware order:');
    console.error(`   baseline: ${baseline.middleware.join(' → ')}`);
    console.error(`   current:  ${snapshot.middleware.join(' → ')}`);
    failures += 1;
} else {
    console.log(`ok   middleware order (${snapshot.middleware.length})`);
}

console.log(failures ? '\nRoute stack DRIFTED.' : '\nRoute stack intact.');
process.exit(failures ? 1 : 0);
