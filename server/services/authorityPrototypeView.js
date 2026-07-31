import { buildFallbackReviewBrief } from './aiAssessments.js';
import { buildReportView } from './evidencePackage.js';
import { buildAssetUrl } from '../platformStore.js';
import {
    normalizePrototypeAssetUrl,
    splitPrototypeArtists,
    getPrimaryReportForCaseRecord,
    buildPrototypeCaseRecords,
    derivePrototypeStageFromCase,
    getPrototypeAuditTrailForCase,
    buildPrototypeChainOfCustody,
    deriveLiveCaseScores,
    buildSignalSummary,
    normalizeImportedPrototypeCase,
    buildFingerprintRegistryFromIdentifiers,
    normalizeCanonicalCase,
} from './authorityPrototypeCase.js';

// Map a production report (+ its submission/venue/asset) into the CRM's Case
// shape. Honesty rule (see ReportContract.md): never fabricate certainty.
// Monetary fields are 0 (no model exists), trust gates reflect only what the
// pipeline actually computes, aiExplanation is the disposition-free AI brief
// one-liner (never a synthesized verdict), and unresolved FKs surface as
// "pending analyst review" rather than invented ISRC/UPC/rights values.
export const PROD_STATUS_TO_STAGE = {
    unreviewed: 'New',
    reviewing: 'Under Review',
    in_review: 'Under Review',
    confirmed: 'Ready For Legal',
    rejected: 'Closed',
    closed: 'Closed',
};

// Reverse map for the disposition write-path. The CRM speaks CaseStage labels;
// we persist the exact label on report.analyst_stage (lossless round-trip) AND
// the coarse analyst_status (so the contract and other consumers stay coherent).
export const STAGE_TO_PROD_STATUS = {
    'New': 'unreviewed',
    'Under Review': 'reviewing',
    'Agent Assignment': 'reviewing',
    'Ready For Legal': 'confirmed',
    'Recovery In Progress': 'confirmed',
    'Closed': 'closed',
};

// The venue-selection delta is a deterministic, structured fact: when the
// corroboration engine's identity signals point at a DIFFERENT venue than the
// reporter selected, venue_resolution_review.discrepancy records both names +
// the reason. Surface it from there — never depend on the LLM brief to have
// mentioned it (it may not; see buildReviewBriefContext).
const buildVenueDelta = (vrr) => {
    const disc = vrr?.discrepancy || null;
    const selected = disc?.userSelectedVenue || vrr?.userSelectedVenue || null;
    const system = disc?.systemRecommendedVenue || vrr?.systemRecommendedVenue || null;
    if (!disc?.flagged || !system || system === selected) return null;
    return {
        flagged: true,
        userSelectedVenue: selected,
        systemRecommendedVenue: system,
        severity: disc.severity || null,
        basis: vrr?.signalsAvailable?.visualSignage ? 'visual_signage' : 'location_signals',
        note: disc.note || null,
    };
};

// "AI summary filter": deterministically relay the venue delta into the brief so
// it appears wherever the brief is shown — reflected in one_line (the prominent
// surface) AND as a cited conflict AND as a structured venue_delta field. If the
// LLM already named it, we still normalize a single canonical line.
const injectVenueDeltaIntoBrief = (brief, venueDelta) => {
    if (!venueDelta) return brief;
    const base = brief || buildFallbackReviewBrief();
    const deltaLine = `Reporter selected ${venueDelta.userSelectedVenue || 'a venue'}, but identity signals point to ${venueDelta.systemRecommendedVenue} (venue_resolution${venueDelta.basis === 'visual_signage' ? ', signage_ocr' : ''}).`;
    const priorConflicts = (Array.isArray(base.conflicts) ? base.conflicts : [])
        .filter((c) => !/identity signals point to|selected .* but/i.test(String(c)));
    const disputePrefix = `Venue disputed — ${venueDelta.userSelectedVenue} selected vs ${venueDelta.systemRecommendedVenue} identified. `;
    const priorOneLine = String(base.one_line || '');
    return {
        ...base,
        one_line: priorOneLine.startsWith('Venue disputed') ? priorOneLine : `${disputePrefix}${priorOneLine}`.trim(),
        conflicts: [deltaLine, ...priorConflicts],
        cited_signals: Array.from(new Set([...(base.cited_signals || []), 'venue_resolution'])),
        venue_delta: venueDelta,
    };
};

const joinWithAnd = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')}${items.length > 2 ? ',' : ''} and ${items[items.length - 1]}`);

// Deterministic, templated narrative — every line reads a real structured
// field, never an LLM call. A templated sentence is auditable and can't drift
// from the underlying facts the way asking a model to "narrate the case"
// could. Order matches the fixed story: integrity -> song -> source -> visual
// -> venue -> reviewable -> export.
const buildCaseNarrative = ({ submission, report, venueDelta, venueAttrStatus }) => {
    const lines = [];

    const integrityOk = Boolean(submission?.media_sha256) && submission?.signature_status === 'signed_and_verified';
    lines.push(integrityOk
        ? { id: 'integrity', tone: 'green', label: 'Trusted', text: 'This capture passed integrity checks.' }
        : { id: 'integrity', tone: 'red', label: 'Integrity gap', text: 'This capture has unresolved integrity gaps.' });

    const songIdentified = Boolean(report.title) && report.title !== 'Unknown Track';
    lines.push(songIdentified
        ? { id: 'song', tone: 'green', label: 'Identified', text: 'The song was identified.' }
        : { id: 'song', tone: 'red', label: 'Not identified', text: 'The song could not be identified.' });

    // Groq vision layer — NOT source_analysis (that's a deterministic audio
    // classifier; calling it "AI" would overclaim the same way the old
    // fabricated scores did).
    const playback = report.visual_analysis?.playbackContext;
    lines.push(
        playback === 'likely_installed_pa'
            ? { id: 'source', tone: 'green', label: 'PA likely', text: 'Advanced AI found signs of venue PA playback.' }
            : playback === 'likely_personal_device'
                ? { id: 'source', tone: 'amber', label: 'Personal device', text: 'Advanced AI found signs of personal-device playback.' }
                : playback
                    ? { id: 'source', tone: 'amber', label: 'Unclear', text: 'Advanced AI could not confirm venue playback.' }
                    : { id: 'source', tone: 'grey', label: 'Not run yet', text: 'Advanced playback analysis has not run yet.' }
    );

    // Visual line depends on AGREEMENT, not just presence — the same signage
    // signal that disputes the venue (below) must not also be reported as
    // "supporting" it. Mirrors what the venue line already concluded.
    const hasSignage = Boolean(report.visual_analysis?.signageOcr?.detectedSignageText);
    lines.push(
        !hasSignage
            ? { id: 'visual', tone: 'grey', label: 'No signage', text: 'No visual corroboration is available.' }
            : venueDelta?.flagged
                ? { id: 'visual', tone: 'red', label: 'Contradicts venue', text: 'Visual evidence points to a different venue than reported.' }
                : { id: 'visual', tone: 'green', label: 'Supports venue', text: 'Visual evidence supports the reported place.' }
    );

    // Network line ALWAYS renders, including the null case — "nullable is
    // allowed, silent null is not" (ReportContract.md). Most captures so far
    // have null wifiSsid/wifiBssid (Expo Go gates collection); say so plainly
    // rather than omitting the line when there's nothing to report.
    const vrrSignals = report.venue_resolution_review?.signalsAvailable || null;
    const selectedSignals = (report.venue_resolution_review?.nearbyVenueCandidates || [])
        .find((c) => c.isUserSelected)?.signals || [];
    const wifiContributed = selectedSignals.some((s) => s.signal === 'wifi_ssid' || s.signal === 'wifi_bssid');
    const wifiCaptured = Boolean(vrrSignals?.wifiSsid || vrrSignals?.wifiBssid);
    lines.push(
        wifiContributed
            ? { id: 'network', tone: 'green', label: 'Corroborates', text: 'Network signal (Wi-Fi) corroborates the venue.' }
            : wifiCaptured
                ? { id: 'network', tone: 'grey', label: 'No match', text: 'Network signal was captured but did not corroborate the venue.' }
                : { id: 'network', tone: 'grey', label: 'Not captured', text: 'No network signal was available for this capture.' }
    );

    const adjacentAmbiguity = Boolean(report.venue_resolution_review?.locationDelta?.adjacentVenueAmbiguity);
    const venueSupported = Boolean(venueAttrStatus) && venueAttrStatus.includes('supported');
    lines.push(
        venueDelta?.flagged
            ? { id: 'venue', tone: 'red', label: 'Disputed', text: `The declared venue is disputed — signals point to ${venueDelta.systemRecommendedVenue} instead.` }
            : venueSupported && adjacentAmbiguity
                ? { id: 'venue', tone: 'amber', label: 'Ambiguous', text: 'The declared venue is supported, but there is nearby-venue ambiguity.' }
                : venueSupported
                    ? { id: 'venue', tone: 'green', label: 'Supported', text: 'The declared venue is supported.' }
                    : { id: 'venue', tone: 'amber', label: 'Unresolved', text: 'Venue identity is unresolved.' }
    );

    const actionability = report.rights_actionability || {};
    const evidenceReviewable = actionability.evidence_reviewable === true;
    lines.push(evidenceReviewable
        ? { id: 'reviewable', tone: 'green', label: 'Reviewable', text: 'The evidence is available for analyst review.' }
        : { id: 'reviewable', tone: 'red', label: 'Blocked', text: 'The evidence is not yet reviewable.' });

    const blockers = Array.isArray(actionability.blocking_reason_codes)
        ? actionability.blocking_reason_codes
        : ['authoritative_rights_source_unavailable', 'licence_not_assessed'];
    lines.push(actionability.operations_actionable === true
        ? { id: 'rights-actionability', tone: 'green', label: 'Operationally actionable', text: 'All configured technical rights and licence gates passed human review.', blockers: [] }
        : { id: 'rights-actionability', tone: 'amber', label: 'Not actionable', text: `Rights actionability is blocked by ${joinWithAnd(blockers)}.`, blockers });

    return lines;
};

export const buildProductionAuthorityCase = (req, data, report) => {
    const prod = data.production || {};
    const submission = (prod.submissions || []).find((s) => s.id === report.submission_id) || null;
    const venue = report.venue_id ? (prod.venues || []).find((v) => v.id === report.venue_id) || null : null;
    const rawAsset = submission?.raw_video_asset_id
        ? (prod.assets || []).find((a) => a.id === submission.raw_video_asset_id) || null
        : null;
    // Relative /media URL — resolves same-origin in the CRM and through the tunnel.
    const videoUrl = rawAsset?.object_key ? buildAssetUrl(req, rawAsset) : '';

    // Resolve any production asset id to its /media URL + metadata.
    const assetById = new Map((prod.assets || []).map((a) => [a.id, a]));
    const mediaUrlFor = (assetId) => {
        const a = assetId ? assetById.get(assetId) : null;
        return a?.object_key ? buildAssetUrl(req, a) : '';
    };

    // Optional bonus venue-evidence photo (bill/UPI QR, event poster,
    // signage, ...) — '' when none was captured, same empty-string contract
    // as mediaUrlFor's other callers.
    const venuePhotoUrl = mediaUrlFor(submission?.venue_photo_asset_id);

    // ── Demucs: stem assets → CRM artifacts (resolve ids to playable URLs) ──
    // Persisted on the report as audio_deconstruction.stems [{stem, assetId}].
    const deconstruction = report.audio_deconstruction || null;
    const stemArtifacts = (deconstruction?.stems || [])
        .map((s) => {
            const a = assetById.get(s.assetId);
            if (!a?.object_key) return null;
            return {
                stem: s.stem,
                assetId: s.assetId,
                mimeType: a.mime_type || 'audio/wav',
                sizeBytes: a.size_bytes ?? null,
                url: buildAssetUrl(req, a),
            };
        })
        .filter(Boolean);
    // Expose the derived (full extracted) scene audio as a 'raw' lane so the CRM
    // can draw real raw-vs-isolated waveforms, not a synthetic one.
    const derivedAudioAsset = submission?.derived_audio_asset_id
        ? assetById.get(submission.derived_audio_asset_id) || null
        : null;
    if (derivedAudioAsset?.object_key) {
        stemArtifacts.unshift({
            stem: 'raw',
            assetId: derivedAudioAsset.id,
            mimeType: derivedAudioAsset.mime_type || 'audio/wav',
            sizeBytes: derivedAudioAsset.size_bytes ?? null,
            url: buildAssetUrl(req, derivedAudioAsset),
        });
    }
    const audioDeconstruction = deconstruction ? {
        status: deconstruction.status || 'unknown',
        provider: deconstruction.provider || 'demucs',
        model: deconstruction.model || null,
        device: deconstruction.device || null,
        jobId: deconstruction.jobId || null,
        preferredStem: deconstruction.preferredStem || null,
        peakSelectionStem: deconstruction.peakSelectionStem || null,
        fingerprintStem: deconstruction.fingerprintStem || null,
        usedForPeakSelection: Boolean(deconstruction.usedForPeakSelection),
        usedForFingerprinting: Boolean(deconstruction.usedForFingerprinting),
        summary: deconstruction.summary || '',
        error: deconstruction.error || null,
        artifacts: stemArtifacts,
    } : null;

    // ── Peak video frames → venueImages (CRM visual-enrichment surface) ──
    const frameUrls = (report.frame_asset_ids || []).map(mediaUrlFor).filter(Boolean);

    // ── Venue corroboration → flat locationDelta + venueAttribution gate ──
    const vrr = report.venue_resolution_review || null;
    const ld = vrr?.locationDelta || null;
    const selDist = ld?.selectedVenueDistanceMeters ?? null;
    const envelope = ld?.accuracyEnvelopeMeters ?? null;
    const withinEnvelope = (selDist != null && envelope != null) ? selDist <= envelope : null;
    const locationDelta = ld ? {
        selectedVenueDistanceStartMeters: selDist,
        selectedVenueDistanceEndMeters: selDist,
        accuracyStartMeters: ld.accuracyMeters ?? null,
        accuracyEndMeters: ld.accuracyMeters ?? null,
        accuracyEnvelopeMeters: envelope,
        withinAccuracyEnvelope: withinEnvelope,
        geoBucket: vrr?.recommendation || null,
    } : null;
    // Map the corroboration engine's recommendation to a status the CRM gate
    // reads. confirms_selected backed by a visual/signage signal is an honest
    // 'supported'; an alternate recommendation or discrepancy is 'adjacent
    // mismatch'. Never invent agreement the engine didn't report.
    const rec = String(vrr?.recommendation || '').toLowerCase();
    const hasVisualSignage = Boolean(vrr?.signalsAvailable?.visualSignage);
    const venueAttrStatus = !vrr ? null
        : rec.includes('confirms') ? (hasVisualSignage ? 'supported_by_visual_signage' : 'plausible_supported')
            : (rec.includes('alternate') || vrr?.discrepancy) ? 'adjacent_mismatch'
                : rec.includes('insufficient') ? 'unresolved'
                    : 'plausible';
    // Attribution confidence. The engine's raw confidence is GPS-geometry only;
    // when an independent visual/signage signal confirms the same venue, credit
    // it with a simple complement-product combination (never a fabricated 100%).
    // The GPS uncertainty stays visible via the deltas + adjacentCaptureRisk.
    const vrrConfidence = Number(vrr?.confidence);
    let attrConfidence = Number.isFinite(vrrConfidence) ? vrrConfidence : null;
    if (hasVisualSignage && rec.includes('confirms')) {
        const base = attrConfidence ?? 0.4;
        attrConfidence = 1 - (1 - base) * 0.5; // signage corroboration lifts it
    }
    const vrrDisc = vrr?.discrepancy || null;
    const vrrSelectedName = vrrDisc?.userSelectedVenue || vrr?.userSelectedVenue || submission?.selected_venue_context?.name || null;
    const vrrSystemName = vrrDisc?.systemRecommendedVenue || vrr?.systemRecommendedVenue || null;
    const venueAttribution = vrr ? {
        status: venueAttrStatus,
        // targetVenue = what the reporter selected; matchedVenue = what the
        // system's identity signals point to. When they differ (discrepancy
        // flagged) the venue gate renders the disagreement instead of a match.
        targetVenue: vrrSelectedName,
        actualSource: vrrSelectedName,
        matchedVenue: vrrSystemName,
        visualSource: hasVisualSignage
            ? (report.visual_analysis?.signageOcr?.detectedSignageText || 'visual signage')
            : null,
        selectedVenueDistanceStartMeters: selDist,
        selectedVenueDistanceEndMeters: selDist,
        accuracyEnvelopeMeters: envelope,
        withinAccuracyEnvelope: withinEnvelope,
        score: attrConfidence != null ? Math.round(attrConfidence * 100) : null,
        adjacentCaptureRisk: ld?.adjacentVenueAmbiguity
            ? `adjacent venue ~${Math.round(ld?.closestAlternateDeltaMeters ?? 0)}m away`
            : null,
        // Prefer the discrepancy note (names both venues + the reason) when the
        // reporter's selection is contradicted; else the engine's limitations.
        note: (vrrDisc?.flagged && vrrDisc?.note)
            ? vrrDisc.note
            : (typeof vrr?.limitations === 'string' ? vrr.limitations : null),
    } : null;

    const declaredVenue = submission?.selected_venue_context || null;
    const geo = submission?.geolocation_start || null;
    const locationName = venue?.name
        || declaredVenue?.name
        || submission?.capture_context?.business_name
        || 'Unverified location';

    const songResolved = Boolean(report.title) && report.title !== 'Unknown Track';
    const labelResolved = Boolean(report.label) && report.label !== 'Unknown Label';
    const rightsResolved = report.rights_actionability?.dimensions?.sound_recording_rights === 'authoritative';
    const sigVerified = submission?.signature_status === 'signed_and_verified';
    const trackHasGps = Number(submission?.gps_track_analysis?.pointCount || 0) >= 2;
    // Compute the venue delta + AI-summary enrichment ONCE so every brief
    // surface (aiExplanation, contract.ai_review_brief, analysis.ai_review_brief)
    // tells the same story.
    const venueDelta = buildVenueDelta(vrr);
    const brief = injectVenueDeltaIntoBrief(report.ai_review_brief || null, venueDelta);
    const narrative = buildCaseNarrative({ submission, report, venueDelta, venueAttrStatus });
    // Persisted analyst stage round-trips losslessly; fall back to the coarse
    // analyst_status mapping for reports never touched by a reviewer.
    const stage = report.analyst_stage || PROD_STATUS_TO_STAGE[report.analyst_status || 'unreviewed'] || 'New';

    const chainOfCustody = [];
    if (submission) {
        chainOfCustody.push({
            timestamp: submission.finalized_at || submission.created_at,
            event: submission.finalized_at ? 'Capture submission sealed' : 'Submission received (legacy/unsealed)',
            actor: `Install ${String(submission.install_id || '').slice(0, 8)}`,
            hash: submission.media_sha256 ? `sha256:${submission.media_sha256.slice(0, 12)}…` : '—',
            deviceId: submission.install_id || '—',
            status: submission.has_valid_signature ? 'Signature verified' : 'Not verified',
        });
    }
    chainOfCustody.push({
        timestamp: report.created_at,
        event: 'Phase 1 quick ID',
        actor: 'ACRCloud',
        hash: `provider-score:${report.matched_track_provider_score ?? report.matched_track_confidence ?? 0}`,
        deviceId: 'pipeline',
        status: songResolved ? 'Provider result recorded' : 'Unresolved',
    });
    if (report.processing_stage === 'full') {
        chainOfCustody.push({
            timestamp: report.updated_at,
            event: 'Phase 2 analysis',
            actor: 'pipeline',
            hash: '—',
            deviceId: 'pipeline',
            status: 'Derived result recorded',
        });
    }

    return {
        id: report.id, // production report id — round-trips to the write path
        isNew: stage === 'New',
        timestamp: report.created_at,
        location: {
            name: locationName,
            lat: Number(venue?.location?.lat ?? geo?.lat ?? 0),
            lng: Number(venue?.location?.lng ?? geo?.lng ?? 0),
            city: venue?.city || '',
            address: venue?.address || declaredVenue?.address || '',
            phone: '',
            email: '',
        },
        pastOffences: 0,  // no corroboration/history model yet (single_report)
        expectedFine: 0,  // no monetary model — not assessed
        musicLabel: labelResolved ? report.label : '',
        videoProofUrl: videoUrl,
        aiExplanation: brief?.one_line || '', // disposition-free by construction
        evidenceStrength: submission?.evidence_strength || {
            version: null,
            grade: 'legacy_unassessed',
            limitations: ['historical_control_set_not_recorded'],
            legalAdmissibilityClaimed: false,
        },
        assertionProvenance: report.assertion_provenance || {},
        custodyDisclaimer: 'Technical event summary only. Consult the protected evidence export for the database-enforced custody ledger; legal sufficiency is not assessed.',
        trustGates: {
            mediaHashKey: Boolean(submission?.server_media_sha256 && submission?.ingestion_verified_at),
            payloadSignature: sigVerified,
            clockSkewDetection: false,          // not computed in the pipeline
            geofencingContinuity: trackHasGps,  // real: continuous GPS track captured
            deviceTrustBand: false,             // device_trust_band is 'unscored' by design
            gpsTrackSigned: Boolean(submission?.gps_track_signed),      // GPS track hash was in the signed payload and verified at finalize
            venueCommitted: Boolean(submission?.venue_committed),      // venue was locked pre-capture and verified at finalize
        },
        songAssessment: {
            title: report.title || 'Unknown Track',
            artists: songResolved && report.artist !== 'Unknown Artist' ? [report.artist] : [],
            labelOwner: labelResolved ? report.label : '',
            isrc: report.isrc || '',
            upc: report.upc || '',
            rightsAssociation: rightsResolved ? 'Authoritative source confirmed' : 'Unresolved',
        },
        absoluteProof: {
            smallVideoUrl: videoUrl,
            venueImages: frameUrls,
            obstructionFlags: (report.visual_analysis?.obstructionFlags || []).join(', '),
            performanceContext: report.application_assessment?.locationContext || report.space_class || '',
        },
        // Phase 2 stem separation + venue corroboration, mapped into the flat
        // Case fields the detailed-evidence component reads (audioDeconstruction,
        // locationDelta, venueAttribution). Null until advanced processing ran.
        audioDeconstruction,
        locationDelta,
        venueAttribution,
        evidenceVaults: [{
            id: 'VAULT-1',
            name: 'Capture evidence',
            timestamp: report.created_at,
            videoUrl,
            images: venuePhotoUrl ? [venuePhotoUrl] : [],
            // What kind of bonus photo this is (bill/UPI QR, event poster, ...),
            // derived from capture_protocol rather than stored separately —
            // null when no photo was captured.
            venuePhotoCaptureProtocol: venuePhotoUrl ? (submission?.capture_protocol || null) : null,
            notes: submission?.capture_context?.note || '',
        }],
        chainOfCustody,
        stage,
        qualityScore: 0,      // no quality model — not scored
        recoverableValue: 0,  // no monetary model — not assessed
        auditTrail: [
            {
                id: `AUD-${String(report.id).slice(0, 8)}`,
                timestamp: report.created_at,
                action: 'Case created from capture',
                actor: 'System',
                newStage: 'New',
            },
            ...(report.analyst_audit || []).map((entry) => ({
                id: entry.id,
                timestamp: entry.timestamp,
                action: entry.action,
                actor: entry.actor,
                previousStage: entry.previousStage,
                newStage: entry.newStage,
                details: entry.details || undefined,
            })),
        ],
        comments: [],
        // New contract surface — additive, consumed by the CRM UI in pass 2.
        contract: {
            capture_mode: submission?.capture_mode || 'standard',
            capture_mode_signed_supported: Boolean(submission?.capture_mode_signed_supported),
            processing_stage: report.processing_stage,
            audio_identity: {
                score_contract_version: report.audio_score_contract_version || 'audio-score-v1',
                provider_score: report.matched_track_provider_score == null ? null : {
                    provider: 'acrcloud',
                    value: Number(report.matched_track_provider_score),
                    scale: '0-100',
                    semantics: 'provider_match_score_not_probability',
                },
                dsp_ranking_score: report.matched_track_dsp_ranking_score,
                calibrated_probability: report.matched_track_calibrated_probability,
                calibration_status: report.matched_track_calibrated_probability == null
                    ? 'not_validated'
                    : 'externally_validated_required',
                candidates: report.audio_identity_candidates || [],
                selected_candidate_id: report.selected_audio_candidate_id || null,
                conflict_requires_review: Boolean(report.audio_candidate_conflict),
                legal_semantics: 'identity_candidate_only',
            },
            space_class: report.space_class,
            license_verdict: report.license_verdict || null,
            crm_readiness: report.crm_readiness || null,
            music_rights: {
                framework_version: 1,
                actionability: report.rights_actionability || null,
                candidates: [],
                mandates: [],
                licences: [],
                analyst_decisions: [],
                provenance: report.rights_evaluated_at ? {
                    evaluated_at: report.rights_evaluated_at,
                } : null,
                policy_note: 'Technical readiness only. No ownership, licence, infringement, liability or legal conclusion.',
            },
            ai_review_brief: brief,
            venue_delta: venueDelta,
            narrative,
            resolutions: {
                matched_track: report.matched_track_resolution || null,
                venue: report.venue_resolution || null,
                rights_owner: report.rights_owner_resolution || null,
                merchant: report.merchant_resolution || null,
            },
        },
        // Full Phase 2 analysis passthrough — every AI/forensic output the
        // pipeline produces, raw and unflattened. The flattened summaries above
        // (aiExplanation, absoluteProof.obstructionFlags/performanceContext) are
        // kept for back-compat; this block is the complete source so the CRM can
        // surface and arrange any of it. Null until Phase 2 (processing_stage
        // 'full') has run. signageOcr + peakWindows are nested in visual_analysis.
        analysis: {
            processing_stage: report.processing_stage,
            forensic_summary: report.forensic_summary || null,
            source_analysis: report.source_analysis || null,
            visual_analysis: report.visual_analysis || null,
            venue_photo_extraction: report.venue_photo_extraction || null,
            application_assessment: report.application_assessment || null,
            venue_resolution_review: report.venue_resolution_review || null,
            context_reconciliation: report.context_reconciliation || null,
            ai_review_brief: brief,
            venue_delta: venueDelta,
            license_verdict: report.license_verdict || null,
            space_class: report.space_class || null,
            audio_deconstruction: report.audio_deconstruction || null,
            // Radio evidence as captured. On the current iOS build wifi.ssid /
            // bssid / networks are null (Expo Go can't scan) — surfaced honestly
            // so the CRM can show "captured; SSID/BSSID pending native build"
            // rather than implying corroboration that isn't there.
            radio_context: submission?.radio_context || null,
        },
    };
};

const buildProductionAuthorityCases = (req, data) => (data.production?.reports || [])
    .map((report) => buildProductionAuthorityCase(req, data, report))
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

export const buildAuthorityPrototypeCases = (req, data) => {
    // Production-first: the v2 capture pipeline writes to data.production.*.
    // Serve those as the CRM's cases (mapped to the Case shape) whenever any
    // exist. The legacy paths below remain only for pre-migration fixtures.
    if (Array.isArray(data.production?.reports) && data.production.reports.length) {
        return buildProductionAuthorityCases(req, data);
    }

    // Canonical path (preferred): serve from the new cases + evidenceSubmissions
    // collections once they are populated.
    if (Array.isArray(data.cases) && data.cases.length) {
        const fingerprintRegistry = buildFingerprintRegistryFromIdentifiers(data.venueIdentifiers, data.venues);
        return data.cases
            .map((caseRec) => normalizeCanonicalCase(caseRec, data, fingerprintRegistry))
            .filter(Boolean)
            .sort((left, right) => new Date(right.timestamp) - new Date(left.timestamp));
    }

    // Legacy fallback: imported prototypeCases blob (pre-migration).
    if (Array.isArray(data.prototypeCases) && data.prototypeCases.length) {
        return data.prototypeCases
            .map((caseData) => normalizeImportedPrototypeCase(caseData, data.venueFingerprints))
            .filter(Boolean)
            .sort((left, right) => new Date(right.timestamp) - new Date(left.timestamp));
    }

    const byId = new Map();

    for (const caseRecord of buildPrototypeCaseRecords(data)) {
        const caseView = buildPrototypeCaseView(req, data, caseRecord);
        if (caseView?.id) {
            byId.set(caseView.id, caseView);
        }
    }

    for (const importedCase of data.prototypeCases || []) {
        const caseView = normalizeImportedPrototypeCase(importedCase, data.venueFingerprints);
        if (caseView?.id) {
            byId.set(caseView.id, caseView);
        }
    }

    return [...byId.values()]
        .filter(Boolean)
        .sort((left, right) => new Date(right.timestamp) - new Date(left.timestamp));
};

const buildPrototypeCaseView = (req, data, caseRecord) => {
    const primaryReport = getPrimaryReportForCaseRecord(data, caseRecord);
    if (!primaryReport) {
        return null;
    }

    const reportView = buildReportView(req, data, primaryReport);
    const stage = derivePrototypeStageFromCase({ caseRecord, primaryReport });
    const auditTrail = getPrototypeAuditTrailForCase({ caseRecord, primaryReport, stage });
    const evidencePackage = reportView?.evidencePackage || {};
    const capture = evidencePackage?.captureIntegrity || {};
    const audio = evidencePackage?.audioIdentification || {};
    const visual = evidencePackage?.visualContext || {};
    const sourceAssessment = evidencePackage?.sourceAssessment || null;
    const venueContext = evidencePackage?.venueContext || {};
    const matchedVenue = venueContext?.matchedVenue || reportView?.venue || null;
    const selectedVenue = venueContext?.selectedVenue || reportView?.submission?.selectedVenue || null;
    const contributorPoint = capture?.geolocation?.end || capture?.geolocation?.start || null;
    const latitude = Number(
        matchedVenue?.latitude
        ?? selectedVenue?.latitude
        ?? contributorPoint?.lat
        ?? 20.5937
    );
    const longitude = Number(
        matchedVenue?.longitude
        ?? selectedVenue?.longitude
        ?? contributorPoint?.lon
        ?? 78.9629
    );
    const rawVideoUrl = normalizePrototypeAssetUrl(capture?.assets?.rawVideo?.url);
    const frameUrls = (visual?.frames || []).map((frame) => normalizePrototypeAssetUrl(frame.url)).filter(Boolean);
    const caseScores = deriveLiveCaseScores({ reportView, caseRecord });
    const pastOffences = Math.max(
        0,
        data.caseLedger.filter((entry) => entry.venueId === caseRecord.venueId && entry.reference !== caseRecord.reference).length,
    );
    const recoverableValue = Number(caseRecord?.estimatedRecoverableValueInr || reportView?.estimatedRecoverableValueInr || 0);
    const rightsAssociation = [
        evidencePackage?.rightsAndCaseContext?.org?.name,
        reportView?.rightsType,
    ].filter(Boolean).join(' / ') || 'Rights Context Pending';
    const vaultId = `${caseRecord.reference}-VAULT-1`;
    const audioDeconstruction = evidencePackage?.audioDeconstruction ? {
        ...evidencePackage.audioDeconstruction,
        artifacts: (evidencePackage.audioDeconstruction.artifacts || []).map((artifact) => ({
            ...artifact,
            url: normalizePrototypeAssetUrl(artifact.url),
        })),
    } : null;
    const existingAudit = Array.isArray(caseRecord?.authorityAuditTrail) ? caseRecord.authorityAuditTrail : [];
    const hasBeenSentToAgent = stage === 'Agent Assignment'
        || existingAudit.some((entry) => entry?.newStage === 'Agent Assignment');
    const assignmentType = caseRecord?.authorityAssignmentType
        || (stage === 'Agent Assignment' ? 'Agent' : null)
        || (stage === 'Ready For Legal' ? 'Lawyer' : null)
        || undefined;

    return {
        id: caseRecord.reference,
        isNew: stage === 'New',
        timestamp: reportView?.createdAt || caseRecord?.createdAt || new Date().toISOString(),
        location: {
            name: matchedVenue?.name || selectedVenue?.name || reportView?.submission?.matchedVenue || 'Venue Unresolved',
            lat: Number.isFinite(latitude) ? latitude : 20.5937,
            lng: Number.isFinite(longitude) ? longitude : 78.9629,
            city: matchedVenue?.city || selectedVenue?.city || 'Unknown City',
            address: matchedVenue?.address || selectedVenue?.address || 'Address unavailable',
            phone: 'Not available',
            email: 'Not available',
        },
        pastOffences,
        recoverableValue,
        valuationStatus: 'tbd',
        musicLabel: audio?.label || reportView?.label || evidencePackage?.rightsAndCaseContext?.org?.name || 'Unknown Label',
        videoProofUrl: rawVideoUrl || '',
        aiExplanation: reportView?.forensicSummary || '',
        trustGates: {
            mediaHashKey: Boolean(capture?.mediaSha256),
            payloadSignature: capture?.signatureStatus === 'signed_and_verified',
            clockSkewDetection: capture?.clockSkewStatus === 'clear',
            geofencingContinuity: evidencePackage?.locationDelta?.withinAccuracyEnvelope !== false,
            deviceTrustBand: String(capture?.device?.deviceTrustBand || '').toLowerCase() === 'high',
        },
        songAssessment: {
            title: audio?.title || reportView?.title || 'Unknown Track',
            artists: splitPrototypeArtists(audio?.artist || reportView?.artist),
            labelOwner: audio?.label || reportView?.label || evidencePackage?.rightsAndCaseContext?.org?.name || 'Unknown Label',
            isrc: audio?.isrc || 'Unavailable',
            upc: audio?.upc || 'Unavailable',
            rightsAssociation,
        },
        absoluteProof: {
            smallVideoUrl: rawVideoUrl || '',
            venueImages: frameUrls,
            obstructionFlags: (visual?.obstructionFlags || []).join('. ') || 'No major obstruction flags.',
            performanceContext: visual?.summary || reportView?.forensicSummary || 'Evidence context is still being synthesized.',
        },
        audioDeconstruction,
        sourceAssessment,
        signalSummary: buildSignalSummary(sourceAssessment),
        evidenceVaults: [
            {
                id: vaultId,
                name: 'Evidence Vault 1',
                timestamp: reportView?.createdAt || caseRecord?.createdAt || new Date().toISOString(),
                videoUrl: rawVideoUrl || '',
                images: frameUrls,
                notes: visual?.summary || reportView?.forensicSummary || 'Primary evidence package imported from the backend.',
                moreProofRequested: false,
            },
        ],
        selectedVaultIds: [vaultId],
        chainOfCustody: buildPrototypeChainOfCustody({ reportView, caseRecord }),
        stage,
        ...caseScores,
        assignedTo: caseRecord?.authorityAssignedTo || undefined,
        notes: caseRecord?.authorityNotes || undefined,
        assignmentType,
        agentResolutionNote: caseRecord?.authorityAgentResolutionNote || undefined,
        agentActionTaken: caseRecord?.authorityAgentActionTaken || undefined,
        hasBeenSentToAgent,
        resolvedByAgentName: caseRecord?.authorityResolvedByAgentName || undefined,
        auditTrail,
        comments: [],
        unreadComments: false,
        unreadMajorChanges: stage === 'New',
    };
};
