import assert from 'node:assert/strict';

import { validateDatabaseRuntimeRole, validateProductionSecurityConfig } from './boot.js';
import { isAllowedOriginForConfig } from './config.js';

const valid = {
    NODE_ENV: 'production',
    PORTAL_JWT_SECRET: 'portal-secret-that-is-longer-than-thirty-two-characters',
    MOBILE_JWT_SECRET: 'mobile-secret-that-is-longer-than-thirty-two-characters',
    ALLOWED_ORIGIN: 'https://crm.example.test',
    SNITCH_STORE_DRIVER: 'pg',
    DATABASE_URL: 'postgresql://runtime:password@db.example.test/app?sslmode=require',
    API_DATABASE_URL: 'postgresql://api:password@db.example.test/app?sslmode=require',
    PIPELINE_MODE: 'queue',
    PIPELINE_WORKER: 'off',
    SNITCH_SERVICE_ROLE: 'api',
    OBJECT_STORAGE_DRIVER: 's3',
    S3_ENDPOINT: 'https://objects.example.test',
    S3_BUCKET: 'snitch-pilot-test',
    S3_REGION: 'auto',
    S3_ACCESS_KEY_ID: 'test-access-key',
    S3_SECRET_ACCESS_KEY: 'test-secret-key',
    PGBOSS_MIGRATE: 'false',
    PGBOSS_CREATE_QUEUES: 'false',
    PILOT_API_INSTANCES: '1',
    TRUST_PROXY_HOPS: '1',
    PORTAL_JWT_TTL: '30m',
    MOBILE_JWT_TTL: '12h',
    SNITCH_OTP_VERIFIER: 'none',
    DEMUCS_BACKEND: 'local',
    AUTO_ADVANCED: 'false',
    AUTO_ADVANCED_POLICY_APPROVED: 'false',
    AUDIO_QUICK_ACR_MAX_CALLS: '2',
    AUDIO_LIGHTWEIGHT_ACR_MAX_CALLS: '2',
    AUDIO_ADVANCED_ACR_MAX_CALLS: '4',
    AUDIO_ACR_MAX_CALLS_PER_DAY: '500',
    DEMUCS_MAX_CALLS_PER_SUBMISSION_PER_DAY: '1',
    DEMUCS_MAX_CALLS_PER_DAY: '50',
    FACE_BLUR_BACKEND: 'local',
    RELEASE_SHA: 'test-release-sha',
    MIN_EVIDENCE_CONTRACT_VERSION: 'evidence-contract-v1',
};

assert.doesNotThrow(() => validateProductionSecurityConfig(valid));

const rejected = [
    { ALLOWED_ORIGIN: '' },
    { ALLOWED_ORIGIN: '*' },
    { ALLOWED_ORIGIN: 'http://crm.example.test' },
    { ALLOWED_ORIGIN: 'https://localhost:4173' },
    { ALLOWED_ORIGIN: 'https://pilot.ngrok.app' },
    { ALLOWED_ORIGIN: 'https://crm.example.test/path' },
    { SNITCH_STORE_DRIVER: 'json' },
    { PIPELINE_MODE: 'inline' },
    { PIPELINE_WORKER: 'embedded' },
    { API_DATABASE_URL: '' },
    { OBJECT_STORAGE_DRIVER: 'local' },
    { PGBOSS_MIGRATE: 'true' },
    { PGBOSS_CREATE_QUEUES: 'true' },
    { PILOT_API_INSTANCES: '2' },
    { TRUST_PROXY_HOPS: '0' },
    { CLIENT_ACTIVITY_LOGGING: 'false' },
    { SNITCH_ENABLE_DEMO_ACCOUNTS: 'true' },
    { SNITCH_OTP_VERIFIER: 'mock' },
    { DEMO_FORCE_SIGNATURE_VERIFIED: 'true' },
    { AUTO_ADVANCED: 'true', AUTO_ADVANCED_POLICY_APPROVED: 'false' },
    { AUDIO_QUICK_ACR_MAX_CALLS: '3' },
    { AUDIO_LIGHTWEIGHT_ACR_MAX_CALLS: '0' },
    { AUDIO_ADVANCED_ACR_MAX_CALLS: '5' },
    { DEMUCS_MAX_CALLS_PER_SUBMISSION_PER_DAY: '2' },
    { DEMUCS_BACKEND: 'replicate', REPLICATE_API_TOKEN: '', REPLICATE_DEMUCS_ESTIMATED_COST_MICROUSD_PER_CALL: '0', DEMUCS_MAX_COST_MICROUSD_PER_DAY: '0' },
    { PORTAL_JWT_TTL: '2h' },
    { MOBILE_JWT_TTL: '2d' },
    { PORTAL_JWT_SECRET: 'short' },
    { MOBILE_JWT_SECRET: valid.PORTAL_JWT_SECRET },
    { RELEASE_SHA: '' },
    { MIN_EVIDENCE_CONTRACT_VERSION: '' },
    { MIN_EVIDENCE_CONTRACT_VERSION: 'evidence-contract-v99' },
];

for (const override of rejected) {
    assert.throws(() => validateProductionSecurityConfig({ ...valid, ...override }));
}

assert.equal(isAllowedOriginForConfig(undefined, { production: true, origins: ['https://crm.example.test'] }), true);
assert.equal(isAllowedOriginForConfig('https://crm.example.test', { production: true, origins: ['https://crm.example.test'] }), true);
assert.equal(isAllowedOriginForConfig('https://other.example.test', { production: true, origins: ['https://crm.example.test'] }), false);
assert.equal(isAllowedOriginForConfig('http://localhost:4173', { production: true, origins: ['https://crm.example.test'] }), false);
assert.equal(isAllowedOriginForConfig('https://pilot.ngrok.app', { production: true, origins: ['https://crm.example.test'] }), false);
assert.equal(isAllowedOriginForConfig('http://localhost:4173', { production: false, origins: [] }), true);

const leastPrivilegeRole = {
    rolsuper: false,
    rolcreaterole: false,
    rolcreatedb: false,
    rolreplication: false,
    rolbypassrls: false,
};
assert.doesNotThrow(() => validateDatabaseRuntimeRole(leastPrivilegeRole, 0));
assert.throws(() => validateDatabaseRuntimeRole({ ...leastPrivilegeRole, rolsuper: true }, 0));
assert.throws(() => validateDatabaseRuntimeRole({ ...leastPrivilegeRole, rolbypassrls: true }, 0));
assert.throws(() => validateDatabaseRuntimeRole(leastPrivilegeRole, 1));

console.log('production security configuration: PASS');
