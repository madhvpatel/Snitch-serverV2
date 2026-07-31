import {
    analyzeAudioSource,
    DEFAULT_SOURCE_CLASSIFIER_MODE,
    isNonMusicSourceClass,
} from '../sourceAnalysis.js';
import { selectPeakWindows } from '../peakFrameAnalysis.js';
import {
    ACOUSTIC_EMITTER,
    CONTENT_ORIGIN,
    normalizeMachineSourceAssessment,
} from './contracts.js';

const emitterForLegacyClass = (sourceClass) => ({
    likely_pa_system: ACOUSTIC_EMITTER.PA_SYSTEM,
    venue_pa: ACOUSTIC_EMITTER.PA_SYSTEM,
    likely_small_speaker: ACOUSTIC_EMITTER.SMALL_SPEAKER,
    small_venue_speaker: ACOUSTIC_EMITTER.SMALL_SPEAKER,
    likely_personal_device: ACOUSTIC_EMITTER.PERSONAL_DEVICE,
    personal_device: ACOUSTIC_EMITTER.PERSONAL_DEVICE,
    tv_screen: ACOUSTIC_EMITTER.TELEVISION,
    live_performer: ACOUSTIC_EMITTER.LIVE_PERFORMER,
}[sourceClass] || ACOUSTIC_EMITTER.INCONCLUSIVE);

export const buildAudioOnlySourceTaxonomy = (sourceClass) => normalizeMachineSourceAssessment({
    acousticEmitter: emitterForLegacyClass(sourceClass),
    // Audio-only DSP cannot establish recorded/broadcast/live origin.
    contentOrigin: CONTENT_ORIGIN.INCONCLUSIVE,
    visualEvidencePresent: false,
    labelEvidencePresent: false,
});

export const runDeterministicLightweightAnalysis = (
    audioBuffer,
    { sourceClassifierMode = DEFAULT_SOURCE_CLASSIFIER_MODE } = {},
) => {
    const source = analyzeAudioSource(audioBuffer, { mode: sourceClassifierMode });
    const rms = Number(source?.signals?.peakOverallRms ?? source?.signals?.overallRms ?? 0);
    const technicallyUsable = rms >= 0.01 && !isNonMusicSourceClass(source?.sourceClass);
    const sourceTaxonomy = buildAudioOnlySourceTaxonomy(source?.sourceClass);
    return {
        contractVersion: 'lightweight-audio-v1',
        technicallyUsable,
        technicalReason: technicallyUsable ? 'sufficient_signal_energy' : 'weak_or_non_music_signal',
        peakWindows: selectPeakWindows(audioBuffer, { maxWindows: 3 }).map((window) => ({
            rank: window.rank,
            startSeconds: window.startSeconds,
            endSeconds: window.endSeconds,
            relativeIntensity: window.relativeIntensity,
        })),
        sourceAssist: {
            ...source,
            confidenceSemantics: 'uncalibrated_analyst_assistance',
            calibratedProbability: null,
            taxonomy: sourceTaxonomy,
        },
    };
};
