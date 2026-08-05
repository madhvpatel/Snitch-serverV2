#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
    analyzeAudioSource,
    SOURCE_CLASSIFIER_MODES,
    normalizeSourceClassifierMode,
} from '../sourceAnalysis.js';
import { buildAudioOnlySourceTaxonomy } from '../audio/lightweight.js';
import { evaluateSourcePredictions } from '../audio/sourceEvaluation.js';

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..');

const defaults = Object.freeze({
    fixturesDir: path.join(repoRoot, 'fixtures'),
    sourceDir: '/Users/madhavpatel/Downloads/madhav',
    output: path.join(repoRoot, 'fixtures', 'runs', 'source-only-evaluation.json'),
    modes: [SOURCE_CLASSIFIER_MODES.STABLE, SOURCE_CLASSIFIER_MODES.FFT_EXPERIMENTAL],
    selection: [],
});

const parseArgs = (argv) => {
    const options = { ...defaults, modes: [...defaults.modes], selection: [] };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        const next = () => {
            index += 1;
            if (index >= argv.length) throw new Error(`${arg} requires a value`);
            return argv[index];
        };
        if (arg === '--fixtures-dir') options.fixturesDir = path.resolve(next());
        else if (arg === '--source-dir') options.sourceDir = path.resolve(next());
        else if (arg === '--output') options.output = path.resolve(next());
        else if (arg === '--selection') options.selection = next().split(',').map((value) => value.trim()).filter(Boolean);
        else if (arg === '--modes') {
            options.modes = [...new Set(next().split(',').map((value) => normalizeSourceClassifierMode(value.trim())))];
        } else if (arg === '--help') {
            console.log(`Usage: node scripts/run-source-evaluation.mjs [options]\n\nOptions:\n  --fixtures-dir DIR   fixture-v1 sidecars (default: ${defaults.fixturesDir})\n  --source-dir DIR     original videos (default: ${defaults.sourceDir})\n  --output FILE        JSON report path (default: ${defaults.output})\n  --selection IDS      comma-separated fixture IDs\n  --modes MODES        comma-separated classifier modes\n`);
            process.exit(0);
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (!options.modes.length) throw new Error('At least one classifier mode is required');
    return options;
};

const readFixtureSidecars = async (fixturesDir) => {
    const entries = await fs.readdir(fixturesDir, { withFileTypes: true });
    const sidecars = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'index.json'
            || entry.name === 'ground-truth-v1.json') continue;
        const fixture = JSON.parse(await fs.readFile(path.join(fixturesDir, entry.name), 'utf8'));
        if (fixture.schema_version !== 'fixture-v1' || !fixture.fixture_id) continue;
        sidecars.push(fixture);
    }
    return sidecars;
};

const validateFixture = async (fixture, sourceDir) => {
    const filename = fixture.source?.original_filename;
    if (!filename || path.basename(filename) !== filename) {
        throw new Error(`${fixture.fixture_id}: invalid original filename`);
    }
    if (fixture.consent?.approved_for_automated_testing !== true) {
        throw new Error(`${fixture.fixture_id}: not approved for automated testing`);
    }
    const label = fixture.human_source_label;
    if (!label?.acoustic_emitter || !label?.content_origin || !label?.confidence) {
        throw new Error(`${fixture.fixture_id}: incomplete human_source_label`);
    }
    const mediaPath = path.join(sourceDir, filename);
    const stat = await fs.stat(mediaPath);
    if (!stat.isFile()) throw new Error(`${fixture.fixture_id}: source is not a file`);
    return { mediaPath, stat };
};

const probeDuration = async (mediaPath) => {
    const { stdout } = await execFileAsync(process.env.FFPROBE_PATH || 'ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        mediaPath,
    ]);
    const duration = Number(stdout.trim());
    if (!Number.isFinite(duration) || duration <= 0) throw new Error(`Invalid duration for ${mediaPath}`);
    return duration;
};

const extractPrimaryAudio = async (mediaPath, outputPath) => {
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', [
        '-v', 'error',
        '-nostdin',
        '-y',
        '-i', mediaPath,
        '-map', '0:a:0',
        '-vn',
        '-ac', '1',
        '-ar', '44100',
        '-c:a', 'pcm_s16le',
        outputPath,
    ], { maxBuffer: 8 * 1024 * 1024 });
};

const toEvaluationCase = ({ fixture, durationSeconds, analysis }) => {
    const taxonomy = buildAudioOnlySourceTaxonomy(analysis.sourceClass);
    return {
        fixtureId: fixture.fixture_id,
        originalFilename: fixture.source.original_filename,
        durationSeconds: Number(durationSeconds.toFixed(3)),
        durationMatchesSidecar: Math.abs(durationSeconds - Number(fixture.label_summary?.source_duration_s || durationSeconds)) <= 0.25,
        labelConfidence: fixture.human_source_label.confidence,
        sourceLabelQuality: fixture.human_source_label.source_label_quality || 'unknown',
        labelBasis: fixture.human_source_label.basis || [],
        truth: {
            acousticEmitter: fixture.human_source_label.acoustic_emitter,
            contentOrigin: fixture.human_source_label.content_origin,
        },
        prediction: {
            acousticEmitter: taxonomy.acousticEmitter,
            contentOrigin: taxonomy.contentOrigin,
            abstained: taxonomy.abstained,
        },
        classifier: {
            sourceClass: analysis.sourceClass,
            operationalLabel: analysis.operationalLabel,
            score: analysis.score,
            confidence: analysis.confidence,
            confidenceSemantics: 'uncalibrated_analyst_assistance',
            supportsVenuePlayback: analysis.supportsVenuePlayback,
            signals: analysis.signals,
            modelVersion: analysis.modelVersion,
            classifierMode: analysis.classifierMode,
        },
    };
};

const legacyExactHumanLabel = (sample) => (
    sample.labelConfidence === 'high'
    && sample.sourceLabelQuality === 'exact'
);

const metricDelta = (current, baseline, metric, field) => {
    const currentValue = current?.metrics?.[metric]?.[field];
    const baselineValue = baseline?.metrics?.[metric]?.[field];
    return Number.isFinite(currentValue) && Number.isFinite(baselineValue)
        ? Number((currentValue - baselineValue).toFixed(1))
        : null;
};

const main = async () => {
    const options = parseArgs(process.argv.slice(2));
    const fixtures = await readFixtureSidecars(options.fixturesDir);
    const selection = new Set(options.selection);
    const selected = selection.size
        ? fixtures.filter((fixture) => selection.has(fixture.fixture_id))
        : fixtures;
    const missing = [...selection].filter((fixtureId) => !selected.some((fixture) => fixture.fixture_id === fixtureId));
    if (missing.length) throw new Error(`Unknown fixture IDs: ${missing.join(', ')}`);
    if (!selected.length) throw new Error('No source fixtures selected');

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-source-eval-'));
    const byMode = Object.fromEntries(options.modes.map((mode) => [mode, []]));
    try {
        for (const fixture of selected) {
            const { mediaPath } = await validateFixture(fixture, options.sourceDir);
            const durationSeconds = await probeDuration(mediaPath);
            const wavPath = path.join(tempDir, `${fixture.fixture_id}.wav`);
            await extractPrimaryAudio(mediaPath, wavPath);
            const wav = await fs.readFile(wavPath);
            for (const mode of options.modes) {
                const analysis = analyzeAudioSource(wav, { mode });
                byMode[mode].push(toEvaluationCase({ fixture, durationSeconds, analysis }));
            }
            console.log(`analysed ${fixture.fixture_id} (${durationSeconds.toFixed(2)}s)`);
        }
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }

    const arms = Object.fromEntries(Object.entries(byMode).map(([mode, cases]) => {
        const legacyExact = cases.filter(legacyExactHumanLabel);
        if (!legacyExact.length) throw new Error('No legacy exact, high-confidence human source labels were selected');
        return [mode, {
            legacyExact: evaluateSourcePredictions(legacyExact),
            exploratory: evaluateSourcePredictions(cases),
            cases,
        }];
    }));
    const baseline = arms[SOURCE_CLASSIFIER_MODES.STABLE]?.legacyExact || null;
    const current = arms[SOURCE_CLASSIFIER_MODES.FFT_EXPERIMENTAL]?.legacyExact || null;
    const comparison = baseline && current ? {
        baselineMode: SOURCE_CLASSIFIER_MODES.STABLE,
        currentMode: SOURCE_CLASSIFIER_MODES.FFT_EXPERIMENTAL,
        unit: 'percentage_points',
        strictEmitterAccuracyDelta: metricDelta(current, baseline, 'strictAcousticEmitter', 'accuracyPercent'),
        coarseSourceAccuracyDelta: metricDelta(current, baseline, 'coarseSource', 'accuracyPercent'),
        contentOriginAccuracyDelta: metricDelta(current, baseline, 'contentOrigin', 'accuracyPercent'),
        warning: 'Descriptive legacy-label comparison only. Canonical validated count is zero; neither mode was trained or threshold-tuned on this cohort.',
    } : null;
    const currentExploratory = arms[SOURCE_CLASSIFIER_MODES.FFT_EXPERIMENTAL]?.exploratory || null;
    const currentPredictionDistribution = currentExploratory?.classBalance?.predictedAcousticEmitter || null;
    const currentPredictedClasses = Object.keys(currentPredictionDistribution || {}).filter((label) => label !== 'abstain');

    const report = {
        schemaVersion: 'source-only-field-evaluation-v1',
        generatedAt: new Date().toISOString(),
        input: {
            fixturesDir: options.fixturesDir,
            sourceDir: options.sourceDir,
            selectedFixtureIds: selected.map((fixture) => fixture.fixture_id),
            selectedCount: selected.length,
            modes: options.modes,
            mediaPolicy: 'full_original_video_primary_audio_stream',
            trackGroundTruthRequired: false,
            venueGroundTruthRequired: false,
        },
        evaluationPolicy: {
            canonicalValidatedCaseCount: 0,
            canonicalValidationStatus: 'not_measured_empty_independent_ground_truth_manifest',
            legacyExactDenominator: 'legacy human_source_label confidence=high AND source_label_quality=exact; descriptive only',
            exploratoryDenominator: 'all legacy human_source_label values; provisional/unknown labels are diagnostic only',
            strictEmitter: 'exact acoustic-emitter enum; inconclusive is abstention',
            coarseSource: 'pa_system + small_speaker => venue_playback; personal, television, and live remain distinct',
            contentOrigin: 'audio-only analysis abstains; a separately established recorded-master match may support recorded_music but never emitter type',
            durationBandsSeconds: ['under_10', '10_to_19', '20_to_39', '40_and_over'],
        },
        limitations: [
            'Single-microphone audio cannot reliably separate PA systems from small venue speakers across distance, room acoustics, obstruction, and phone AGC.',
            'The legacy exact/high cohort is small and class-imbalanced; it cannot establish generalization or false-positive rates for personal devices and televisions.',
            'Canonical validated count is zero: legacy exact/high labels are not entries in the independent ground-truth-v1 manifest. Promote them only after provenance adjudication.',
            'ACR or another fingerprint identity can support recorded-master presence, but it provides no evidence about the physical emitter.',
            'Exploratory confidence slices include provisional and unknown labels and must not be quoted as model accuracy.',
        ],
        diagnostics: {
            currentPredictionDistribution,
            singleClassPredictionWarning: currentPredictedClasses.length === 1 && selected.length > 1
                ? `Current classifier predicted ${currentPredictedClasses[0]} for every selected clip; apparent recall on the PA-heavy cohort does not demonstrate discrimination.`
                : null,
        },
        arms,
        comparison,
    };

    await fs.mkdir(path.dirname(options.output), { recursive: true });
    await fs.writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`report ${options.output}`);
    if (current) {
        console.log(JSON.stringify({
            canonicalValidatedCases: 0,
            legacyExactCases: current.caseCount,
            strictEmitterAccuracyPercent: current.metrics.strictAcousticEmitter.accuracyPercent,
            coarseSourceAccuracyPercent: current.metrics.coarseSource.accuracyPercent,
            contentOriginAccuracyPercent: current.metrics.contentOrigin.accuracyPercent,
            contentOriginAbstentionCount: current.metrics.contentOrigin.predictionAbstentionCount,
        }, null, 2));
    }
};

main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
});
