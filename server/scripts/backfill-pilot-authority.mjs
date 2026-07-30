// Idempotent authority-auth backfill for the direct pg pilot path.
// Dry-run by default. `--apply` is an explicit operator action and should use
// MIGRATION_DATABASE_URL, never an API/worker runtime credential.

import pg from 'pg';
import { readLegacyPlatformData } from '../platformStore.js';

const apply = process.argv.includes('--apply');
const connectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error('MIGRATION_DATABASE_URL is required');

const data = await readLegacyPlatformData();
const organizations = Array.isArray(data.orgs) ? data.orgs : [];
const users = Array.isArray(data.orgUsers) ? data.orgUsers : [];

console.log(`pilot authority backfill: organizations=${organizations.length} users=${users.length} mode=${apply ? 'apply' : 'dry-run'}`);
if (!apply) process.exit(0);

const client = new pg.Client({ connectionString });
await client.connect();
try {
    await client.query('BEGIN');
    for (const org of organizations) {
        await client.query(
            `INSERT INTO pilot_organizations (id, name, status, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
            [org.id, org.name || org.id, org.status || 'active', org.createdAt || new Date(0), org.updatedAt || org.createdAt || new Date(0)],
        );
    }
    for (const user of users) {
        if (!user.id || !user.email || !user.passwordHash || !user.passwordSalt) continue;
        await client.query(
            `INSERT INTO pilot_authority_users
             (id, org_id, email, display_name, role, is_platform_admin, totp_secret,
              password_hash, password_salt, status, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             ON CONFLICT (id) DO UPDATE SET
                org_id = EXCLUDED.org_id, email = EXCLUDED.email,
                display_name = EXCLUDED.display_name, role = EXCLUDED.role,
                is_platform_admin = EXCLUDED.is_platform_admin,
                totp_secret = EXCLUDED.totp_secret,
                password_hash = EXCLUDED.password_hash, password_salt = EXCLUDED.password_salt,
                status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
            [user.id, user.orgId || null, user.email.toLowerCase(), user.displayName || null,
                user.role || 'viewer', Boolean(user.isPlatformAdmin), user.totpSecret || null,
                user.passwordHash, user.passwordSalt, user.status || 'active',
                user.createdAt || new Date(0), user.updatedAt || user.createdAt || new Date(0)],
        );
    }
    await client.query('COMMIT');
    console.log('pilot authority backfill applied');
} catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
} finally {
    await client.end();
}
