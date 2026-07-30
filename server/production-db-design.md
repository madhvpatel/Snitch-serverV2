# Snitch Server Production Database Design

## Recommendation

Use PostgreSQL as the production source of truth.

- Relational tables for users, devices, submissions, reports, cases, venues, rights, rewards, and audit trails.
- JSONB columns for AI outputs, visual analysis, audio/source classifier payloads, radio context, and raw provider responses.
- PostGIS for GPS, venue radius, and nearby-venue ambiguity checks.
- Object storage for media files. The database stores asset metadata and object keys, not video bytes.
- Append-only event/audit tables for evidence integrity, case changes, client activity, and pipeline runs.

## Why PostgreSQL

- The server already has many relational joins: submission -> report -> case -> venue -> merchant -> license -> rewards.
- We need reliable constraints for evidence/case integrity.
- We need spatial queries for venue attribution.
- We still need flexible JSON because AI outputs and mobile telemetry will evolve.

## Core Entity Groups

## Identity and Access

### organizations

Stores platform, labels, collectives, and rights partners.

Key fields:

- `id`
- `slug`
- `type`
- `jurisdiction`
- `name`
- `status`
- `portal_settings jsonb`
- `created_at`
- `updated_at`

### org_users

CRM/admin users.

Key fields:

- `id`
- `org_id`
- `email`
- `display_name`
- `role`
- `is_platform_admin`
- `password_hash`
- `password_salt`
- `totp_secret_encrypted`
- `status`
- `created_at`
- `updated_at`

### mobile_users

Snitching app users.

Key fields:

- `id`
- `email`
- `display_name`
- `referral_code`
- `trust_tier`
- `status`
- `restrictions jsonb`
- `submission_count`
- `confirmed_count`
- `total_rewards_inr`
- `password_hash`
- `password_salt`
- `created_at`
- `updated_at`

## Device and Capture

### device_installs

One row per app/browser install.

Key fields:

- `id`
- `install_id unique`
- `mobile_user_id nullable`
- `contributor_id nullable`
- `public_key`
- `device_key_id`
- `device_profile_hash`
- `user_agent_hash`
- `ip_hash`
- `device_traits jsonb`
- `device_model`
- `os_version`
- `app_version`
- `capture_mode`
- `submission_count`
- `abuse_score`
- `first_seen_at`
- `last_seen_at`

### capture_sessions

Tracks capture timing and device state.

Key fields:

- `id`
- `install_id`
- `session_nonce unique`
- `issued_server_time`
- `start_server_time`
- `end_server_time`
- `local_start_time`
- `measured_start_offset_ms`
- `measured_end_offset_ms`
- `geolocation_start geography(Point,4326)`
- `geolocation_end geography(Point,4326)`
- `geolocation_start_raw jsonb`
- `geolocation_end_raw jsonb`
- `device_snapshot jsonb`
- `status`
- `created_at`

### submissions

The raw capture package.

Key fields:

- `id`
- `reference unique`
- `capture_session_id`
- `install_id`
- `mobile_user_id nullable`
- `raw_video_asset_id nullable`
- `derived_audio_asset_id nullable`
- `media_sha256`
- `duration_seconds`
- `mime_type`
- `file_name`
- `consent_version`
- `status`
- `upload_token_hash`
- `has_valid_signature`
- `signature_status`
- `payload_signature`
- `geolocation_start geography(Point,4326)`
- `geolocation_end geography(Point,4326)`
- `geolocation_start_raw jsonb`
- `geolocation_end_raw jsonb`
- `radio_context jsonb`
- `selected_venue_context jsonb`
- `created_at`
- `updated_at`

## Media and Artifacts

### assets

Metadata for video, audio, frames, exports, stems, and evidence packets.

Key fields:

- `id`
- `kind`
- `storage_provider`
- `bucket`
- `object_key`
- `public_url nullable`
- `file_name`
- `mime_type`
- `size_bytes`
- `sha256`
- `metadata jsonb`
- `created_at`

### asset_derivations

Tracks generated artifacts from a source asset.

Key fields:

- `id`
- `source_asset_id`
- `derived_asset_id`
- `derivation_type`
- `tool_name`
- `tool_version`
- `parameters jsonb`
- `created_at`

## Venue and Location

### venues

Canonical venue records.

Key fields:

- `id`
- `place_provider`
- `place_provider_id`
- `fallback_key`
- `name`
- `address`
- `city`
- `location geography(Point,4326)`
- `created_at`
- `last_seen_at`

Important indexes:

- `gist(location)`
- unique partial index on `place_provider_id`
- text index on normalized `name`, `address`, `city`

### venue_candidates

Stores nearby venue candidates considered for a submission/report.

Key fields:

- `id`
- `submission_id`
- `venue_id nullable`
- `provider_payload jsonb`
- `name`
- `address`
- `distance_meters`
- `inside_accuracy_envelope`
- `is_selected_venue`
- `is_matched_venue`
- `rank`
- `created_at`

### venue_fingerprints

Wi-Fi/BLE/radio identity hints for venues.

Key fields:

- `id`
- `venue_id nullable`
- `bssid`
- `ssid`
- `venue_key`
- `place_provider_id`
- `venue_name`
- `address`
- `city`
- `case_ids text[]`
- `first_observed_at`
- `last_observed_at`

## Rights and Business Data

### catalog_tracks

Known tracks owned/managed by orgs.

Key fields:

- `id`
- `org_id`
- `title`
- `artist`
- `isrc`
- `upc`
- `external_ids jsonb`
- `active_from`
- `active_to`
- `created_at`

### merchant_master

Business/venue ownership and commercial context.

Key fields:

- `id`
- `venue_id nullable`
- `place_provider_id`
- `venue_name`
- `address`
- `city`
- `legal_entity_name`
- `gstin`
- `city_tier`
- `venue_type`
- `hotel_star_class`
- `outlet_count`
- `event_capability`
- `rights_layers_applicable text[]`
- `created_at`
- `updated_at`

### license_status

License records from rights partners.

Key fields:

- `id`
- `venue_id nullable`
- `merchant_master_id nullable`
- `org_id nullable`
- `rights_layer`
- `license_status`
- `evidence_source`
- `registry_lookup_id`
- `registry_response_snapshot jsonb`
- `checked_at`
- `checked_by`
- `effective_from`
- `effective_to`
- `created_at`
- `updated_at`

### tariff_table

Pricing/recovery rules.

Key fields:

- `id`
- `org_id nullable`
- `rights_layer`
- `venue_type`
- `city_tier`
- `basis`
- `minimum_fee_inr`
- `source_url`
- `effective_from`
- `effective_to`
- `notes`

## Evidence Processing

### reports

Processed evidence report generated from a submission.

Key fields:

- `id`
- `reference unique`
- `submission_id`
- `venue_id nullable`
- `place_provider_id nullable`
- `matched_track_id nullable`
- `matched_track_confidence`
- `rights_owner_org_id nullable`
- `rights_type`
- `title`
- `artist`
- `label`
- `rights_org`
- `forensic_summary`
- `device_trust_band`
- `analyst_status`
- `export_status`
- `source_analysis jsonb`
- `visual_analysis jsonb`
- `application_assessment jsonb`
- `license_assessment jsonb`
- `merchant_master_id nullable`
- `created_at`
- `updated_at`

### evidence_signal_scores

Normalized scoring layer. This is critical for explaining why scores exist.

Key fields:

- `id`
- `report_id nullable`
- `case_id nullable`
- `signal_family`
- `signal_name`
- `status`
- `score`
- `confidence`
- `weight`
- `reason`
- `evidence jsonb`
- `model_version`
- `created_at`

Signal families:

- `capture_integrity`
- `venue_attribution`
- `visual_context`
- `audio_source`
- `song_identity`
- `rights_gate`
- `case_quality`
- `enforcement_readiness`

### processing_jobs

Tracks async work such as ACRCloud, Gemini, Demucs, frame extraction, rescoring.

Key fields:

- `id`
- `submission_id nullable`
- `report_id nullable`
- `case_id nullable`
- `job_type`
- `provider`
- `status`
- `attempt`
- `input_asset_id nullable`
- `output_asset_ids text[]`
- `request_payload jsonb`
- `response_payload jsonb`
- `error_message`
- `started_at`
- `finished_at`
- `created_at`

## Cases and Enforcement

### case_ledger

One enforcement/business case grouping one or more reports.

Key fields:

- `id`
- `reference unique`
- `venue_id nullable`
- `rights_owner_org_id nullable`
- `rights_type`
- `primary_contributor_id nullable`
- `primary_install_id nullable`
- `primary_report_id nullable`
- `primary_submission_id nullable`
- `merchant_master_id nullable`
- `license_status`
- `license_source`
- `reward_eligible`
- `case_status`
- `stage`
- `planning_band`
- `estimated_recoverable_value_inr`
- `realized_value_inr`
- `settlement_signed_at`
- `outcome_type`
- `collection_probability`
- `non_compliance_multiplier`
- `quality_score_10`
- `venue_source_confidence`
- `song_identity_confidence`
- `enforcement_confidence`
- `enforcement_block_reason`
- `created_at`
- `updated_at`

### case_reports

Join table between cases and reports.

Key fields:

- `case_id`
- `report_id`
- `relationship`
- `created_at`

Relationships:

- `primary`
- `corroboration`
- `duplicate`
- `rejected`

### case_stage_events

Append-only stage/disposition history.

Key fields:

- `id`
- `case_id`
- `actor_user_id nullable`
- `actor_type`
- `previous_stage`
- `new_stage`
- `details`
- `created_at`

### analyst_reviews

Manual review of reports.

Key fields:

- `id`
- `report_id`
- `reviewer_id`
- `verdict`
- `tags text[]`
- `notes`
- `reviewed_at`

### source_reviews

Manual override/review of source classification.

Key fields:

- `id`
- `report_id`
- `reviewer_id`
- `source_label`
- `confidence`
- `notes`
- `reviewed_at`

### case_packets

Evidence exports sent to partners/legal.

Key fields:

- `id`
- `org_id`
- `export_asset_id`
- `exported_by`
- `exported_at`

### case_packet_reports

Join table between packets and reports.

Key fields:

- `case_packet_id`
- `report_id`

## Rewards and Contributor Trust

### contributors

Contributor identity and payout profile.

Key fields:

- `id`
- `display_name`
- `status`
- `trust_tier`
- `invite_code`
- `payout_profile jsonb`
- `created_at`
- `updated_at`

### reward_ledger

Append-only reward events.

Key fields:

- `id`
- `case_id nullable`
- `report_id nullable`
- `submission_id nullable`
- `contributor_id`
- `stage`
- `amount_inr`
- `status`
- `hold_until`
- `paid_at`
- `reversed_at`
- `reason`
- `created_at`
- `updated_at`

## Logging and Analytics

### client_activity_events

Production version of `logs/client-activity.log`.

Key fields:

- `id`
- `request_id`
- `client_key`
- `client_type`
- `route_family`
- `method`
- `path`
- `query jsonb`
- `status_code`
- `duration_ms`
- `response_bytes`
- `ip_hash`
- `forwarded_for_hash`
- `host`
- `origin`
- `referer`
- `user_agent`
- `auth_present`
- `auth_scheme`
- `portal_user_id nullable`
- `mobile_user_id nullable`
- `created_at`

Retention:

- Keep raw events for 30-90 days.
- Roll up daily metrics permanently.

### client_daily_metrics

Precomputed client analytics.

Key fields:

- `metric_date`
- `client_type`
- `route_family`
- `request_count`
- `unique_clients`
- `error_count`
- `p50_duration_ms`
- `p95_duration_ms`
- `p99_duration_ms`

### daily_signal_metrics

Tracks system quality over time.

Key fields:

- `metric_date`
- `signal_family`
- `signal_name`
- `count`
- `average_score`
- `average_confidence`
- `blocked_count`
- `manual_review_count`
- `bad_case_count`

## Prototype and Imports

### prototype_cases

Temporary table for imported case-review data while the system is still evolving.

Key fields:

- `id`
- `external_reference`
- `payload jsonb`
- `stage`
- `quality_score_10`
- `venue_source_confidence`
- `song_identity_confidence`
- `enforcement_confidence`
- `imported_from`
- `imported_at`
- `updated_at`

Migration target:

- Over time, move useful fields into `submissions`, `reports`, `case_ledger`, `evidence_signal_scores`, and `processing_jobs`.

## High-Level Relationship Map

```mermaid
erDiagram
    organizations ||--o{ org_users : has
    mobile_users ||--o{ device_installs : owns
    device_installs ||--o{ capture_sessions : creates
    capture_sessions ||--o{ submissions : produces
    submissions ||--o{ reports : processed_into
    submissions ||--o{ assets : references
    reports }o--|| venues : attributed_to
    venues ||--o{ merchant_master : maps_to
    venues ||--o{ venue_candidates : considered_as
    venues ||--o{ venue_fingerprints : identified_by
    organizations ||--o{ catalog_tracks : owns
    organizations ||--o{ license_status : provides
    reports ||--o{ evidence_signal_scores : explains
    reports }o--o{ case_ledger : grouped_by
    case_ledger ||--o{ case_stage_events : changes
    case_ledger ||--o{ reward_ledger : rewards
    case_ledger ||--o{ case_packets : exported_in
    processing_jobs }o--|| submissions : works_on
    processing_jobs }o--|| reports : enriches
```

## Critical Indexes

- `submissions(created_at desc)`
- `submissions(status, created_at desc)`
- `submissions(install_id, created_at desc)`
- `reports(submission_id)`
- `reports(venue_id, created_at desc)`
- `reports(matched_track_id)`
- `reports(analyst_status, created_at desc)`
- `case_ledger(stage, updated_at desc)`
- `case_ledger(venue_id, updated_at desc)`
- `case_reports(case_id)`
- `case_reports(report_id)`
- `venues using gist(location)`
- `venue_candidates(submission_id, rank)`
- `venue_fingerprints(bssid)`
- `catalog_tracks(isrc)`
- `license_status(venue_id, org_id, rights_layer)`
- `evidence_signal_scores(report_id, signal_family)`
- `processing_jobs(status, job_type, created_at)`
- `client_activity_events(created_at desc)`
- `client_activity_events(client_type, route_family, created_at desc)`

## Data Retention

- Raw videos: retain according to approved legal/evidence policy; use private versioned storage with write/delete controls and external integrity checks.
- Extracted frames/audio/stems: retain while case is active; archive later.
- Client activity raw logs: 30-90 days.
- Processing job payloads: keep compact payloads permanently; archive large provider responses after 180 days.
- Evidence signal scores and audit events: permanent.
- Case ledger, reports, submissions, and asset metadata: permanent.

## Migration Plan from `platform-db.json`

1. Create PostgreSQL schema with JSONB compatibility columns.
2. Import reference tables first: organizations, users, contributors, tariffs, catalog tracks.
3. Import venues and merchant master.
4. Import assets, preserving current relative paths as object keys.
5. Import installs, capture sessions, submissions.
6. Import reports and link them to submissions, venues, tracks, merchant records.
7. Import case ledger and case-report relationships.
8. Import reviews, case packets, rewards.
9. Import prototype cases into `prototype_cases`.
10. Run a reconciliation script:
    - verify every report has a submission
    - verify every case report points to an existing report
    - verify asset IDs used by submissions exist
    - verify venue attribution fields match available venue candidates
11. Switch server reads to PostgreSQL behind a repository interface.
12. Run JSON and PostgreSQL dual-write for one short test window.
13. Freeze JSON writes and cut over fully to PostgreSQL.

## Implementation Priority

1. Build repository layer so routes stop reading/writing the JSON file directly.
2. Add PostgreSQL schema and migrations.
3. Move auth/users/devices/submissions/assets first.
4. Move reports/cases/scoring next.
5. Move analytics/logging tables after core writes are stable.
6. Keep `prototype_cases` as a temporary import/staging table until the case-review flow is fully normalized.
