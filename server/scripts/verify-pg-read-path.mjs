// End-to-end proof that the read path is sourced from Postgres (not the JSON
// file) when SNITCH_STORE_DRIVER=pg, plus fail-closed behaviour when pg is down.
//
// The killer discriminator: create a real submission, then mutate its row in
// Postgres OUT OF BAND (a direct UPDATE the app never made) WITHOUT touching the
// JSON file. If a subsequent API read returns the pg-only value while the JSON
// file still holds the old one, the read came from pg — full stop. If reads
// still came from JSON, the API would echo the stale file value.
//
// Run against a server booted with SNITCH_STORE_DRIVER=pg and the same
// DATABASE_URL this script uses:
//   PORT=3037 SNITCH_STORE_DRIVER=pg DATABASE_URL=... SNITCH_DATA_DIR=/tmp/x node index.js &
//   BASE=http://localhost:3037 DATABASE_URL=... SNITCH_DATA_DIR=/tmp/x node scripts/verify-pg-read-path.mjs
//
// Safety: writes test data to DATABASE_URL. Refuses a non-local DATABASE_URL
// unless ALLOW_REMOTE_PG=1 — this is meant for the CI throwaway Postgres, never
// a shared/production database.

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';
import os from 'os';
import pg from 'pg';

const execFileAsync = promisify(execFile);
const serverDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = process.env.BASE || 'http://localhost:3037';
const DATA_DIR = process.env.SNITCH_DATA_DIR;
const DB_URL = process.env.DATABASE_URL;

if (!DB_URL) throw new Error('DATABASE_URL is required');
if (!DATA_DIR) throw new Error('SNITCH_DATA_DIR is required (the server data dir, to read the JSON file directly)');

const dbHost = (() => { try { return new URL(DB_URL).hostname; } catch { return ''; } })();
const isLocal = dbHost === 'localhost' || dbHost === '127.0.0.1' || dbHost === '::1';
if (!isLocal && process.env.ALLOW_REMOTE_PG !== '1') {
    throw new Error(`Refusing to run against non-local DATABASE_URL (${dbHost}) without ALLOW_REMOTE_PG=1 — this test writes data.`);
}

const canonicalize = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
};
const b64 = (buf) => Buffer.from(buf).toString('base64');
const j = async (res) => {
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new Error(`Non-JSON (${res.status}): ${text.slice(0, 200)}`); }
};
const authHeaders = (token) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
const readJsonSubmissionField = async (id, field) => {
    const db = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'platform-db.json'), 'utf8'));
    return (db.production?.submissions || []).find((s) => s.id === id)?.[field] ?? null;
};

const checks = [];
const assert = (name, cond, detail = '') => { checks.push({ name, ok: !!cond, detail }); };

// Creates a real, finalized production submission via the public API.
async function createSubmission() {
    const subtle = globalThis.crypto.subtle;
    const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKeyB64 = b64(await subtle.exportKey('spki', keys.publicKey));

    const phone_e164 = `+91${String(Date.now()).slice(-10)}`;
    const signup = await j(await fetch(`${BASE}/api/mobile/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone_e164, password: 'test-pass-123' }),
    }));
    const token = signup.token;
    if (!token) throw new Error('no token: ' + JSON.stringify(signup));

    const install = await j(await fetch(`${BASE}/api/mobile/capture/install`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ device_model: 'ios', os_version: 'ios 17', app_version: '1.0.0', public_key: publicKeyB64 }),
    }));
    const installId = install.install_id, deviceKeyId = install.device_key_id;

    const session = await j(await fetch(`${BASE}/api/mobile/capture/session`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ install_id: installId, location_lat: 19.076, location_lng: 72.8777 }),
    }));
    const sessionId = session.session_id, sessionNonce = session.session_nonce;
    await fetch(`${BASE}/api/mobile/capture/session/${sessionId}/start`, {
        method: 'POST', headers: authHeaders(token), body: '{}',
    });

    const mediaBytes = process.env.VERIFY_VIDEO_FILE
        ? await fs.readFile(process.env.VERIFY_VIDEO_FILE)
        : Buffer.from('test-bytes');
    const mediaHash = Buffer.from(await subtle.digest('SHA-256', mediaBytes)).toString('hex');
    const startTime = '2026-06-12T10:00:00.000Z', endTime = '2026-06-12T10:00:18.500Z';
    const sub = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({
            session_id: sessionId, install_id: installId, device_key_id: deviceKeyId,
            local_start_time: startTime, local_end_time: endTime,
            start_lat: 19.076, start_lng: 72.8777, end_lat: 19.0761, end_lng: 72.8778,
            media_hash: mediaHash, file_size: 1234, mime_type: 'video/mp4', file_name: 'cap.mp4',
            duration_seconds: 18.5,
        }),
    }));
    const submissionId = sub.submission_id;
    if (!submissionId) throw new Error('no submission_id: ' + JSON.stringify(sub));

    const fd = new FormData();
    fd.append('video', new Blob([mediaBytes], { type: 'video/mp4' }), 'cap.mp4');
    await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/upload`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd,
    });

    const signed = {
        installId, deviceKeyId, sessionId, sessionNonce,
        mediaSha256: mediaHash, localStartTime: startTime, localEndTime: endTime,
        durationSeconds: '18.5', startLat: '19.076', startLng: '72.8777', endLat: '19.0761', endLng: '72.8778',
    };
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(canonicalize(signed)));
    await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/finalize`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ media_hash: mediaHash, signature: b64(sig), signed_payload: signed }),
    });
    return { submissionId, token, mediaHash };
}

// Proves readPlatformData() FAILS (does not silently serve stale JSON) when pg
// is unreachable in pg mode — run in a child process with a bad DATABASE_URL
// and a temp data dir that DOES contain a valid JSON store (so a JSON fallback
// would succeed and be detectable).
async function proveFailClosed() {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pgread-failclosed-'));
    await fs.writeFile(
        path.join(tmp, 'platform-db.json'),
        JSON.stringify({ version: 6, production: { submissions: [{ id: 'seed', status: 'stored' }] } }),
        'utf8',
    );
    const probe = `
        import('./platformStore.js').then(async ({ readPlatformData }) => {
            try { const d = await readPlatformData(); console.log('NO_THROW:' + (d.production?.submissions?.length ?? -1)); process.exit(0); }
            catch (e) { console.log('THREW:' + String(e.message).slice(0, 60)); process.exit(3); }
        }).catch((e) => { console.log('IMPORT_ERR:' + e.message); process.exit(4); });
    `;
    try {
        await execFileAsync('node', ['--input-type=module', '-e', probe], {
            cwd: serverDir,
            env: {
                ...process.env,
                SNITCH_STORE_DRIVER: 'pg',
                DATABASE_URL: 'postgresql://user:pass@127.0.0.1:1/nope',
                SNITCH_DATA_DIR: tmp,
            },
        });
        return { threw: false, out: 'exited 0 (NO throw — served stale JSON, fail-closed BROKEN)' };
    } catch (err) {
        // Non-zero exit is expected: exit 3 == threw (correct, fail-closed).
        const out = `${err.stdout || ''}`.trim();
        return { threw: err.code === 3 && out.startsWith('THREW'), out: `exit ${err.code}: ${out}` };
    } finally {
        await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
}

async function main() {
    const client = new pg.Client({ connectionString: DB_URL });
    await client.connect();
    try {
        // ── 1. Reads come from pg, not the JSON file ──
        // Discriminate on media_sha256 (echoed by /status as `media_hash`): it is
        // the custody anchor, set once at finalize and NEVER rewritten by the
        // pipeline — so quick-id/advanced processing can't race the sentinel the
        // way a mutable field like `status` could.
        const { submissionId, token, mediaHash } = await createSubmission();
        const jsonHashBefore = await readJsonSubmissionField(submissionId, 'media_sha256');
        assert('direct pg write did not project the submission into JSON', jsonHashBefore === null, `json=${jsonHashBefore}`);

        const sentinel = `PGREAD_${Date.now()}`;
        const upd = await client.query('UPDATE submissions SET media_sha256 = $1 WHERE id = $2', [sentinel, submissionId]);
        assert('out-of-band pg UPDATE touched exactly the row', upd.rowCount === 1, `rowCount=${upd.rowCount}`);

        const t0 = Date.now();
        const statusRes = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/status`, {
            headers: authHeaders(token),
        }));
        const readMs = Date.now() - t0;

        assert('API read reflects the pg-only value (reads FROM pg)', statusRes.media_hash === sentinel, `api=${statusRes.media_hash} expected=${sentinel}`);
        const jsonHashAfter = await readJsonSubmissionField(submissionId, 'media_sha256');
        assert('JSON file still has no direct-pg submission (read did NOT hydrate/diff JSON)', jsonHashAfter === null, `json=${jsonHashAfter}`);

        // ── 2. Fail-closed: pg down => read errors, never stale JSON ──
        const fc = await proveFailClosed();
        assert('pg unreachable => readPlatformData THROWS (fail-closed, no JSON fallback)', fc.threw, fc.out);

        console.log(`\n(info) status read round-trip: ${readMs}ms (RTT-bound; small when co-located with pg)\n`);
    } finally {
        await client.end().catch(() => {});
    }

    let allOk = true;
    for (const c of checks) { console.log(`${c.ok ? '✓' : '✗ FAIL'} ${c.name}${c.detail ? `  [${c.detail}]` : ''}`); if (!c.ok) allOk = false; }
    console.log(allOk ? '\n✅ PG READ PATH — ALL CHECKS PASSED' : '\n❌ SOME CHECKS FAILED');
    process.exit(allOk ? 0 : 1);
}

main().catch((e) => { console.error('ERROR', e); process.exit(2); });
