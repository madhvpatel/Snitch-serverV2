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
- `snitch_local`: engineering clone with migrations 008–013 applied.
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

The main case-review wizard now renders the raw and isolated-song envelopes in
Video Proofing. Both lanes seek the same video playhead, and isolated mode keeps
the video visible while a separate stem plays in sync. The strongest measured
window can be saved as a human-labelled evaluation clip. Migration 012 adds the
source asset and start/end milliseconds to the immutable `audio_source_reviews`
fact, so later accuracy work can compare predictions with the exact evidence an
analyst reviewed. Migration 013 strengthens the database constraint so clip
bounds must either both be present or both be absent.

For local PostgreSQL clones, new objects remain in `data/private-objects`.
Previously migrated rows may still point at bytes in `data/assets`; the local
object adapter has a read-only fallback for those authorized legacy objects.
Production object storage is unaffected.

## PostgreSQL client warning

The authority cases read used to start four rights-summary queries concurrently
on the same transaction client. `pg@8` emitted a deprecation warning and
continued; `pg@9` will reject that pattern. Those reads are now intentionally
ordered. Parallel pool queries remain valid because the pool can assign
different clients.

The remaining startup warnings seen under `NODE_OPTIONS=--trace-deprecation`
come from third-party `punycode` and Swagger `url.parse()` usage. They are
separate dependency debt; neither is the fixed concurrent-query warning.

## CRM module and bundle boundary

`App.tsx` previously exceeded Babel's 500 KB transform threshold, and the
production build emitted one 1.21 MB JavaScript bundle. The measured-media
review, venue list, and backend-analysis controls now live in focused
components. The audio review is loaded only when the wizard reaches Video
Proofing, and map, chart, motion, and drag/drop dependencies build as separate
chunks. The obsolete authority evidence package and unused raw-video panel were
removed.

The verified production output now has a 474 KB main chunk and a 16.75 KB lazy
measured-media chunk; no generated JavaScript chunk crosses Vite's 500 KB
warning threshold. `App.tsx` is below Babel's transform threshold as well. This
is a meaningful first module boundary, not a claim that the remaining CRM
screen should never be decomposed further.
