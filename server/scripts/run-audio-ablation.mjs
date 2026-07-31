#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateAblation } from '../audio/ablation.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultFixture = path.resolve(scriptDir, '../audio/fixtures/ablation.synthetic.json');
const fixturePath = path.resolve(process.argv[2] || defaultFixture);
const payload = JSON.parse(await fs.readFile(fixturePath, 'utf8'));

const serialized = JSON.stringify(payload);
if (
    payload.containsRealEvidence !== false
    || /(?:https?:\/\/|mediaPath|audioPath|videoPath|providerToken|apiKey)/i.test(serialized)
) {
    throw new Error('Refusing ablation input that may reference media, real evidence, or provider access');
}

const result = evaluateAblation(payload, {
    falsePositiveCost: Number(process.env.AUDIO_FALSE_POSITIVE_COST || 10),
    falseNegativeCost: Number(process.env.AUDIO_FALSE_NEGATIVE_COST || 1),
});
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
