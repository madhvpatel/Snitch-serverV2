import {
    ACOUSTIC_EMITTER,
    CONTENT_ORIGIN,
    normalizeMachineSourceAssessment,
} from './contracts.js';

const legacyEmitterMap = Object.freeze({
    likely_pa_system: ACOUSTIC_EMITTER.PA_SYSTEM,
    venue_pa: ACOUSTIC_EMITTER.PA_SYSTEM,
    likely_small_speaker: ACOUSTIC_EMITTER.SMALL_SPEAKER,
    small_venue_speaker: ACOUSTIC_EMITTER.SMALL_SPEAKER,
    likely_personal_device: ACOUSTIC_EMITTER.PERSONAL_DEVICE,
    personal_device: ACOUSTIC_EMITTER.PERSONAL_DEVICE,
    tv_screen: ACOUSTIC_EMITTER.TELEVISION,
    live_performer: ACOUSTIC_EMITTER.LIVE_PERFORMER,
});

const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

export const emitterForSourceClass = (sourceClass) => (
    legacyEmitterMap[String(sourceClass || '').trim().toLowerCase()]
    || ACOUSTIC_EMITTER.INCONCLUSIVE
);

const hasRecordedMasterEvidence = (evidence) => Boolean(
    evidence?.matchEstablished === true
    && nonEmpty(evidence.provider)
    && (
        nonEmpty(evidence.isrc)
        || (nonEmpty(evidence.title) && nonEmpty(evidence.artist))
    )
);

const normalizeVisualEvidence = (evidence = {}) => {
    const normalized = evidence || {};
    return {
        television: normalized.television === true,
        livePerformer: normalized.livePerformer === true,
        labelEvidencePresent: normalized.labelEvidencePresent === true,
    };
};

/**
 * Reconciles independent evidence dimensions without allowing song identity to
 * masquerade as evidence about the physical emitter.
 *
 * A fingerprint match can establish that a recorded master is audible. It
 * cannot distinguish a PA from a phone, TV, or small speaker. TV and live
 * labels therefore require their own visual/label evidence.
 */
export const fuseMachineSourceAssessment = ({
    sourceClass,
    recordedMasterEvidence = null,
    visualEvidence = null,
} = {}) => {
    const visual = normalizeVisualEvidence(visualEvidence);
    let acousticEmitter = emitterForSourceClass(sourceClass);
    let contentOrigin = CONTENT_ORIGIN.INCONCLUSIVE;
    const evidence = [];

    if (visual.livePerformer) {
        acousticEmitter = ACOUSTIC_EMITTER.LIVE_PERFORMER;
        contentOrigin = CONTENT_ORIGIN.LIVE_PERFORMANCE;
        evidence.push('visual_live_performer');
    } else if (visual.television) {
        acousticEmitter = ACOUSTIC_EMITTER.TELEVISION;
        contentOrigin = CONTENT_ORIGIN.TELEVISION_BROADCAST;
        evidence.push('visual_television');
    } else if (hasRecordedMasterEvidence(recordedMasterEvidence)) {
        // Deliberately leave acousticEmitter unchanged. A recognised master can
        // be played through any emitter in the taxonomy.
        contentOrigin = CONTENT_ORIGIN.RECORDED_MUSIC;
        evidence.push('provider_recorded_master_match');
    }

    const normalized = normalizeMachineSourceAssessment({
        acousticEmitter,
        contentOrigin,
        visualEvidencePresent: visual.livePerformer || visual.television,
        labelEvidencePresent: visual.labelEvidencePresent,
    });
    const abstained = (
        normalized.acousticEmitter === ACOUSTIC_EMITTER.INCONCLUSIVE
        || normalized.contentOrigin === CONTENT_ORIGIN.INCONCLUSIVE
    );

    return {
        ...normalized,
        abstained,
        evidence,
        evidenceContract: 'source-fusion-v1',
        emitterEvidenceRole: 'audio_dsp_assistance_not_validated',
        recordedMasterEvidenceUsedForEmitter: false,
    };
};

export const sourceFusionInternals = {
    hasRecordedMasterEvidence,
    normalizeVisualEvidence,
};
