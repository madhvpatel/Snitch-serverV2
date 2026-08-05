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
import { evaluateLightweightFingerprintRun } from '../lib/fingerprint.js';
import {
    buildFusedSourceTaxonomy,
    runDeterministicLightweightAnalysis,
} from '../audio/lightweight.js';
import {
    AUDIO_SCORE_CONTRACT_VERSION,
    AUDIO_STAGE_CONTRACTS,
    DEFAULT_AUDIO_POLICY,
    buildIdentityCandidate,
    preserveIdentityCandidates,
    shouldEscalateToAdvanced,
} from '../audio/contracts.js';
import { markProviderAttemptsSelected } from '../audio/providerTelemetry.js';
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
// snitcher a provider identity candidate. No Demucs, source/visual/application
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
        const audioSha256 = crypto.createHash('sha256').update(audioBuffer).digest('hex');
        let identityStage = AUDIO_STAGE_CONTRACTS.QUICK.name;
        let lightweightAnalysis = null;
        let matchedFingerprintCandidate = null;
        let songResult = acrConfigured
            ? await resolveSongIdentity(audioBuffer, {
                filename: `${submission.reference}.wav`,
                contentType: 'audio/wav',
                providerContext: {
                    stage: AUDIO_STAGE_CONTRACTS.QUICK.name,
                    stageVersion: AUDIO_STAGE_CONTRACTS.QUICK.version,
                    runId: jobId,
                    submissionId,
                    inputAssetId: rawAssetRow.id,
                    inputSha256: audioSha256,
                    passLabel: 'raw_full_clip',
                },
            })
                .catch((err) => ({ ok: false, error: err.message }))
            : { ok: false, error: 'ACRCloud not configured' };
        if (!songResult.ok) {
            try {
                lightweightAnalysis = runDeterministicLightweightAnalysis(audioBuffer, {
                    sourceClassifierMode: submission.capture_context?.source_classifier_mode || DEFAULT_SOURCE_CLASSIFIER_MODE,
                });
                if (acrConfigured && lightweightAnalysis.technicallyUsable) {
                    try {
                        const lightweightRun = await evaluateLightweightFingerprintRun({
                            audioBuffer,
                            reference: submission.reference,
                            maxProviderCalls: DEFAULT_AUDIO_POLICY.lightweightAcrWindowMaxCalls,
                            providerContext: {
                                stage: AUDIO_STAGE_CONTRACTS.LIGHTWEIGHT.name,
                                stageVersion: AUDIO_STAGE_CONTRACTS.LIGHTWEIGHT.version,
                                runId: jobId,
                                submissionId,
                                inputAssetId: rawAssetRow.id,
                                inputSha256: audioSha256,
                            },
                        });
                        if (lightweightRun.result?.ok) {
                            songResult = lightweightRun.result;
                            identityStage = AUDIO_STAGE_CONTRACTS.LIGHTWEIGHT.name;
                            matchedFingerprintCandidate = lightweightRun.matchedCandidate;
                        }
                    } catch (providerError) {
                        lightweightAnalysis.providerLookup = {
                            status: 'unavailable',
                            errorClass: providerError.errorClass || 'provider_error',
                        };
                    }
                }
            } catch {
                lightweightAnalysis = {
                    contractVersion: 'lightweight-audio-v1',
                    technicallyUsable: false,
                    technicalReason: 'analysis_failed',
                    errorClass: 'deterministic_analysis_error',
                };
            }
        }
        const song = songResult.ok ? songResult.data : null;
        const recordedMasterEvidence = song ? {
            matchEstablished: true,
            provider: 'acrcloud',
            isrc: song.external_ids?.isrc || null,
            title: song.title || null,
            artist: song.artist || null,
        } : null;

        // Source analysis is an independent evidence dimension and must run for
        // quick matches too. A fingerprint may establish recorded-master
        // presence, but buildFusedSourceTaxonomy deliberately never uses it to
        // change the physical emitter selected by the audio DSP.
        if (!lightweightAnalysis) {
            try {
                lightweightAnalysis = runDeterministicLightweightAnalysis(audioBuffer, {
                    sourceClassifierMode: submission.capture_context?.source_classifier_mode || DEFAULT_SOURCE_CLASSIFIER_MODE,
                    recordedMasterEvidence,
                });
            } catch {
                lightweightAnalysis = {
                    contractVersion: 'lightweight-audio-v1',
                    technicallyUsable: false,
                    technicalReason: 'analysis_failed',
                    errorClass: 'deterministic_analysis_error',
                };
            }
        } else if (recordedMasterEvidence && lightweightAnalysis.sourceAssist) {
            lightweightAnalysis.sourceAssist.taxonomy = buildFusedSourceTaxonomy({
                sourceClass: lightweightAnalysis.sourceAssist.sourceClass,
                recordedMasterEvidence,
            });
        }

        // ISRC resolution: prefer ACRCloud's own external_ids (free, instant), fall
        // back to MusicBrainz if not present. Both are pipeline-owned per D3.
        let isrcResult = null;
        if (song) {
            const acrIsrc = song.external_ids?.isrc || null;
            if (acrIsrc) {
                isrcResult = { isrc: acrIsrc, mbid: null, source: 'acrcloud' };
            } else {
                const mb = await lookupMusicBrainzIsrc(song.title, song.artist, {
                    stage: identityStage,
                    stageVersion: identityStage === AUDIO_STAGE_CONTRACTS.QUICK.name
                        ? AUDIO_STAGE_CONTRACTS.QUICK.version
                        : AUDIO_STAGE_CONTRACTS.LIGHTWEIGHT.version,
                    runId: jobId,
                    submissionId,
                    inputAssetId: rawAssetRow.id,
                    inputSha256: audioSha256,
                });
                if (mb) isrcResult = { isrc: mb.isrc, mbid: mb.mbid, source: 'musicbrainz' };
            }
        }
        const matchedTrackResolution = song
            ? makeResolution({
                owner: RESOLUTION_OWNER.PIPELINE,
                status: RESOLUTION_STATUS.UNRESOLVED,
                reason: 'provider_identity_candidate_requires_catalog_resolution',
            })
            : defaultMatchedTrackResolution();

        await mutatePilotData({ submissionId }, async (draft, client) => {
            const reportCreatedAt = new Date().toISOString();
            const existingReport = draft.production?.reports?.find((entry) => entry.submission_id === submissionId) || null;
            const newCandidate = buildIdentityCandidate({
                song: song ? {
                    ...song,
                    external_ids: {
                        ...(song.external_ids || {}),
                        ...(isrcResult?.isrc ? { isrc: isrcResult.isrc } : {}),
                        ...(isrcResult?.mbid ? { musicbrainz: isrcResult.mbid } : {}),
                    },
                } : null,
                stage: identityStage,
                runId: jobId,
                provider: 'acrcloud',
                modelRevision: process.env.ACRCLOUD_MODEL_REVISION || 'host-managed',
                inputSha256: audioSha256,
                window: matchedFingerprintCandidate ? {
                    startMs: Math.round(matchedFingerprintCandidate.startSeconds * 1000),
                    endMs: Math.round(matchedFingerprintCandidate.endSeconds * 1000),
                } : null,
                passLabel: matchedFingerprintCandidate ? 'raw_peak_window' : 'raw_full_clip',
                dspRankingScore: matchedFingerprintCandidate?.score ?? null,
                providerAttemptIds: songResult.providerAttemptIds || [],
                createdAt: reportCreatedAt,
            });
            const identityCandidates = preserveIdentityCandidates({
                existingCandidates: existingReport?.audio_identity_candidates || [],
                existingSelectedId: existingReport?.selected_audio_candidate_id || null,
                newCandidate,
            });
            const selectedIdentity = identityCandidates.selectedCandidate;
            const selectedProviderScore = selectedIdentity?.scores?.providerScore?.value ?? null;
            const selectedDspScore = selectedIdentity?.scores?.dspRankingScore?.value ?? null;
            const selectedIsNewCandidate = selectedIdentity?.id && selectedIdentity.id === newCandidate?.id;
            const reportFields = {
                reference: createReference('REP'),
                submission_id: submissionId,
                processing_stage: 'quick_id',
                matched_track_confidence: Number(selectedProviderScore ?? existingReport?.matched_track_confidence ?? 0),
                matched_track_provider_score: selectedProviderScore,
                matched_track_dsp_ranking_score: selectedDspScore,
                matched_track_calibrated_probability: null,
                audio_score_contract_version: AUDIO_SCORE_CONTRACT_VERSION,
                audio_identity_candidates: identityCandidates.candidates,
                selected_audio_candidate_id: identityCandidates.selectedCandidateId,
                audio_candidate_conflict: identityCandidates.conflict,
                audio_escalation_policy: {
                    ...DEFAULT_AUDIO_POLICY,
                    quickResolved: Boolean(song),
                    lightweightExecuted: Boolean(lightweightAnalysis),
                    technicallyUsable: lightweightAnalysis?.technicallyUsable ?? null,
                },
                title: selectedIdentity?.title || existingReport?.title || 'Unknown Track',
                artist: selectedIdentity?.artist || existingReport?.artist || 'Unknown Artist',
                label: selectedIdentity?.label || existingReport?.label || 'Unknown Label',
                rights_org: existingReport?.rights_org || null,
                isrc: selectedIsNewCandidate ? (isrcResult?.isrc || null) : (existingReport?.isrc || null),
                musicbrainz_id: selectedIsNewCandidate ? (isrcResult?.mbid || null) : (existingReport?.musicbrainz_id || null),
                // Provider/MB identifiers remain candidates. Only the rights
                // resolution workflow may set resolved_recording_id.
                matched_track_id: existingReport?.matched_track_id || null,
                matched_track_resolution: existingReport?.matched_track_id
                    ? existingReport.matched_track_resolution
                    : matchedTrackResolution,
                source_analysis: lightweightAnalysis?.sourceAssist || existingReport?.source_analysis || null,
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
                status: selectedIdentity ? 'identified' : 'needs_advanced',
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
                        candidate_only: true,
                        provider_score: Number(song?.matchScore ?? 0),
                        provider_score_scale: '0-100',
                        calibrated_probability: null,
                        score_contract_version: AUDIO_SCORE_CONTRACT_VERSION,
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
        if (songResult.providerAttemptIds?.length && song) {
            const selected = (await readPilotData({ submissionId })).production?.reports
                ?.find((entry) => entry.submission_id === submissionId);
            const candidate = selected?.audio_identity_candidates
                ?.find((entry) => entry.id === selected.selected_audio_candidate_id);
            await markProviderAttemptsSelected({
                attemptIds: songResult.providerAttemptIds,
                candidateId: candidate?.id || null,
                reason: candidate?.selectionReason || 'selected_identity_candidate',
                reportId: selected?.id || null,
            });
        }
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

// Advanced processing is opt-in. Historical paired aggregates show one net
// identity rescue across 33 reports, so unconditional Demucs is not justified.
const AUTO_ADVANCED = String(process.env.AUTO_ADVANCED ?? 'false').toLowerCase() === 'true';
const AUTO_ADVANCED_POLICY_APPROVED = String(process.env.AUTO_ADVANCED_POLICY_APPROVED ?? 'false').toLowerCase() === 'true';

const getAutomaticEscalationDecision = (data, submissionId) => {
    const sub = prodFindSubmission(data, submissionId);
    const report = data.production?.reports?.find((entry) => entry.submission_id === submissionId) || null;
    return {
        sub,
        decision: shouldEscalateToAdvanced({
            identityResolved: Boolean(report?.selected_audio_candidate_id || (report?.title && report.title !== 'Unknown Track')),
            technicallyUsable: report?.audio_escalation_policy?.technicallyUsable === true,
            autoAdvanced: AUTO_ADVANCED,
            authorizedAnalystRequest: false,
            policyOrCaseValuePermits: AUTO_ADVANCED_POLICY_APPROVED,
            providerBudgetAvailable: true, // hard enforcement occurs at each provider adapter
        }),
    };
};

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
                const data = await readPilotData({ submissionId });
                const { sub, decision } = getAutomaticEscalationDecision(data, submissionId);
                if (sub?.status === 'needs_advanced' && decision.escalate) {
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
        const preflightReport = data.production?.reports?.find((entry) => entry.submission_id === submissionId) || null;
        const authorizedAnalystRequest = jobContext?.authorizedAnalystRequest === true;
        const automaticDecision = shouldEscalateToAdvanced({
            identityResolved: Boolean(preflightReport?.selected_audio_candidate_id || (preflightReport?.title && preflightReport.title !== 'Unknown Track')),
            // Preserve "not measured" as null. An authorized analyst run may
            // establish technical usability itself; only an explicit false
            // should prevent it from running.
            technicallyUsable: preflightReport?.audio_escalation_policy?.technicallyUsable ?? null,
            autoAdvanced: AUTO_ADVANCED,
            authorizedAnalystRequest,
            policyOrCaseValuePermits: AUTO_ADVANCED_POLICY_APPROVED,
            providerBudgetAvailable: true,
        });
        if (!automaticDecision.escalate) {
            await mutatePilotData({ submissionId }, (draft) => {
                prodUpdateSubmissionFields(draft, submissionId, {
                    status: preflightReport?.title && preflightReport.title !== 'Unknown Track'
                        ? 'identified'
                        : 'needs_advanced',
                });
                if (jobId) prodUpdateProcessingJob(draft, jobId, {
                    status: 'done',
                    response_payload: {
                        skipped: true,
                        skip_reason: automaticDecision.reason,
                        provider_calls: 0,
                    },
                    heartbeat_at: new Date().toISOString(),
                    finished_at: new Date().toISOString(),
                });
            });
            return;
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
        const quickReport = data.production?.reports?.find((entry) => entry.submission_id === submissionId) || null;
        const quickCandidate = quickReport?.audio_identity_candidates
            ?.find((entry) => entry.id === quickReport.selected_audio_candidate_id)
            || quickReport?.audio_identity_candidates?.find((entry) => entry.selected)
            || null;
        const initialQuickSong = quickCandidate ? {
            title: quickCandidate.title,
            artist: quickCandidate.artist,
            label: quickCandidate.label,
            matchScore: quickCandidate.scores?.providerScore?.value ?? quickReport?.matched_track_confidence ?? 0,
            external_ids: quickCandidate.externalIds || {},
            rights_org: null,
        } : (quickReport?.title && quickReport.title !== 'Unknown Track' ? {
            title: quickReport.title,
            artist: quickReport.artist,
            label: quickReport.label,
            matchScore: Number(quickReport.matched_track_provider_score ?? quickReport.matched_track_confidence ?? 0),
            external_ids: {
                ...(quickReport.isrc ? { isrc: quickReport.isrc } : {}),
                ...(quickReport.upc ? { upc: quickReport.upc } : {}),
            },
            rights_org: null,
        } : null);
        const initialBestSongIdentity = initialQuickSong ? {
            song: initialQuickSong,
            sourceType: 'quick_preserved',
            jobId: null,
            passLabel: 'raw_full_clip',
            matchScore: Number(initialQuickSong.matchScore || 0),
            matchedCandidate: null,
        } : null;

        const pipeline = await runEvidencePipeline({
            rawAssetPath,
            reference: submission.reference,
            submissionId,
            data,
            durationSeconds: submission.duration_seconds || 0,
            measuredStartOffsetMs: captureSession?.measured_start_offset_ms || 0,
            measuredEndOffsetMs: captureSession?.measured_end_offset_ms || 0,
            sourceClassifierMode: submission.capture_context?.source_classifier_mode || DEFAULT_SOURCE_CLASSIFIER_MODE,
            bestSongIdentity: initialBestSongIdentity,
            venue,
            stageVersion: jobContext?.stageVersion || 1,
            rawAsset: rawAssetRow,
            providerContext: {
                runId: jobId,
                reportId: quickReport?.id || null,
                submissionId,
                inputAssetId: rawAssetRow.id,
            },
            retainDerivedArtifacts: Boolean(
                jobContext?.authorizedAnalystRequest
                || quickReport?.analyst_status === 'in_review'
                || rawAssetRow.legal_hold_status === 'held'
            ),
            derivedRetentionReason: rawAssetRow.legal_hold_status === 'held'
                ? 'legal_hold'
                : jobContext?.authorizedAnalystRequest || quickReport?.analyst_status === 'in_review'
                    ? 'authorized_active_review'
                    : null,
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
            advancedSong,
            matchedFingerprintCandidate,
            identityProviderAttemptIds,
            demucsProviderAttemptIds,
            audioBuffer,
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
        if (advancedSong) {
            const acrIsrc = advancedSong.external_ids?.isrc || null;
            if (acrIsrc) {
                p2IsrcResult = { isrc: acrIsrc, mbid: null, source: 'acrcloud' };
            } else {
                const mb = await lookupMusicBrainzIsrc(advancedSong.title, advancedSong.artist, {
                    stage: AUDIO_STAGE_CONTRACTS.ADVANCED.name,
                    stageVersion: AUDIO_STAGE_CONTRACTS.ADVANCED.version,
                    runId: jobId,
                    submissionId,
                    reportId: quickReport?.id || null,
                    inputAssetId: rawAssetRow.id,
                    inputSha256: crypto.createHash('sha256').update(audioBuffer).digest('hex'),
                });
                if (mb) p2IsrcResult = { isrc: mb.isrc, mbid: mb.mbid, source: 'musicbrainz' };
            }
        }

        let advancedSelection = null;
        await mutatePilotData({ submissionId }, async (draft, client) => {
            const reportCreatedAt = new Date().toISOString();
            // Enrich the Phase 1 quick-ID report in place; insert only if none
            // exists (e.g. a submission that skipped Phase 1).
            const existingReport = (prodFindSubmission(draft, submissionId)?.report_ids || [])
                .map((rid) => draft.production?.reports?.find((r) => r.id === rid))
                .find(Boolean)
                || draft.production?.reports?.find((r) => r.submission_id === submissionId)
                || null;

            const legacyQuickCandidate = (
                existingReport?.title
                && existingReport.title !== 'Unknown Track'
                && !(existingReport.audio_identity_candidates || []).length
            ) ? buildIdentityCandidate({
                song: {
                    title: existingReport.title,
                    artist: existingReport.artist,
                    label: existingReport.label,
                    matchScore: Number(existingReport.matched_track_provider_score ?? existingReport.matched_track_confidence ?? 0),
                    external_ids: {
                        ...(existingReport.isrc ? { isrc: existingReport.isrc } : {}),
                        ...(existingReport.upc ? { upc: existingReport.upc } : {}),
                        ...(existingReport.musicbrainz_id ? { musicbrainz: existingReport.musicbrainz_id } : {}),
                    },
                },
                stage: AUDIO_STAGE_CONTRACTS.QUICK.name,
                provider: 'acrcloud',
                modelRevision: 'historical_unversioned',
                inputSha256: submission.media_sha256 || null,
                passLabel: 'legacy_quick_candidate',
                createdAt: existingReport.created_at || reportCreatedAt,
            }) : null;
            const advancedCandidate = buildIdentityCandidate({
                song: advancedSong ? {
                    ...advancedSong,
                    external_ids: {
                        ...(advancedSong.external_ids || {}),
                        ...(p2IsrcResult?.isrc ? { isrc: p2IsrcResult.isrc } : {}),
                        ...(p2IsrcResult?.mbid ? { musicbrainz: p2IsrcResult.mbid } : {}),
                    },
                } : null,
                stage: AUDIO_STAGE_CONTRACTS.ADVANCED.name,
                runId: jobId,
                provider: 'acrcloud',
                modelRevision: process.env.ACRCLOUD_MODEL_REVISION || 'host-managed',
                inputSha256: crypto.createHash('sha256').update(audioBuffer).digest('hex'),
                window: matchedFingerprintCandidate ? {
                    startMs: Math.round(matchedFingerprintCandidate.startSeconds * 1000),
                    endMs: Math.round(matchedFingerprintCandidate.endSeconds * 1000),
                } : null,
                passLabel: pipeline.bestSongIdentityRecord?.passLabel || 'original',
                dspRankingScore: matchedFingerprintCandidate?.score ?? null,
                providerAttemptIds: identityProviderAttemptIds,
                createdAt: reportCreatedAt,
            });
            const identityCandidates = preserveIdentityCandidates({
                existingCandidates: [
                    ...(existingReport?.audio_identity_candidates || []),
                    legacyQuickCandidate,
                ],
                existingSelectedId: existingReport?.selected_audio_candidate_id || legacyQuickCandidate?.id || null,
                newCandidate: advancedCandidate,
            });
            const selectedIdentity = identityCandidates.selectedCandidate;
            const fusedSourceAnalysis = sourceAnalysis ? {
                ...sourceAnalysis,
                taxonomy: buildFusedSourceTaxonomy({
                    sourceClass: sourceAnalysis.sourceClass,
                    recordedMasterEvidence: selectedIdentity ? {
                        matchEstablished: true,
                        provider: selectedIdentity.provider || 'acrcloud',
                        isrc: selectedIdentity.externalIds?.isrc || null,
                        title: selectedIdentity.title || null,
                        artist: selectedIdentity.artist || null,
                    } : null,
                }),
            } : null;
            const selectedIsAdvanced = selectedIdentity?.id && selectedIdentity.id === advancedCandidate?.id;
            advancedSelection = {
                selectedIsAdvanced: Boolean(selectedIsAdvanced),
                candidateId: advancedCandidate?.id || null,
                selectionReason: selectedIsAdvanced
                    ? 'first_resolved_candidate'
                    : identityCandidates.conflict
                        ? 'conflict_requires_analyst_review'
                        : 'advanced_candidate_not_selected',
            };
            const resolvedIsrc = selectedIsAdvanced
                ? (p2IsrcResult?.isrc || null)
                : (existingReport?.isrc || selectedIdentity?.externalIds?.isrc || null);
            const resolvedMbid = selectedIsAdvanced
                ? (p2IsrcResult?.mbid || null)
                : (existingReport?.musicbrainz_id || null);
            const songFields = selectedIdentity ? {
                matched_track_confidence: Number(selectedIdentity.scores?.providerScore?.value || 0),
                matched_track_provider_score: selectedIdentity.scores?.providerScore?.value ?? null,
                matched_track_dsp_ranking_score: selectedIdentity.scores?.dspRankingScore?.value ?? null,
                matched_track_calibrated_probability: null,
                audio_score_contract_version: AUDIO_SCORE_CONTRACT_VERSION,
                audio_identity_candidates: identityCandidates.candidates,
                selected_audio_candidate_id: identityCandidates.selectedCandidateId,
                audio_candidate_conflict: identityCandidates.conflict,
                title: selectedIdentity.title || 'Unknown Track',
                artist: selectedIdentity.artist || 'Unknown Artist',
                label: selectedIdentity.label || 'Unknown Label',
                rights_org: existingReport?.rights_org || null,
                isrc: resolvedIsrc,
                upc: selectedIdentity.externalIds?.upc || existingReport?.upc || null,
                musicbrainz_id: resolvedMbid,
                matched_track_id: existingReport?.matched_track_id || null,
            } : (existingReport && existingReport.title !== 'Unknown Track' ? {
                audio_identity_candidates: identityCandidates.candidates,
                selected_audio_candidate_id: identityCandidates.selectedCandidateId,
                audio_candidate_conflict: identityCandidates.conflict,
            } : {
                matched_track_confidence: 0,
                matched_track_provider_score: null,
                matched_track_dsp_ranking_score: null,
                matched_track_calibrated_probability: null,
                audio_score_contract_version: AUDIO_SCORE_CONTRACT_VERSION,
                audio_identity_candidates: identityCandidates.candidates,
                selected_audio_candidate_id: null,
                audio_candidate_conflict: false,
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
            const matchedTrackResolution = existingReport?.matched_track_id
                ? existingReport.matched_track_resolution
                : selectedIdentity
                    ? makeResolution({
                        owner: RESOLUTION_OWNER.PIPELINE,
                        status: RESOLUTION_STATUS.UNRESOLVED,
                        reason: identityCandidates.conflict
                            ? 'conflicting_provider_identity_candidates_require_analyst_review'
                            : 'provider_identity_candidate_requires_catalog_resolution',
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
                source_analysis: fusedSourceAnalysis ? {
                    ...fusedSourceAnalysis,
                    confidenceSemantics: 'uncalibrated_analyst_assistance',
                    calibratedProbability: null,
                } : null,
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
                audio_escalation_policy: {
                    ...DEFAULT_AUDIO_POLICY,
                    advancedRunId: jobId,
                    advancedReason: jobContext?.authorizedAnalystRequest
                        ? 'authorized_analyst_request'
                        : 'explicit_automatic_policy',
                    derivedAudioRetained: pipeline.derivedAudioRetained,
                    advancedIdentityRescue: pipeline.advancedIdentityRescue,
                },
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
                derived_audio_asset_id: audioAsset?.productionId || prodFindSubmission(draft, submissionId)?.derived_audio_asset_id || null,
                report_ids: [reportRow.id],
            });

            if (jobId) {
                prodUpdateProcessingJob(draft, jobId, {
                    report_id: reportRow.id,
                    output_asset_ids: [audioAsset?.productionId, ...frameAssets.map((a) => a.productionId)].filter(Boolean),
                    response_payload: {
                        identity_candidate_available: Boolean(selectedIdentity),
                        candidate_only: true,
                        candidate_conflict: identityCandidates.conflict,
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
        if (demucsProviderAttemptIds?.length) {
            await markProviderAttemptsSelected({
                attemptIds: demucsProviderAttemptIds,
                candidateId: advancedSelection?.candidateId || null,
                reason: 'demucs_pass_selected_for_advanced_analysis',
                reportId: quickReport?.id || null,
            });
        }
        if (advancedSelection?.selectedIsAdvanced && identityProviderAttemptIds?.length) {
            await markProviderAttemptsSelected({
                attemptIds: identityProviderAttemptIds,
                candidateId: advancedSelection.candidateId,
                reason: advancedSelection.selectionReason,
                reportId: quickReport?.id || null,
            });
        }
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

const inlineQueueAdvancedProcessing = (submissionId, { authorizedAnalystRequest = false } = {}) => {
    setTimeout(() => {
        runAdvancedProcessing(submissionId, {
            jobContext: { authorizedAnalystRequest },
        }).catch((error) => {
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
        await ensurePipelineIntentPg({
            submissionId,
            stage: 'advanced',
            forceNewVersion,
            authorizedAnalystRequest: forceNewVersion,
        });
        publishPendingOutboxSoon();
        return;
    }
    if (pipelineMode() === 'queue') {
        await enqueueAdvanced(submissionId).catch((error) => {
            noteEnqueueFailure();
            console.error(`[pipeline] enqueue advanced failed for ${submissionId}: ${error.message}`);
            if (!isDirectPilotPg() && process.env.NODE_ENV !== 'production') {
                inlineQueueAdvancedProcessing(submissionId, { authorizedAnalystRequest: forceNewVersion });
            }
        });
        return;
    }
    inlineQueueAdvancedProcessing(submissionId, { authorizedAnalystRequest: forceNewVersion });
};

// ─── Queue-worker job entrypoints (exported; consumed by jobQueue worker) ───
// runQuickIdJob: quick-ID never throws for "song not found" (that legitimately
// becomes needs_advanced — Phase 2 is the retry for identification). The
// durable Phase 1 → Phase 2 chain lives HERE, replacing the old in-memory
// .then() chain that a restart dropped.
export const runQuickIdJob = async (submissionId, jobContext = null) => {
    await quickIdentifySubmission(submissionId, { jobContext, rethrowOnError: true });
    const data = await readPilotData({ submissionId });
    const { sub, decision } = getAutomaticEscalationDecision(data, submissionId);
    if (sub?.status === 'needs_advanced' && decision.escalate) {
        if (isDirectPilotPg()) {
            await ensurePipelineIntentPg({
                submissionId,
                stage: 'advanced',
                forceNewVersion: false,
                authorizedAnalystRequest: false,
            });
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
