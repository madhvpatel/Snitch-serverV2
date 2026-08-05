#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    buildIdentityCoveragePlan,
    inspectIdentityTruth,
    serializeIdentityCoveragePlan,
    summarizeHistoricalIdentityTelemetry,
} from '../audio/identityCoverageAblation.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultIndexPath = path.resolve(scriptDir, '../../fixtures/index.json');

const usage = `Usage:
  node scripts/plan-identity-coverage-ablation.mjs [options]

Provider-free options:
  --index <path>             Fixture index (default: ../../fixtures/index.json)
  --media-dir <path>         Prefer original source filenames from this directory
  --selection <id,id,...>    Fixture IDs (default: all fixtures)
  --stems-manifest <path>    Optional JSON map of fixture ID to local Demucs WAV paths
  --telemetry-json <path>    Optional existing provider-attempt JSON; never calls a provider
  --help                     Show this help

This command only plans deterministic candidate arms. It has no execute/provider mode.`;

const parseArgs = (argv) => {
    const options = {};
    const valued = new Set(['--index', '--media-dir', '--selection', '--stems-manifest', '--telemetry-json']);
    for (let index = 0; index < argv.length; index += 1) {
        const key = argv[index];
        if (key === '--help') return { help: true };
        if (!valued.has(key)) throw new Error(`Unknown option: ${key}`);
        const value = argv[index + 1];
        if (!value || value.startsWith('--')) throw new Error(`${key} requires a value`);
        options[key.slice(2).replaceAll('-', '_')] = value;
        index += 1;
    }
    return options;
};

const run = (command, args) => new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let errorText = '';
    child.stderr.on('data', (chunk) => { errorText += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${command} exited ${code}: ${errorText.trim().slice(-1200)}`));
    });
});

const loadJson = async (filePath) => JSON.parse(await fs.readFile(filePath, 'utf8'));

const loadStemBuffers = async (manifest, fixtureId) => {
    const record = manifest?.samples?.[fixtureId] || manifest?.[fixtureId] || {};
    return Object.fromEntries(await Promise.all(Object.entries(record).map(async ([stem, filePath]) => (
        [stem, await fs.readFile(path.resolve(String(filePath)))]
    ))));
};

const fixtureTruthDescriptor = (sidecar) => {
    const track = sidecar?.ground_truth?.track || null;
    const assist = sidecar?.identity_assist || {};
    const explicit = sidecar?.ground_truth?.identity_provenance || sidecar?.identity_provenance || {};
    return {
        identityId: track?.isrc || (track?.title && track?.artist ? `${track.title}::${track.artist}` : null),
        kind: explicit.kind || (assist.provider ? 'provider_derived' : null),
        provider: explicit.provider || assist.provider || null,
        notes: explicit.notes || sidecar?.ground_truth?.notes || null,
    };
};

const readTelemetryAttempts = async (telemetryPath) => {
    if (!telemetryPath) return [];
    const payload = await loadJson(path.resolve(telemetryPath));
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload.attempts)) return payload.attempts;
    if (Array.isArray(payload.rows)) return payload.rows;
    throw new Error('Telemetry JSON must be an array or contain attempts/rows');
};

const resolveMediaPath = ({ fixture, fixtureDir, mediaDir }) => {
    if (mediaDir) {
        const sourceName = path.basename(fixture.source_file || fixture.label_summary?.source_file || '');
        if (!sourceName) throw new Error(`${fixture.fixture_id} has no source_file in the index`);
        return path.resolve(mediaDir, sourceName);
    }
    return path.resolve(fixtureDir, fixture.mp4);
};

const args = parseArgs(process.argv.slice(2));
if (args.help) {
    process.stdout.write(`${usage}\n`);
    process.exit(0);
}

const indexPath = path.resolve(args.index || defaultIndexPath);
const fixtureDir = path.dirname(indexPath);
const fixtureIndex = await loadJson(indexPath);
const requestedIds = args.selection
    ? new Set(args.selection.split(',').map((value) => value.trim()).filter(Boolean))
    : null;
const selected = fixtureIndex.fixtures.filter((fixture) => !requestedIds || requestedIds.has(fixture.fixture_id));
if (!selected.length) throw new Error('No fixtures selected');
if (requestedIds && selected.length !== requestedIds.size) {
    const found = new Set(selected.map((fixture) => fixture.fixture_id));
    throw new Error(`Unknown fixture IDs: ${[...requestedIds].filter((id) => !found.has(id)).join(', ')}`);
}

const stemsManifest = args.stems_manifest ? await loadJson(path.resolve(args.stems_manifest)) : {};
const telemetryAttempts = await readTelemetryAttempts(args.telemetry_json);
const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-identity-coverage-'));

try {
    const samples = [];
    for (const fixture of selected) {
        const sidecar = await loadJson(path.resolve(fixtureDir, fixture.json));
        const mediaPath = resolveMediaPath({
            fixture,
            fixtureDir,
            mediaDir: args.media_dir ? path.resolve(args.media_dir) : null,
        });
        await fs.access(mediaPath);
        const wavPath = path.join(temporaryDirectory, `${fixture.fixture_id}.wav`);
        await run('ffmpeg', [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-i', mediaPath,
            '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le',
            wavPath,
        ]);
        const audioBuffer = await fs.readFile(wavPath);
        const stemBuffers = await loadStemBuffers(stemsManifest, fixture.fixture_id);
        const plan = buildIdentityCoveragePlan({
            audioBuffer,
            reference: fixture.fixture_id,
            stemBuffers,
        });
        const truth = fixtureTruthDescriptor(sidecar);
        samples.push({
            fixtureId: fixture.fixture_id,
            mediaFile: path.basename(mediaPath),
            mediaSource: args.media_dir ? 'original' : 'fixture_transcode',
            truthAudit: {
                identityPresent: Boolean(truth.identityId),
                ...inspectIdentityTruth(truth, { testedProvider: 'acrcloud' }),
                declaredKind: truth.kind,
                declaredProvider: truth.provider,
            },
            plan: serializeIdentityCoveragePlan(plan),
        });
    }

    const output = {
        schemaVersion: 'identity-coverage-ablation-dry-run-v1',
        mode: 'provider_free_candidate_planning',
        generatedAt: new Date().toISOString(),
        providerCallsMade: 0,
        fixtureIndex: indexPath,
        mediaSource: args.media_dir ? path.resolve(args.media_dir) : fixtureDir,
        sampleCount: samples.length,
        independentlyLabelledIdentityCount: samples.filter((sample) => sample.truthAudit.eligible).length,
        safeguards: [
            'The current candidate builder is imported, but no provider resolver is invoked by this script.',
            'ACRCloud-derived fixture identities are excluded from precision and rescue scoring.',
            'Candidate hashes expose duplicate provider inputs before a paid execution is approved.',
        ],
        historicalTelemetry: telemetryAttempts.length
            ? summarizeHistoricalIdentityTelemetry(telemetryAttempts)
            : { status: 'not_supplied' },
        samples,
    };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
} finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
}
