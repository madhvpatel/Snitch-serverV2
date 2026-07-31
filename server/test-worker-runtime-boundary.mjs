import assert from 'node:assert/strict';

import { validateProductionSecurityConfig } from './boot.js';

const base = {
    NODE_ENV: 'production',
    PORTAL_JWT_SECRET: 'portal-secret-that-is-longer-than-thirty-two-characters',
    MOBILE_JWT_SECRET: 'mobile-secret-that-is-longer-than-thirty-two-characters',
    ALLOWED_ORIGIN: 'https://crm.example.test',
    SNITCH_STORE_DRIVER: 'pg',
    PIPELINE_MODE: 'queue',
    OBJECT_STORAGE_DRIVER: 's3',
    S3_ENDPOINT: 'https://objects.example.test',
    S3_BUCKET: 'private-pilot',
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
    DEMUCS_MAX_CALLS_PER_DAY: '25',
    FACE_BLUR_BACKEND: 'local',
    RELEASE_SHA: 'test-release-sha',
    MIN_EVIDENCE_CONTRACT_VERSION: 'evidence-contract-v1',
};

assert.doesNotThrow(() => validateProductionSecurityConfig({
    ...base,
    SNITCH_SERVICE_ROLE: 'api',
    PIPELINE_WORKER: 'off',
    API_DATABASE_URL: 'postgresql://api:password@db.example.test/app',
}));
assert.throws(() => validateProductionSecurityConfig({
    ...base,
    SNITCH_SERVICE_ROLE: 'api',
    PIPELINE_WORKER: 'embedded',
    API_DATABASE_URL: 'postgresql://api:password@db.example.test/app',
}), /PIPELINE_WORKER=off/);
assert.throws(() => validateProductionSecurityConfig({
    ...base,
    SNITCH_SERVICE_ROLE: 'api',
    PIPELINE_WORKER: 'off',
}), /API_DATABASE_URL/);

assert.doesNotThrow(() => validateProductionSecurityConfig({
    ...base,
    SNITCH_SERVICE_ROLE: 'worker',
    WORKER_DATABASE_URL: 'postgresql://worker:password@db.example.test/app',
}));
assert.throws(() => validateProductionSecurityConfig({
    ...base,
    SNITCH_SERVICE_ROLE: 'worker',
}), /WORKER_DATABASE_URL/);
assert.throws(() => validateProductionSecurityConfig({
    ...base,
    SNITCH_SERVICE_ROLE: 'worker',
    WORKER_DATABASE_URL: 'postgresql://worker:password@db.example.test/app',
    PGBOSS_MIGRATE: 'true',
}), /runtime pg-boss DDL/);
assert.throws(() => validateProductionSecurityConfig({
    ...base,
    SNITCH_SERVICE_ROLE: 'api',
    PIPELINE_WORKER: 'off',
    API_DATABASE_URL: 'postgresql://api:password@db.example.test/app',
    PILOT_API_INSTANCES: '2',
}), /exactly one API instance/);

console.log('separate API/worker runtime boundary: PASS');
