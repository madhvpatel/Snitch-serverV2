#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateBlindVenueCohort } from '../venue/blindRanking.js';
import { validateGroundTruthManifest } from '../fixtures/groundTruth.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultIndexPath = path.resolve(scriptDir, '../../fixtures/index.json');
const defaultTruthManifestPath = path.resolve(scriptDir, '../../fixtures/ground-truth-v1.json');

const usage = `Usage:
  node scripts/evaluate-blind-venue-ranking.mjs [--index <path>] [--truth-manifest <path>] [--candidate-pack <path>]

The candidate pack must have this shape:
{
  "cases": {
    "fixture-id": {
      "candidateSourceIndependent": true,
      "cueCollectionBlind": true,
      "candidates": [{"id":"...","name":"...","lat":0,"lng":0}],
      "blindSignageText": "literal OCR text",
      "wifi": {"ssid":"...","bssid":"..."},
      "fingerprintRegistry": []
    }
  }
}

Expected/selected venue fields are forbidden from resolver input.`;

const parseArgs = (argv) => {
    const output = {};
    for (let index = 0; index < argv.length; index += 1) {
        const key = argv[index];
        if (key === '--help') return { help: true };
        if (!['--index', '--truth-manifest', '--candidate-pack'].includes(key)) throw new Error(`Unknown option: ${key}`);
        const value = argv[index + 1];
        if (!value || value.startsWith('--')) throw new Error(`${key} requires a value`);
        output[key.slice(2).replaceAll('-', '_')] = value;
        index += 1;
    }
    return output;
};

const loadJson = async (filePath) => JSON.parse(await fs.readFile(filePath, 'utf8'));
const args = parseArgs(process.argv.slice(2));
if (args.help) {
    process.stdout.write(`${usage}\n`);
    process.exit(0);
}

const indexPath = path.resolve(args.index || defaultIndexPath);
const fixtureDir = path.dirname(indexPath);
const fixtureIndex = await loadJson(indexPath);
const truthManifestPath = path.resolve(args.truth_manifest || defaultTruthManifestPath);
const truthManifest = await loadJson(truthManifestPath);
const validatedTruth = validateGroundTruthManifest(truthManifest);
const pack = args.candidate_pack ? await loadJson(path.resolve(args.candidate_pack)) : { cases: {} };

const cases = [];
for (const fixture of fixtureIndex.fixtures || []) {
    const sidecar = await loadJson(path.resolve(fixtureDir, fixture.json));
    const candidateCase = pack.cases?.[fixture.fixture_id] || null;
    const capture = sidecar.capture?.start || null;
    cases.push({
        id: fixture.fixture_id,
        truth: validatedTruth.byFixture.get(fixture.fixture_id)?.dimensions?.venue || null,
        candidateSourceIndependent: candidateCase?.candidateSourceIndependent === true,
        cueCollectionBlind: candidateCase?.cueCollectionBlind === true,
        resolverInput: candidateCase ? {
            capture: {
                lat: capture?.lat,
                lng: capture?.lng,
                accuracyMeters: capture?.accuracy_m,
            },
            candidates: candidateCase.candidates,
            blindSignageText: candidateCase.blindSignageText || '',
            wifi: candidateCase.wifi || null,
            fingerprintRegistry: candidateCase.fingerprintRegistry || [],
            caseId: fixture.fixture_id,
            installId: candidateCase.installId || null,
        } : null,
    });
}

const result = evaluateBlindVenueCohort(cases);
process.stdout.write(`${JSON.stringify({
    ...result,
    evaluationContract: {
        truth: `Only scoring-eligible venue labels from ${truthManifestPath}; legacy sidecar venue labels are never used.`,
        blindInputs: 'Candidate/cue packs must declare independent candidate generation and blind cue collection.',
        missingData: 'Missing candidates, cues, expected candidate, GPS or accuracy are unmeasured rather than wrong.',
        actionPolicy: 'Recommendations are review-only and never change the submitted venue.',
    },
}, null, 2)}\n`);
