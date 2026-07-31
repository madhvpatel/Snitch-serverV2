import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
    buildDeterministicObjectKey,
    objectStorageInternals,
} from './storage/objectStorage.js';

const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'snitch-private-storage-test-'));
const legacyRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'snitch-legacy-storage-test-'));

try {
    const storage = new objectStorageInternals.LocalPrivateObjectStorage(tempRoot, legacyRoot);
    const key = buildDeterministicObjectKey({
        kind: 'derived-audio',
        assetId: 'asset-test-1',
        stage: 'advanced',
        stageVersion: 2,
        sha256: 'abc123',
        fileName: 'evidence.wav',
        mimeType: 'audio/wav',
    });
    assert.equal(key, 'derived/asset-test-1/advanced/v2/derived-audio-abc123.wav');

    const body = Buffer.from('private evidence fixture');
    const first = await storage.putBuffer({ key, buffer: body, contentType: 'audio/wav' });
    const retry = await storage.putBuffer({ key, buffer: body, contentType: 'audio/wav' });
    assert.equal(first.sha256, retry.sha256, 'same-key/same-content retry must be idempotent');
    assert.deepEqual(await storage.head(key), { sizeBytes: body.length });

    const materialized = await storage.materialize(key);
    assert.deepEqual(await fsp.readFile(materialized.filePath), body);
    await materialized.cleanup();

    const legacyKey = 'audio-stem/legacy-evidence.wav';
    const legacyBody = Buffer.from('migrated local evidence fixture');
    await fsp.mkdir(path.dirname(path.join(legacyRoot, legacyKey)), { recursive: true });
    await fsp.writeFile(path.join(legacyRoot, legacyKey), legacyBody);
    assert.deepEqual(await storage.head(legacyKey), { sizeBytes: legacyBody.length });
    const legacyMaterialized = await storage.materialize(legacyKey);
    assert.equal(legacyMaterialized.filePath, path.join(legacyRoot, legacyKey));
    assert.deepEqual(await fsp.readFile(legacyMaterialized.filePath), legacyBody);

    await assert.rejects(
        storage.putBuffer({ key, buffer: Buffer.from('different'), contentType: 'audio/wav' }),
        /key collision/i,
    );

    const requests = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        requests.push({ url: String(url), options });
        return new Response(null, { status: 200, headers: { 'content-length': '7' } });
    };
    try {
        const s3 = new objectStorageInternals.S3CompatibleObjectStorage({
            S3_ENDPOINT: 'https://objects.example.test',
            S3_BUCKET: 'private-pilot',
            S3_REGION: 'auto',
            S3_ACCESS_KEY_ID: 'test-access-key',
            S3_SECRET_ACCESS_KEY: 'test-secret-key',
        });
        await s3.putBuffer({ key: 'raw-video/asset.mp4', buffer: Buffer.from('fixture'), contentType: 'video/mp4' });
    } finally {
        globalThis.fetch = originalFetch;
    }

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://objects.example.test/private-pilot/raw-video/asset.mp4');
    assert.match(requests[0].options.headers.authorization, /^AWS4-HMAC-SHA256 /);
    assert.ok(requests[0].options.headers['x-amz-content-sha256']);
    assert.equal(requests[0].options.headers['x-amz-acl'], undefined, 'adapter must not request a public ACL');

    console.log('private object storage adapters: PASS');
} finally {
    await fsp.rm(tempRoot, { recursive: true, force: true });
    await fsp.rm(legacyRoot, { recursive: true, force: true });
}
