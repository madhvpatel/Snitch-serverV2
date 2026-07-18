// Proves a throwing async route does NOT crash the process — the fix for the
// read path being able to throw (SNITCH_STORE_DRIVER=pg, fail-closed reads).
//
// Two fault-injection routes (registered only when ENABLE_THROW_TEST=1):
//   /__throwtest      — wrapped in asyncRoute  → must return a clean 500
//   /__throwtest-raw  — NOT wrapped            → no response, but the
//                       process-level unhandledRejection guard must keep the
//                       server alive (this is the catastrophe the guard prevents)
//
// After each, /health must still answer 200 — the whole point: fail-closed
// means "fail that request", never "take the server down for everyone".
//
//   PORT=3067 ENABLE_THROW_TEST=1 SNITCH_STORE_DRIVER=json SNITCH_DATA_DIR=/tmp/x node index.js &
//   BASE=http://localhost:3067 node scripts/verify-read-resilience.mjs

const BASE = process.env.BASE || 'http://localhost:3067';

const checks = [];
const assert = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); };

const health = async () => {
    try {
        const r = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(5000) });
        return r.status;
    } catch { return 0; }
};

async function main() {
    // Sanity: server alive before we start throwing.
    assert('server healthy at start', (await health()) === 200);

    // 1. Wrapped throwing route → clean 500, process survives.
    let wrappedStatus = 0;
    try {
        const r = await fetch(`${BASE}/__throwtest`, { signal: AbortSignal.timeout(5000) });
        wrappedStatus = r.status;
    } catch (e) { wrappedStatus = `threw:${e.name}`; }
    assert('wrapped throwing route → 500 (asyncRoute)', wrappedStatus === 500, `got ${wrappedStatus}`);
    assert('process alive after wrapped throw', (await health()) === 200);

    // 2. UNWRAPPED throwing route → no clean response (we abort), but the
    //    unhandledRejection guard must keep the process alive.
    let rawOutcome = 'responded';
    try {
        await fetch(`${BASE}/__throwtest-raw`, { signal: AbortSignal.timeout(2500) });
    } catch (e) { rawOutcome = `no-response:${e.name}`; }
    // Either outcome (aborted, or some response) is fine for the raw route; the
    // ONLY thing that matters is the process didn't die.
    assert('process ALIVE after UNWRAPPED throw (guard prevents crash)', (await health()) === 200, `raw=${rawOutcome}`);

    // 3. Server still serves a normal request afterwards.
    assert('normal endpoint still works after both throws', (await health()) === 200);

    let allOk = true;
    for (const c of checks) { console.log(`${c.ok ? '✓' : '✗ FAIL'} ${c.name}${c.detail ? `  [${c.detail}]` : ''}`); if (!c.ok) allOk = false; }
    console.log(allOk ? '\n✅ READ RESILIENCE — throwing routes never crash the process' : '\n❌ RESILIENCE CHECK FAILED');
    process.exit(allOk ? 0 : 1);
}

main().catch((e) => { console.error('ERROR', e); process.exit(2); });
