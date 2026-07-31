# Local release and UAT environment

This repository now treats `Snitch-CRM-1` as the sole canonical CRM. The old
`Snitch-CRM-` checkout is retired and ignored. Generated evidence media and the
local JSON database are also ignored; they are runtime data, not source code.

## What was broken

The first full-spine PostgreSQL UAT found two real integration gaps:

1. A new custody event was inserted before its new submission row. PostgreSQL
   correctly rejected the event's foreign key.
2. Development account discovery read the retired JSON store while login read
   PostgreSQL, so the UI could not discover the same account that login used.

The repository mutation layer now supports an in-transaction draft flush. New
submission rows are flushed before their immutable custody facts, without
splitting the operation across transactions. Development account discovery now
uses `pilot_authority_users` whenever PostgreSQL is the active store.

## Local database layout

The local PostGIS container is deliberately split into three databases:

- `snitch_neon_snapshot`: untouched restore of the source Neon snapshot at
  migrations 001–007.
- `snitch_local`: engineering clone with migrations 008–011 applied.
- `snitch_local_uat`: disposable copy used for end-to-end tests.

The UAT copy neutralizes old `pending`/`running` application jobs and live
pg-boss jobs before its worker starts. This prevents a faithful production
snapshot from replaying old work during a local test. The snapshot database is
not changed.

Use separate connection strings for:

- migration/admin work: a local PostgreSQL administrator or
  `snitch_migration_runtime`;
- API runtime: `snitch_api_runtime`;
- worker runtime: `snitch_worker_runtime`.

Keep passwords in local environment variables. Do not add them to this file or
Git. The provisioning and verification scripts refuse non-local/non-test
database targets.

## Verification

From `server/`, with a disposable local database URL:

```sh
ROLE_ADMIN_DATABASE_URL=postgresql://... npm run roles:provision
ROLE_ADMIN_DATABASE_URL=postgresql://... npm run test:runtime-roles
```

Run the API and worker with their separate runtime URLs, then:

```sh
BASE=http://localhost:3051 \
MEDIA_FILE=/path/to/decodable-test-video.mp4 \
node scripts/uat-full-spine.mjs
```

The UAT proves:

1. mobile signup and device enrollment;
2. signed capture creation, upload, and finalization;
3. durable quick-identification queue processing;
4. report/case generation;
5. authenticated read-back through the same API used by `Snitch-CRM-1`.

A synthetic tone is expected to return `recognized=false`. It proves workflow
continuity, not music-recognition accuracy. A separately approved corpus of
real, labelled clips is required to measure match quality.

## Waveform evidence rule

The CRM may draw waveforms only from decoded evidence audio. Missing or
undecodable audio is labelled unavailable; the UI must not generate a
case-seeded synthetic waveform or synthetic peak region.

Isolated-song peaks are useful as analyst navigation: they identify video
moments most likely to reveal the playback source. A single phone microphone's
amplitude does not prove distance or speaker identity because gain control,
reverberation, occlusion, and phone orientation alter loudness. Automatic
source localization requires additional calibrated spatial evidence and must
remain analyst-confirmed.
