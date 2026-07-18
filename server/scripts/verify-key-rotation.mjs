// End-to-end verification of the write-once device-key policy (IDV-1).
//
// Proves: first key binds; same key is a no-op; a DIFFERENT key does NOT
// replace the active one but lands as a pending rotation (409); the active key
// only changes through the admin approval endpoint; old keys are retired,
// never deleted. Run against a throwaway-store server, same as
// verify-v2-capture.mjs:
//
//   PORT=3017 SNITCH_DATA_DIR=/tmp/x node index.js &
//   BASE=http://localhost:3017 node scripts/verify-key-rotation.mjs

const BASE = process.env.BASE || 'http://localhost:3017';
const DEMO_PASSWORD = process.env.SNITCH_DEMO_PASSWORD || 'snitch-demo-2026';

const b64 = (buf) => Buffer.from(buf).toString('base64');
const j = async (res) => {
    const text = await res.text();
    try { return { status: res.status, body: JSON.parse(text) }; } catch {
        throw new Error(`Non-JSON (${res.status}): ${text.slice(0, 200)}`);
    }
};
const authHeaders = (token) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });

const makeKeyPair = async () => {
    const subtle = globalThis.crypto.subtle;
    const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    return { keys, publicKeyB64: b64(await subtle.exportKey('spki', keys.publicKey)) };
};

const registerInstall = (token, publicKey) => fetch(`${BASE}/api/mobile/capture/install`, {
    method: 'POST', headers: authHeaders(token),
    body: JSON.stringify({ device_model: 'ios', os_version: 'ios 17', app_version: '1.0.0', public_key: publicKey }),
}).then(j);

async function main() {
    const checks = [];
    const assert = (name, cond) => checks.push({ name, ok: !!cond });

    // Mobile user + two device keys (A = legitimate, B = "reinstall/attacker").
    const signup = await fetch(`${BASE}/api/mobile/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone_e164: `+91${String(Date.now()).slice(-10)}`, password: 'test-pass-123' }),
    }).then(j);
    const token = signup.body.token;
    if (!token) throw new Error('no mobile token');
    const keyA = await makeKeyPair();
    const keyB = await makeKeyPair();

    const first = await registerInstall(token, keyA.publicKeyB64);
    assert('first key enrolls (200)', first.status === 200 && first.body.install_id);
    const installId = first.body.install_id;

    const same = await registerInstall(token, keyA.publicKeyB64);
    assert('same key re-register is a no-op (200, same install)', same.status === 200 && same.body.install_id === installId);

    const rebind = await registerInstall(token, keyB.publicKeyB64);
    assert('DIFFERENT key is refused (409)', rebind.status === 409);
    assert('409 carries rotation code', rebind.body.code === 'device_key_rotation_required');
    assert('409 carries pending_key_id', Boolean(rebind.body.pending_key_id));
    const pendingKeyId = rebind.body.pending_key_id;

    const rebindAgain = await registerInstall(token, keyB.publicKeyB64);
    assert('repeat different-key attempt reuses pending row (idempotent)', rebindAgain.status === 409 && rebindAgain.body.pending_key_id === pendingKeyId);

    // Admin login via demo-accounts TOTP (non-prod only).
    const demo = await fetch(`${BASE}/api/auth/demo-accounts`).then(j);
    const admin = demo.body.accounts.find((a) => a.email === 'admin@snitch.local');
    const login = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: admin.email, password: DEMO_PASSWORD, totpCode: admin.currentTotpCode }),
    }).then(j);
    const adminToken = login.body.token;
    assert('admin login works', Boolean(adminToken));

    const keysBefore = await fetch(`${BASE}/api/admin/installs/${installId}/keys`, { headers: authHeaders(adminToken) }).then(j);
    assert('history shows 1 active + 1 pending before approval',
        keysBefore.body.keys.filter((k) => k.status === 'active').length === 1
        && keysBefore.body.keys.filter((k) => k.status === 'pending').length === 1);

    const approve = await fetch(`${BASE}/api/admin/installs/${installId}/keys/${pendingKeyId}/approve`, {
        method: 'POST', headers: authHeaders(adminToken),
    }).then(j);
    assert('admin approval activates pending key', approve.status === 200 && approve.body.status === 'active');

    const nowSame = await registerInstall(token, keyB.publicKeyB64);
    assert('key B registers cleanly after approval (200)', nowSame.status === 200);

    const keysAfter = await fetch(`${BASE}/api/admin/installs/${installId}/keys`, { headers: authHeaders(adminToken) }).then(j);
    const active = keysAfter.body.keys.filter((k) => k.status === 'active');
    const retired = keysAfter.body.keys.filter((k) => k.status === 'retired');
    assert('exactly one active key after rotation', active.length === 1 && active[0].id === pendingKeyId);
    assert('old key retired, NOT deleted (custody rule)', retired.length === 1);

    let allOk = true;
    for (const c of checks) { console.log(`${c.ok ? '✓' : '✗ FAIL'} ${c.name}`); if (!c.ok) allOk = false; }
    console.log(allOk ? '\n✅ DEVICE-KEY WRITE-ONCE POLICY — ALL CHECKS PASSED' : '\n❌ SOME CHECKS FAILED');
    process.exit(allOk ? 0 : 1);
}

main().catch((e) => { console.error('ERROR', e); process.exit(2); });
