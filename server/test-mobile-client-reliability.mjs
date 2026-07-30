import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(here, '../snitch_app_android');
const migration = await import(pathToFileURL(path.join(mobileRoot, 'src/services/authSessionMigration.ts')));

assert.deepEqual(
    migration.buildLegacyAuthSession(
        'legacy-token',
        JSON.stringify({ user_id: 'user_123' }),
        'https://pilot.example.test',
    ),
    { token: 'legacy-token', ownerUserId: 'user_123', origin: 'https://pilot.example.test' },
);
assert.equal(migration.buildLegacyAuthSession('legacy-token', '{}', 'https://pilot.example.test'), null);
assert.equal(migration.buildLegacyAuthSession('legacy-token', '{broken', 'https://pilot.example.test'), null);
assert.equal(migration.buildLegacyAuthSession(null, JSON.stringify({ user_id: 'user_123' }), 'https://pilot.example.test'), null);

const apiSource = await fs.readFile(path.join(mobileRoot, 'src/services/api.ts'), 'utf8');
const persistIndex = apiSource.indexOf('await this.persistSession(stored)');
const deleteLegacyIndex = apiSource.indexOf('await AsyncStorage.removeItem(STORAGE_KEY)', persistIndex);
assert.ok(persistIndex >= 0 && deleteLegacyIndex > persistIndex, 'legacy token must be removed only after protected persistence');
assert.match(apiSource, /if \(!__DEV__\) \{\s*throw new Error\('Production builds cannot persist or select an arbitrary evidence backend\.'/);
assert.match(
    apiSource,
    /MOBILE_BACKEND_URL = normalizePinnedOrigin\(MOBILE_BACKEND_URL\)/,
    'the build-time backend must be normalized before authentication or capture',
);

console.log('mobile secure-session migration and production-origin source guards: PASS');
