import {
    analyzeAudioSource,
    DEFAULT_SOURCE_CLASSIFIER_MODE,
    isNonMusicSourceClass,
} from '../sourceAnalysis.js';
import { selectPeakWindows } from '../peakFrameAnalysis.js';
import {
    fuseMachineSourceAssessment,
} from './sourceFusion.js';

export const buildAudioOnlySourceTaxonomy = (sourceClass) => fuseMachineSourceAssessment({ sourceClass });

export const buildFusedSourceTaxonomy = ({
    sourceClass,
    recordedMasterEvidence = null,
    visualEvidence = null,
} = {}) => fuseMachineSourceAssessment({
    sourceClass,
    recordedMasterEvidence,
    visualEvidence,
});

export const runDeterministicLightweightAnalysis = (
    audioBuffer,
    {
        sourceClassifierMode = DEFAULT_SOURCE_CLASSIFIER_MODE,
        recordedMasterEvidence = null,
        visualEvidence = null,
    } = {},
) => {
    const source = analyzeAudioSource(audioBuffer, { mode: sourceClassifierMode });
    const rms = Number(source?.signals?.peakOverallRms ?? source?.signals?.overallRms ?? 0);
    const technicallyUsable = rms >= 0.01 && !isNonMusicSourceClass(source?.sourceClass);
    const sourceTaxonomy = buildFusedSourceTaxonomy({
        sourceClass: source?.sourceClass,
        recordedMasterEvidence,
        visualEvidence,
    });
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
