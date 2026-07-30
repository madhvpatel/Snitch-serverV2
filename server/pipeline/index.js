// Pipeline module — the capture→enrichment job closure, extracted from index.js
// so the dedicated worker (worker.js) can run quick-id / advanced-processing
// WITHOUT importing the HTTP entrypoint and its route surface.
//
// Direction rule: index.js imports FROM here (routes call queueQuickIdentify /
// queueAdvancedProcessing; the embedded worker calls runQuickIdJob /
// runAdvancedJob). This module must NEVER import from ./index.js — that would be
// a cycle. Everything the job bodies need lives here or in a lower tier
// (config, db, stores, lib/*, services/*, state/*, node builtins).

import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import {
    MEDIA_DIR,
    createReference,
} from '../platformStore.js';
import {
    appendStructuredEvent,
    ensurePipelineIntentPg,
    isDirectPilotPg,
    mutatePilotData,
    readPilotData,
    touchProcessingJobPg,
} from '../repositories/pilotPgRepository.js';
import { getObjectStorage } from '../storage/objectStorage.js';
import {
    DEFAULT_SOURCE_CLASSIFIER_MODE,
} from '../sourceAnalysis.js';
import { reconcileContext } from '../captureContext.js';
import {
    makeResolution,
    RESOLUTION_OWNER,
    RESOLUTION_STATUS,
    defaultMatchedTrackResolution,
    defaultRightsOwnerResolution,
    defaultMerchantResolution,
    buildCrmReadiness,
} from '../reportContract.js';
import {
    insertReport as prodInsertReport,
    insertProcessingJob as prodInsertProcessingJob,
    updateProcessingJob as prodUpdateProcessingJob,
    updateReportFields as prodUpdateReportFields,
    updateSubmissionFields as prodUpdateSubmissionFields,
    findSubmission as prodFindSubmission,
} from '../productionStore.js';
import {
    pipelineMode,
    enqueueQuickId,
    enqueueAdvanced,
    noteEnqueueFailure,
    publishPendingOutboxSoon,
} from '../jobQueue.js';
import {
    config,
} from '../config.js';
import {
    PROVIDER_KEYS,
    getAvailableVenueProviders,
} from '../lib/venueProviders.js';
import {
    generateApplicationAssessment,
    buildFallbackReviewBrief,
    generateAiReviewBrief,
    generateVenuePhotoExtraction,
} from '../services/aiAssessments.js';
import { resolveSongIdentity } from '../services/audioIdentity.js';
import { processingSubmissions } from '../state/processingSubmissions.js';
import { appendCustodyEvent, CUSTODY_EVENT, recordReportVersion } from '../evidence/custody.js';
import { buildReportAssertionProvenance } from '../evidence/provenance.js';

// Phase G leaf modules — evidence (audio→signals) and context (assessment +
// heuristics + venue resolution). Both are self-contained leaves; index →
// {evidence, context} only, and the two never import each other (no cycle).
import {
    runEvidencePipeline,
    extractAudioFromFile,
    lookupMusicBrainzIsrc,
    buildAudioDeconstructionRecord,
    requestAudioDeconstruction,
    buildFallbackVisualAnalysis,
} from './evidence.js';
import {
    buildApplicationAssessmentContext,
    buildFallbackApplicationAssessment,
    buildReviewBriefContext,
    buildVenueResolutionReviewV2,
    scoreVenueResolutionCandidates,
    findGoogleNearbyVenues,
    findFoursquareNearbyVenues,
    cleanString,
    getLatestRadioEntry,
    summarizeRadioEntry,
    isUsableWifiCue,
} from './context.js';

// ─────────────────────────────────────────────────────────────────────────────
// Orchestrator — the quick-id / advanced-processing job bodies + the queue
// dispatchers. Evidence signals and assessment context live in the sibling leaf
// modules imported above (Phase G). index.js imports the re-export block below.
// ─────────────────────────────────────────────────────────────────────────────

// ─── Phase 1: Quick ID (runs at submit, light) ───
// A SINGLE ACRCloud pass on the raw extracted audio — just enough to show the
// snitcher the track + who owns it. No Demucs, source/visual/application
// analysis, or reconciliation (that is Phase 2, deferred). Sets the submission
// to 'identified' (song found) or 'needs_advanced' (the quick pass couldn't
// decode it — advanced techniques required later).
const quickIdentifySubmission = async (submissionId, { jobContext = null, rethrowOnError = false } = {}) => {
    if (processingSubmissions.has(submissionId)) {
        return;
    }
    processingSubmissions.add(submissionId);

    let jobId = null;
    let alreadyComplete = false;
    let rawObject = null;
    let jobHeartbeat = null;
    try {
        await mutatePilotData({ submissionId }, (draft) => {
            const sub = prodFindSubmission(draft, submissionId);
            let job = jobContext?.runId
                ? draft.production?.processing_jobs?.find((entry) => entry.id === jobContext.runId)
                : null;
            if (job && jobContext?.inputSha256 && job.input_fingerprint && job.input_fingerprint !== jobContext.inputSha256) {
                throw new Error('Pipeline input fingerprint changed for an existing stage run');
            }
            if (job?.status === 'done') {
                jobId = job.id;
                alreadyComplete = true;
                return;
            }
            if (sub) {
                sub.status = 'identifying';
                sub.updated_at = new Date().toISOString();
            }
            if (!job) {
                job = prodInsertProcessingJob(draft, {
                    submission_id: submissionId,
                    job_type: 'quick_id',
                    provider: 'acrcloud',
                    status: 'running',
                    started_at: new Date().toISOString(),
                    stage_version: jobContext?.stageVersion || 1,
                    input_fingerprint: jobContext?.inputSha256 || null,
                    idempotency_key: jobContext?.idempotencyKey || null,
                });
            }
            Object.assign(job, {
                status: 'running',
                started_at: job.started_at || new Date().toISOString(),
                attempt_count: Number(job.attempt_count || 0) + 1,
                heartbeat_at: new Date().toISOString(),
                worker_instance_id: process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`,
                error_code: null,
                error_message: null,
                updated_at: new Date().toISOString(),
            });
            jobId = job.id;
        });
        if (alreadyComplete) return;
        if (isDirectPilotPg() && jobId) {
            jobHeartbeat = setInterval(() => touchProcessingJobPg(jobId, process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`).catch(() => {}), 15000);
            jobHeartbeat.unref?.();
        }

        const data = await readPilotData({ submissionId, includeInstallHistory: true });
        const submission = prodFindSubmission(data, submissionId);
        if (!submission) {
            throw new Error('V2 submission not found');
        }
        const rawAssetRow = data.production?.assets?.find((a) => a.id === submission.raw_video_asset_id) || null;
        if (!rawAssetRow?.object_key) {
            throw new Error('Raw video asset missing from production store');
        }
        rawObject = isDirectPilotPg()
            ? await getObjectStorage().materialize(rawAssetRow.object_key)
            : { filePath: path.join(MEDIA_DIR, rawAssetRow.object_key), cleanup: async () => {} };
        const rawAssetPath = rawObject.filePath;

        // Hash integrity check (cheap, keep it on the fast path).
        if (submission.media_sha256) {
            const rawFileBuffer = await fs.readFile(rawAssetPath);
            const computedHash = crypto.createHash('sha256').update(rawFileBuffer).digest('hex');
            if (computedHash !== submission.media_sha256) {
                await mutatePilotData({ submissionId }, (draft) => {
                    prodUpdateSubmissionFields(draft, submissionId, { status: 'failed', integrity_flag: 'hash_mismatch' });
                    if (jobId) prodUpdateProcessingJob(draft, jobId, { status: 'failed', error_message: 'hash_mismatch', finished_at: new Date().toISOString() });
                });
                throw new Error('Media integrity check failed: hash mismatch');
            }
        }

        // Extract audio in-memory and run ONE ACRCloud pass on the raw audio.
        const audioBuffer = await extractAudioFromFile(rawAssetPath);
        const acrConfigured = Boolean(config.host && config.access_key && config.access_secret);
        const songResult = acrConfigured
            ? await resolveSongIdentity(audioBuffer, { filename: `${submission.reference}.wav`, contentType: 'audio/wav' })
                .catch((err) => ({ ok: false, error: err.message }))
            : { ok: false, error: 'ACRCloud not configured' };
        const song = songResult.ok ? songResult.data : null;

        // ISRC resolution: prefer ACRCloud's own external_ids (free, instant), fall
        // back to MusicBrainz if not present. Both are pipeline-owned per D3.
        let isrcResult = null;
        if (song) {
            const acrIsrc = song.external_ids?.isrc || null;
            if (acrIsrc) {
                isrcResult = { isrc: acrIsrc, mbid: null, source: 'acrcloud' };
            } else {
                const mb = await lookupMusicBrainzIsrc(song.title, song.artist);
                if (mb) isrcResult = { isrc: mb.isrc, mbid: mb.mbid, source: 'musicbrainz' };
            }
        }
        const matchedTrackResolution = isrcResult
            ? makeResolution({
                owner: RESOLUTION_OWNER.PIPELINE,
                status: RESOLUTION_STATUS.RESOLVED,
                reason: `isrc_resolved_via_${isrcResult.source}`,
                value: isrcResult.mbid || isrcResult.isrc,
                resolvedAt: new Date().toISOString(),
            })
            : defaultMatchedTrackResolution();

        await mutatePilotData({ submissionId }, async (draft, client) => {
            const reportCreatedAt = new Date().toISOString();
            const existingReport = draft.production?.reports?.find((entry) => entry.submission_id === submissionId) || null;
            const reportFields = {
                reference: createReference('REP'),
                submission_id: submissionId,
                processing_stage: 'quick_id',
                matched_track_confidence: Number(song?.matchScore ?? 0),
                title: song?.title || 'Unknown Track',
                artist: song?.artist || 'Unknown Artist',
                label: song?.label || 'Unknown Label',
                rights_org: song?.rights_org || null,
                isrc: isrcResult?.isrc || null,
                musicbrainz_id: isrcResult?.mbid || null,
                matched_track_id: isrcResult?.mbid || null,
                matched_track_resolution: matchedTrackResolution,
                created_at: reportCreatedAt,
                updated_at: reportCreatedAt,
            };
            const { reference: _reference, created_at: _createdAt, ...existingFields } = reportFields;
            const reportRow = existingReport
                ? prodUpdateReportFields(draft, existingReport.id, existingFields)
                : prodInsertReport(draft, reportFields);
            reportRow.assertion_provenance = buildReportAssertionProvenance(
                reportRow,
                reportRow.assertion_provenance,
                { submission: draft.production?.submissions?.find((entry) => entry.id === submissionId) || null },
            );
            prodUpdateSubmissionFields(draft, submissionId, {
                status: song ? 'identified' : 'needs_advanced',
                report_ids: [reportRow.id],
            });
            if (jobId) {
                prodUpdateProcessingJob(draft, jobId, {
                    report_id: reportRow.id,
                    response_payload: {
                        recognized: Boolean(song),
                        song_title: song?.title || null,
                        artist: song?.artist || null,
                        label: song?.label || null,
                        rights_org: song?.rights_org || null,
                        match_score: Number(song?.matchScore ?? 0),
                    },
                    status: 'done',
                    heartbeat_at: new Date().toISOString(),
                    finished_at: new Date().toISOString(),
                });
            }
            if (client) {
                const version = await recordReportVersion(client, {
                    report: reportRow,
                    submissionId,
                    assertionProvenance: reportRow.assertion_provenance,
                    reason: 'quick_id_completed',
                });
                reportRow.report_evidence_hash = version.report_sha256;
                reportRow.report_evidence_version = version.version_no;
                await appendCustodyEvent(client, {
                    submissionId,
                    eventType: CUSTODY_EVENT.REPORT_VERSIONED,
                    actorType: 'worker',
                    actorId: process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`,
                    objectType: 'report',
                    objectId: reportRow.id,
                    objectSha256: version.report_sha256,
                    idempotencyKey: `${jobContext?.idempotencyKey || jobId}:report-version`,
                    payload: { version_no: version.version_no, reason: 'quick_id_completed' },
                });
                await appendStructuredEvent(client, {
                    eventType: 'pipeline_stage_completed',
                    aggregateType: 'submission',
                    aggregateId: submissionId,
                    actorType: 'worker',
                    actorId: process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`,
                    idempotencyKey: `${jobContext?.idempotencyKey || jobId}:completed`,
                    payload: { stage: 'quick_id', stage_version: jobContext?.stageVersion || 1, run_id: jobId, recognized: Boolean(song) },
                });
            }
        });
    } catch (error) {
        console.error('Quick-ID failed:', error);
        await mutatePilotData({ submissionId }, (draft) => {
            const sub = prodFindSubmission(draft, submissionId);
            // Don't clobber a hash-mismatch 'failed'; otherwise mark needs_advanced
            // so the snitcher still gets a result and Phase 2 can retry.
            if (sub && sub.status === 'identifying') {
                prodUpdateSubmissionFields(draft, submissionId, { status: 'needs_advanced' });
            }
            if (jobId) prodUpdateProcessingJob(draft, jobId, {
                status: 'failed',
                error_message: error.message,
                error_code: /hash mismatch|missing|not found/i.test(error.message) ? 'terminal_input' : 'retryable_provider',
                heartbeat_at: new Date().toISOString(),
                finished_at: new Date().toISOString(),
            });
        });
        if (rethrowOnError && !/hash mismatch|missing from production store|submission not found/i.test(error.message)) throw error;
    } finally {
        if (jobHeartbeat) clearInterval(jobHeartbeat);
        await rawObject?.cleanup?.().catch(() => {});
        processingSubmissions.delete(submissionId);
    }
};

// AUTO_ADVANCED closes the capture→enrichment loop: when on (default), every
// finalized capture flows finalize → Phase 1 → Phase 2 automatically. Turn it
// off (AUTO_ADVANCED=false) to make Phase 2 manual-only — each auto-run fires a
// paid Demucs/Groq pass, so it's a per-capture cost knob, not free.
const AUTO_ADVANCED = String(process.env.AUTO_ADVANCED ?? 'true').toLowerCase() !== 'false';

const inlineQueueQuickIdentify = (submissionId) => {
    setTimeout(() => {
        quickIdentifySubmission(submissionId)
            .then(async () => {
                // Chain Phase 2 only after quick-ID has fully resolved — its
                // `finally` has already released the shared processingSubmissions
                // guard, so runAdvancedProcessing's re-entrancy check passes
                // cleanly. Flow on only from a clean quick-ID result; a 'failed'
                // (e.g. hash mismatch) must not be re-run. Inline mode keeps the
                // old minimal durability: a restart drops this chain (the queue
                // mode's reconciler is the fix; inline recovery stays the batch
                // admin endpoint).
                if (!AUTO_ADVANCED) return;
                const data = await readPilotData({ submissionId });
                const sub = prodFindSubmission(data, submissionId);
                if (sub && (sub.status === 'identified' || sub.status === 'needs_advanced')) {
                    queueAdvancedProcessing(submissionId);
                }
            })
            .catch((error) => {
                console.error('Queued quick-ID failed:', error);
            });
    }, 0);
};

// Dispatcher — see queueAdvancedProcessing below for the mode semantics.
const queueQuickIdentify = (submissionId) => {
    if (pipelineMode() === 'queue') {
        enqueueQuickId(submissionId).catch((error) => {
            noteEnqueueFailure();
            console.error(`[pipeline] enqueue quick-id failed for ${submissionId}: ${error.message}`);
            if (!isDirectPilotPg() && process.env.NODE_ENV !== 'production') inlineQueueQuickIdentify(submissionId);
        });
        return;
    }
    inlineQueueQuickIdentify(submissionId);
};

// ─── Phase 2: Advanced processing (deferred / manual, heavy) ───
// The full forensic pass — Demucs (local or Replicate), multi-pass
// fingerprinting, source/visual/application analysis, and declared-context
// reconciliation. Triggered later/on-demand, NOT during capture. ENRICHES the
// Phase 1 quick-ID report in place (processing_stage 'quick_id' → 'full') rather
// than inserting a second report.
// options.rethrowOnError: the queue worker sets this so pg-boss sees the
// failure and applies retry/dead-letter policy. The inline path keeps the
// swallow-and-record behavior (fire-and-forget has nowhere to rethrow to).
// Failure is always recorded on the submission + job row first, either way.
const runAdvancedProcessing = async (submissionId, { rethrowOnError = false, jobContext = null } = {}) => {
    if (processingSubmissions.has(submissionId)) {
        return;
    }
    processingSubmissions.add(submissionId);

    let jobId = null;
    let alreadyComplete = false;
    let rawObject = null;
    let jobHeartbeat = null;

    try {
        // Mark in-progress and create a processing_jobs row.
        await mutatePilotData({ submissionId }, (draft) => {
            let job = jobContext?.runId
                ? draft.production?.processing_jobs?.find((entry) => entry.id === jobContext.runId)
                : null;
            if (job && jobContext?.inputSha256 && job.input_fingerprint && job.input_fingerprint !== jobContext.inputSha256) {
                throw new Error('Pipeline input fingerprint changed for an existing stage run');
            }
            if (job?.status === 'done') {
                jobId = job.id;
                alreadyComplete = true;
                return;
            }
            const sub = prodFindSubmission(draft, submissionId);
            if (sub) {
                sub.status = 'processing';
                sub.updated_at = new Date().toISOString();
            }
            if (!job) {
                job = prodInsertProcessingJob(draft, {
                    submission_id: submissionId,
                    job_type: 'full_pipeline',
                    provider: 'internal',
                    status: 'running',
                    started_at: new Date().toISOString(),
                    stage_version: jobContext?.stageVersion || 1,
                    input_fingerprint: jobContext?.inputSha256 || null,
                    idempotency_key: jobContext?.idempotencyKey || null,
                });
            }
            Object.assign(job, {
                status: 'running',
                started_at: job.started_at || new Date().toISOString(),
                attempt_count: Number(job.attempt_count || 0) + 1,
                heartbeat_at: new Date().toISOString(),
                worker_instance_id: process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`,
                error_code: null,
                error_message: null,
                updated_at: new Date().toISOString(),
            });
            jobId = job.id;
        });
        if (alreadyComplete) return;
        if (isDirectPilotPg() && jobId) {
            jobHeartbeat = setInterval(() => touchProcessingJobPg(jobId, process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`).catch(() => {}), 30000);
            jobHeartbeat.unref?.();
        }

        const data = await readPilotData({ submissionId, includeInstallHistory: true });
        const submission = prodFindSubmission(data, submissionId);
        if (!submission) {
            throw new Error('V2 submission not found');
        }

        // Resolve raw asset path from the production assets table.
        const rawAssetRow = data.production?.assets?.find(
            (a) => a.id === submission.raw_video_asset_id,
        ) || null;
        if (!rawAssetRow?.object_key) {
            throw new Error('Raw video asset missing from production store');
        }
        rawObject = isDirectPilotPg()
            ? await getObjectStorage().materialize(rawAssetRow.object_key)
            : { filePath: path.join(MEDIA_DIR, rawAssetRow.object_key), cleanup: async () => {} };
        const rawAssetPath = rawObject.filePath;

        // Optional bonus venue-photo asset (see captureProtocols.ts's bonusAsk)
        // — absent for most submissions. Resolved here (submission/data are
        // already in scope); read into a data URL and extracted below,
        // alongside the other Phase 2 AI passes. Never required for a report.
        const venuePhotoAssetRow = submission.venue_photo_asset_id
            ? (data.production?.assets?.find((a) => a.id === submission.venue_photo_asset_id) || null)
            : null;

        // Hash integrity check.
        if (submission.media_sha256) {
            const rawFileBuffer = await fs.readFile(rawAssetPath);
            const computedHash = crypto.createHash('sha256').update(rawFileBuffer).digest('hex');
            if (computedHash !== submission.media_sha256) {
                await mutatePilotData({ submissionId }, (draft) => {
                    prodUpdateSubmissionFields(draft, submissionId, { integrity_flag: 'hash_mismatch' });
                    if (jobId) prodUpdateProcessingJob(draft, jobId, { status: 'failed', error_message: 'hash_mismatch', finished_at: new Date().toISOString() });
                });
                throw new Error(`Media integrity check failed: hash mismatch (expected ${submission.media_sha256.slice(0, 12)}…)`);
            }
        }

        // Resolve the production venue row (upserted at capture-create time).
        const venueId = submission.selected_venue_context?.venue_id || null;
        const prodVenueRow = venueId
            ? (data.production?.venues?.find((v) => v.id === venueId) || null)
            : null;
        // Adapt to the shape Gemini helpers expect (camelCase subset).
        const venue = prodVenueRow ? {
            id: prodVenueRow.id,
            name: prodVenueRow.name,
            address: prodVenueRow.address,
            city: prodVenueRow.city,
            placeProviderId: prodVenueRow.place_provider_id,
        } : null;

        // Resolve capture session for offsets.
        const captureSession = data.production?.capture_sessions?.find(
            (cs) => cs.id === submission.capture_session_id,
        ) || null;

        const pipeline = await runEvidencePipeline({
            rawAssetPath,
            reference: submission.reference,
            submissionId,
            data,
            durationSeconds: submission.duration_seconds || 0,
            measuredStartOffsetMs: captureSession?.measured_start_offset_ms || 0,
            measuredEndOffsetMs: captureSession?.measured_end_offset_ms || 0,
            sourceClassifierMode: submission.capture_context?.source_classifier_mode || DEFAULT_SOURCE_CLASSIFIER_MODE,
            bestSongIdentity: null,
            venue,
            stageVersion: jobContext?.stageVersion || 1,
            rawAsset: rawAssetRow,
        });

        const {
            song,
            audioDeconstruction,
            audioAsset,
            frameAssets,
            extractedFrames,
            sourceAnalysis,
            peakWindows,
            forensicSummary,
            visualAnalysis,
            signageOcr,
        } = pipeline;

        // Bonus venue-photo extraction — separate from runEvidencePipeline
        // (it's a video-evidence function; the optional photo isn't its
        // concern). Best-effort like the other AI passes: a failure here
        // never fails the report, it just leaves venue_photo_extraction null.
        let venuePhotoExtraction = null;
        if (config.groq_key && venuePhotoAssetRow?.object_key) {
            try {
                const photoObject = isDirectPilotPg()
                    ? await getObjectStorage().materialize(venuePhotoAssetRow.object_key)
                    : { filePath: path.join(MEDIA_DIR, venuePhotoAssetRow.object_key), cleanup: async () => {} };
                const photoBuffer = await fs.readFile(photoObject.filePath);
                await photoObject.cleanup();
                const photoDataUrl = `data:${venuePhotoAssetRow.mime_type || 'image/jpeg'};base64,${photoBuffer.toString('base64')}`;
                venuePhotoExtraction = await generateVenuePhotoExtraction({
                    photoDataUrl,
                    captureProtocol: submission.capture_protocol,
                });
            } catch (error) {
                console.warn('Venue photo extraction skipped:', error.message);
            }
        }

        // Recommend-only venue corroboration (ported from the legacy case
        // pipeline). Re-fetches the same nearby-venues list the picker uses —
        // not just the snitcher's single selection — so an adjacent venue that
        // the picker under-surfaced is still scored against Wi-Fi/visual/BSSID
        // signals. Never overwrites venue_id/place_provider_id below; best
        // effort only, so a lookup failure must not fail the whole pipeline.
        let venueResolutionReview = null;
        try {
            const corroborationPoint = submission.geolocation_start || submission.geolocation_end;
            const availableProviders = getAvailableVenueProviders();
            if (corroborationPoint?.lat != null && corroborationPoint?.lng != null && availableProviders.length) {
                const provider = availableProviders[0];
                const ll = `${corroborationPoint.lat},${corroborationPoint.lng}`;
                const hacc = submission.geolocation_start_raw?.accuracy ?? submission.geolocation_end_raw?.accuracy ?? null;
                const nearbyCandidates = provider === PROVIDER_KEYS.googleMaps
                    ? await findGoogleNearbyVenues({ ll, hacc })
                    : await findFoursquareNearbyVenues({ ll, hacc });
                venueResolutionReview = buildVenueResolutionReviewV2({
                    submission,
                    venue: venue ? { ...venue, location: prodVenueRow?.location || null } : null,
                    nearbyCandidates,
                    visualSignageText: signageOcr?.detectedSignageText || '',
                    fingerprintRegistry: data.venueFingerprints || [],
                });
            }
        } catch (corroborationError) {
            console.warn('Venue resolution review skipped:', corroborationError.message);
        }

        // Build applicationAssessment with reduced context — no merchant/case/contributor
        // (those are Slice 3). buildApplicationAssessmentContext handles null gracefully
        // for those fields.
        const appAssessmentContext = buildApplicationAssessmentContext({
            data,
            report: {
                matchedTrackConfidence: Number(pipeline.bestSongIdentityRecord?.matchScore ?? (song ? 1 : 0)),
                deviceTrustBand: 'unscored',
                licenseAssessment: { status: 'unknown' },
            },
            submission: {
                durationSeconds: submission.duration_seconds || 0,
                measuredStartOffsetMs: captureSession?.measured_start_offset_ms || 0,
                measuredEndOffsetMs: captureSession?.measured_end_offset_ms || 0,
                geolocationStart: submission.geolocation_start,
                geolocationEnd: submission.geolocation_end,
                selectedVenue: submission.selected_venue_context,
                gpsTrack: submission.gps_track || null,
                gpsTrackAnalysis: submission.gps_track_analysis || null,
            },
            venue,
            merchant: null,
            caseRecord: null,
            contributor: null,
            sourceAnalysis,
            visualAnalysis: { ...visualAnalysis, peakWindows },
            forensicSummary,
            radioEvidence: submission.radio_context || null,
        });
        const applicationAssessment = config.groq_key
            ? await generateApplicationAssessment({ context: appAssessmentContext, frames: extractedFrames })
                .catch(() => buildFallbackApplicationAssessment(appAssessmentContext))
            : buildFallbackApplicationAssessment(appAssessmentContext);

        // Fuse the snitcher's DECLARED context (a claim) with the DETECTED
        // evidence. The LLM above reasoned on evidence only; reconcileContext
        // is the bounded, auditable overlay through which the declaration is
        // allowed to influence routing — never reward/legal. This is what makes
        // a private-looking-but-declared society event route to review instead
        // of being discarded, and what makes a contradicting claim light up.
        const reconciliation = reconcileContext({
            declared: submission.capture_context?.declared,
            detected: {
                sourceClass: sourceAnalysis?.sourceClass,
                visualPlaybackContext: visualAnalysis?.playbackContext,
                locationContext: applicationAssessment?.locationContext,
                privateSpaceRisk: applicationAssessment?.privateSpaceRisk,
            },
        });

        // Deterministic disposition overlay on top of the LLM's evidence-based
        // recommendation, recorded explicitly so the influence is auditable.
        let finalApplicationAssessment = applicationAssessment;
        if (reconciliation.dispositionOverride && applicationAssessment) {
            finalApplicationAssessment = {
                ...applicationAssessment,
                recommendedDisposition: reconciliation.dispositionOverride,
                contextOverlayApplied: true,
                priorityEscalated: reconciliation.priorityEscalated,
                reasons: reconciliation.reviewReason
                    ? [reconciliation.reviewReason, ...(applicationAssessment.reasons || [])]
                    : (applicationAssessment.reasons || []),
            };
        }

        // AI review brief — runs over the structured signals just assembled
        // (no raw media). It explains and flags coherence/conflicts for the
        // human analyst; it never decides. unresolvedFields mirrors the
        // contract's D3 ownership so the brief surfaces the right human actions.
        const unresolvedFields = [
            { field: 'matched_track_id', owner: 'pipeline' },
            ...(prodVenueRow ? [] : [{ field: 'venue_id', owner: 'pipeline' }]),
            { field: 'rights_owner_org_id', owner: 'analyst' },
            { field: 'merchant_master_id', owner: 'analyst' },
        ];
        const aiReviewBrief = config.groq_key
            ? await generateAiReviewBrief({
                context: buildReviewBriefContext({
                    song,
                    declared: submission.capture_context?.declared,
                    sourceAnalysis,
                    visualAnalysis,
                    signageOcr,
                    venueResolutionReview,
                    reconciliation,
                    selectedVenue: submission.selected_venue_context,
                    unresolvedFields,
                }),
            }).catch((error) => {
                console.error('AI review brief failed:', error);
                return buildFallbackReviewBrief();
            })
            : buildFallbackReviewBrief();

        // ISRC resolution for Phase 2 — same logic as Phase 1 but we may now have a
        // stronger song candidate from Demucs-separated audio. If Phase 1 already
        // resolved the ISRC it will be on the existing report; we only re-lookup if
        // the song identity changed (different title/artist from the heavier pass).
        let p2IsrcResult = null;
        if (song) {
            const acrIsrc = song.external_ids?.isrc || null;
            if (acrIsrc) {
                p2IsrcResult = { isrc: acrIsrc, mbid: null, source: 'acrcloud' };
            } else {
                const mb = await lookupMusicBrainzIsrc(song.title, song.artist);
                if (mb) p2IsrcResult = { isrc: mb.isrc, mbid: mb.mbid, source: 'musicbrainz' };
            }
        }

        await mutatePilotData({ submissionId }, async (draft, client) => {
            const reportCreatedAt = new Date().toISOString();
            // Enrich the Phase 1 quick-ID report in place; insert only if none
            // exists (e.g. a submission that skipped Phase 1).
            const existingReport = (prodFindSubmission(draft, submissionId)?.report_ids || [])
                .map((rid) => draft.production?.reports?.find((r) => r.id === rid))
                .find(Boolean)
                || draft.production?.reports?.find((r) => r.submission_id === submissionId)
                || null;

            // Use ISRC from Phase 2 if found, fall back to what Phase 1 stored.
            const resolvedIsrc = p2IsrcResult?.isrc || existingReport?.isrc || null;
            const resolvedMbid = p2IsrcResult?.mbid || existingReport?.musicbrainz_id || null;
            const resolvedIsrcSource = p2IsrcResult ? `isrc_resolved_via_${p2IsrcResult.source}` : (existingReport?.isrc ? 'isrc_from_phase1' : null);

            // Song: prefer the heavy multi-pass result; otherwise keep whatever
            // Phase 1's quick pass already found on the report.
            const songFields = song ? {
                matched_track_confidence: Number(pipeline.bestSongIdentityRecord?.matchScore ?? 1),
                title: song.title || 'Unknown Track',
                artist: song.artist || 'Unknown Artist',
                label: song.label || 'Unknown Label',
                rights_org: song.rights_org || null,
                isrc: resolvedIsrc,
                upc: song.external_ids?.upc || existingReport?.upc || null,
                musicbrainz_id: resolvedMbid,
                matched_track_id: resolvedMbid || null,
            } : (existingReport && existingReport.title !== 'Unknown Track' ? {} : {
                matched_track_confidence: 0,
                title: 'Unknown Track',
                artist: 'Unknown Artist',
                label: 'Unknown Label',
            });

            // CRM evidence contract (see reportContract.js). D3 ownership:
            // venue_id is pipeline-owned; matched_track_id is resolved if ISRC
            // lookup succeeded (MusicBrainz / ACRCloud); rights_owner + merchant
            // remain analyst-owned for the pilot.
            const venueResolution = prodVenueRow
                ? makeResolution({
                    owner: RESOLUTION_OWNER.PIPELINE,
                    status: RESOLUTION_STATUS.RESOLVED,
                    reason: 'selected_venue_matched_registry',
                    value: prodVenueRow.id,
                    resolvedAt: new Date().toISOString(),
                })
                : makeResolution({
                    owner: RESOLUTION_OWNER.PIPELINE,
                    status: RESOLUTION_STATUS.UNRESOLVED,
                    reason: 'no_registry_match_for_selected_venue',
                });
            const matchedTrackResolution = resolvedIsrc
                ? makeResolution({
                    owner: RESOLUTION_OWNER.PIPELINE,
                    status: RESOLUTION_STATUS.RESOLVED,
                    reason: resolvedIsrcSource,
                    value: resolvedMbid || resolvedIsrc,
                    resolvedAt: new Date().toISOString(),
                })
                : defaultMatchedTrackResolution();
            const rightsOwnerResolution = defaultRightsOwnerResolution();
            const merchantResolution = defaultMerchantResolution();
            const crmReadiness = buildCrmReadiness({
                submissionId,
                matchedTrackResolution,
                venueResolution,
                rightsOwnerResolution,
                merchantResolution,
            });

            const fullFields = {
                venue_id: prodVenueRow?.id || null,
                place_provider_id: prodVenueRow?.place_provider_id || null,
                processing_stage: 'full',
                forensic_summary: forensicSummary,
                source_analysis: sourceAnalysis,
                visual_analysis: { ...visualAnalysis, peakWindows, signageOcr },
                venue_photo_extraction: venuePhotoExtraction,
                application_assessment: finalApplicationAssessment,
                // Deprecated: kept for legacy readers. license_verdict is the
                // honest contract field — never "infringement", only assessed/
                // not_assessed/unknown with a reason.
                license_assessment: { status: 'unknown', source: 'pending' },
                license_verdict: { status: 'not_assessed', reason: 'license_registry_not_connected' },
                space_class: reconciliation.spaceClass,
                context_reconciliation: reconciliation,
                venue_resolution_review: venueResolutionReview,
                matched_track_resolution: matchedTrackResolution,
                venue_resolution: venueResolution,
                rights_owner_resolution: rightsOwnerResolution,
                merchant_resolution: merchantResolution,
                case_grouping_key: submissionId,
                crm_readiness: crmReadiness,
                ai_review_brief: aiReviewBrief,
                // Persist the Demucs result + peak-frame asset ids onto the
                // report (not just the job log) so the CRM can resolve stems and
                // frames to /media URLs. audioDeconstruction.stems carries the
                // {stem, assetId} linkage built in buildAudioDeconstructionRecord.
                audio_deconstruction: audioDeconstruction,
                frame_asset_ids: frameAssets.map((a) => a.productionId),
                ...songFields,
            };

            let reportRow;
            if (existingReport) {
                reportRow = prodUpdateReportFields(draft, existingReport.id, fullFields);
            } else {
                reportRow = prodInsertReport(draft, {
                    reference: createReference('REP'),
                    submission_id: submissionId,
                    matched_track_id: null,
                    rights_owner_org_id: null,
                    rights_type: null,
                    device_trust_band: 'unscored',
                    analyst_status: 'unreviewed',
                    export_status: 'not_exported',
                    merchant_master_id: null,
                    created_at: reportCreatedAt,
                    updated_at: reportCreatedAt,
                    title: 'Unknown Track',
                    artist: 'Unknown Artist',
                    label: 'Unknown Label',
                    ...fullFields,
                });
            }
            reportRow.assertion_provenance = buildReportAssertionProvenance(
                reportRow,
                reportRow.assertion_provenance,
                { submission: draft.production?.submissions?.find((entry) => entry.id === submissionId) || null },
            );

            prodUpdateSubmissionFields(draft, submissionId, {
                status: 'ready',
                derived_audio_asset_id: audioAsset.productionId,
                report_ids: [reportRow.id],
            });

            if (jobId) {
                prodUpdateProcessingJob(draft, jobId, {
                    report_id: reportRow.id,
                    output_asset_ids: [audioAsset.productionId, ...frameAssets.map((a) => a.productionId)],
                    response_payload: {
                        song_identified: Boolean(song),
                        song_title: song?.title || null,
                        source_class: sourceAnalysis?.sourceClass || null,
                        space_class: reconciliation.spaceClass,
                        declaration_agreement: reconciliation.agreement,
                        frame_count: frameAssets.length,
                        audio_deconstruction: audioDeconstruction,
                    },
                    status: 'done',
                    heartbeat_at: new Date().toISOString(),
                    finished_at: new Date().toISOString(),
                });
            }
            if (client) {
                const version = await recordReportVersion(client, {
                    report: reportRow,
                    submissionId,
                    assertionProvenance: reportRow.assertion_provenance,
                    reason: 'advanced_processing_completed',
                });
                reportRow.report_evidence_hash = version.report_sha256;
                reportRow.report_evidence_version = version.version_no;
                await appendCustodyEvent(client, {
                    submissionId,
                    eventType: CUSTODY_EVENT.REPORT_VERSIONED,
                    actorType: 'worker',
                    actorId: process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`,
                    objectType: 'report',
                    objectId: reportRow.id,
                    objectSha256: version.report_sha256,
                    idempotencyKey: `${jobContext?.idempotencyKey || jobId}:report-version`,
                    payload: { version_no: version.version_no, reason: 'advanced_processing_completed' },
                });
                await appendStructuredEvent(client, {
                    eventType: 'pipeline_stage_completed',
                    aggregateType: 'submission',
                    aggregateId: submissionId,
                    actorType: 'worker',
                    actorId: process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`,
                    idempotencyKey: `${jobContext?.idempotencyKey || jobId}:completed`,
                    payload: { stage: 'advanced', stage_version: jobContext?.stageVersion || 1, run_id: jobId },
                });
            }
        });
    } catch (error) {
        console.error('V2 submission processing failed:', error);
        await mutatePilotData({ submissionId }, (draft) => {
            prodUpdateSubmissionFields(draft, submissionId, { status: 'failed' });
            if (jobId) {
                prodUpdateProcessingJob(draft, jobId, {
                    status: 'failed',
                    error_message: error.message,
                    error_code: /hash mismatch|missing|not found/i.test(error.message) ? 'terminal_input' : 'retryable_provider',
                    heartbeat_at: new Date().toISOString(),
                    finished_at: new Date().toISOString(),
                });
            }
        });
        if (rethrowOnError && !/hash mismatch|missing from production store|submission not found/i.test(error.message)) {
            throw error;
        }
    } finally {
        if (jobHeartbeat) clearInterval(jobHeartbeat);
        await rawObject?.cleanup?.().catch(() => {});
        processingSubmissions.delete(submissionId);
    }
};

const inlineQueueAdvancedProcessing = (submissionId) => {
    setTimeout(() => {
        runAdvancedProcessing(submissionId).catch((error) => {
            console.error('Queued advanced processing failed:', error);
        });
    }, 0);
};

// Dispatcher: durable pg-boss queue when PIPELINE_MODE=queue (default with
// DATABASE_URL), legacy in-process behavior otherwise. On an enqueue failure
// the capture must still process — fall back inline rather than strand it
// (the reconciler would eventually catch it, but why wait).
const queueAdvancedProcessing = async (submissionId, { forceNewVersion = false } = {}) => {
    if (isDirectPilotPg()) {
        await ensurePipelineIntentPg({ submissionId, stage: 'advanced', forceNewVersion });
        publishPendingOutboxSoon();
        return;
    }
    if (pipelineMode() === 'queue') {
        await enqueueAdvanced(submissionId).catch((error) => {
            noteEnqueueFailure();
            console.error(`[pipeline] enqueue advanced failed for ${submissionId}: ${error.message}`);
            if (!isDirectPilotPg() && process.env.NODE_ENV !== 'production') inlineQueueAdvancedProcessing(submissionId);
        });
        return;
    }
    inlineQueueAdvancedProcessing(submissionId);
};

// ─── Queue-worker job entrypoints (exported; consumed by jobQueue worker) ───
// runQuickIdJob: quick-ID never throws for "song not found" (that legitimately
// becomes needs_advanced — Phase 2 is the retry for identification). The
// durable Phase 1 → Phase 2 chain lives HERE, replacing the old in-memory
// .then() chain that a restart dropped.
export const runQuickIdJob = async (submissionId, jobContext = null) => {
    await quickIdentifySubmission(submissionId, { jobContext, rethrowOnError: true });
    if (!AUTO_ADVANCED) return;
    const data = await readPilotData({ submissionId });
    const sub = prodFindSubmission(data, submissionId);
    if (sub && (sub.status === 'identified' || sub.status === 'needs_advanced')) {
        if (isDirectPilotPg()) {
            await ensurePipelineIntentPg({ submissionId, stage: 'advanced', forceNewVersion: false });
            publishPendingOutboxSoon();
        } else {
            await enqueueAdvanced(submissionId);
        }
    }
};

// runAdvancedJob: rethrows so pg-boss applies retry/backoff and, after
// retryLimit, dead-letters the job (visible on /api/admin/v2/pipeline).
export const runAdvancedJob = async (submissionId, jobContext = null) => {
    await runAdvancedProcessing(submissionId, { rethrowOnError: true, jobContext });
};


// buildSignedSessionPayload and buildMobileSignedFinalizePayload now live in
// signedPayloadContract.js (shared contract with the mobile client — see the
// contract test before touching them).


// ─────────────────────────────────────────────────────────────────────────────
// Re-exports for index.js (routes + rescore path). index → pipeline only.
// runQuickIdJob / runAdvancedJob carry their own `export const` above.
// ─────────────────────────────────────────────────────────────────────────────
export {
    AUTO_ADVANCED,
    queueQuickIdentify,
    queueAdvancedProcessing,
    lookupMusicBrainzIsrc,
    extractAudioFromFile,
    requestAudioDeconstruction,
    buildAudioDeconstructionRecord,
    buildFallbackVisualAnalysis,
    buildApplicationAssessmentContext,
    buildFallbackApplicationAssessment,
    findGoogleNearbyVenues,
    findFoursquareNearbyVenues,
    cleanString,
    getLatestRadioEntry,
    isUsableWifiCue,
    scoreVenueResolutionCandidates,
    summarizeRadioEntry,
};
