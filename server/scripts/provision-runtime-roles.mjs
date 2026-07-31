#!/usr/bin/env node
import fs from 'node:fs/promises';

import pg from 'pg';

const connectionString = process.env.ROLE_ADMIN_DATABASE_URL;
if (!connectionString) {
    throw new Error('ROLE_ADMIN_DATABASE_URL must identify a disposable local database');
}

const target = new URL(connectionString);
if (!['127.0.0.1', 'localhost', '::1'].includes(target.hostname)
    || !/(test|local|disposable)/i.test(target.pathname)) {
    throw new Error('Refusing role provisioning against a non-local or non-test database');
}

const sql = await fs.readFile(new URL('../sql/runtime-roles.sql', import.meta.url), 'utf8');
const client = new pg.Client({ connectionString });
await client.connect();

try {
    await client.query(sql);
    console.log('least-privilege migration/API/worker roles provisioned: PASS');
} finally {
    await client.end();
}
