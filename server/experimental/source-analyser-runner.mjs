import crypto from 'crypto';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

import {
  SOURCE_CLASSIFIER_MODES,
  analyzeAudioSource,
} from '../sourceAnalysis.js';

const execFileAsync = promisify(execFile);

const experimentDir = path.dirname(fileURLToPath(import.meta.url));
const defaultInputDir = '/Users/madhavpatel/Downloads/madhav';
const defaultOutputDir = path.join(experimentDir, 'output');
const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';

const mediaExtensions = new Set([
  '.wav',
  '.mov',
  '.mp4',
  '.m4v',
  '.webm',
  '.avi',
  '.mkv',
]);

const audioExtensions = new Set(['.wav']);
const videoExtensions = new Set(['.mov', '.mp4', '.m4v', '.webm', '.avi', '.mkv']);

const classifierModes = [
  SOURCE_CLASSIFIER_MODES.STABLE,
  SOURCE_CLASSIFIER_MODES.FFT_EXPERIMENTAL,
];

const getArg = (name, fallback = null) => {
  const flag = `--${name}`;
  const index = process.argv.indexOf(flag);
  if (index === -1 || index === process.argv.length - 1) {
    return fallback;
  }
  return process.argv[index + 1];
};

const toPositiveInteger = (value, fallback = 0) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const sanitizeBaseName = (filePath) => (
  path.basename(filePath, path.extname(filePath))
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    || 'media'
);

const csvValue = (value) => {
  if (value == null) {
    return '';
  }
  const text = String(value);
  if (/[",\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
};

const listMediaFiles = async (dir) => {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listMediaFiles(fullPath));
      continue;
    }

    if (entry.isFile() && mediaExtensions.has(path.extname(entry.name).toLowerCase())) {
      files.push(fullPath);
    }
  }

  return files.sort((left, right) => left.localeCompare(right));
};

const ensureWav = async (inputPath, audioDir) => {
  const extension = path.extname(inputPath).toLowerCase();

  if (audioExtensions.has(extension)) {
    return inputPath;
  }

  if (!videoExtensions.has(extension)) {
    throw new Error(`Unsupported media type: ${inputPath}`);
  }

  await fs.mkdir(audioDir, { recursive: true });
  const digest = crypto.createHash('sha1').update(inputPath).digest('hex').slice(0, 10);
  const outputPath = path.join(audioDir, `${sanitizeBaseName(inputPath)}-${digest}.wav`);

  if (fsSync.existsSync(outputPath) && process.env.SOURCE_EXPERIMENT_FORCE_EXTRACT !== '1') {
    return outputPath;
  }

  await execFileAsync(ffmpegPath, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '44100',
    '-c:a',
    'pcm_s16le',
    outputPath,
  ], { maxBuffer: 1024 * 1024 * 8 });

  return outputPath;
};

const summarizeAnalysis = (analysis) => ({
  sourceClass: analysis.sourceClass,
  operationalLabel: analysis.operationalLabel,
  supportsVenuePlayback: analysis.supportsVenuePlayback,
  score: analysis.score,
  confidence: analysis.confidence,
  classifierMode: analysis.classifierMode,
  modelVersion: analysis.modelVersion,
  signals: analysis.signals,
  explanation: analysis.explanation,
});

const flattenResultRows = (results) => {
  const rows = [];
  for (const result of results) {
    for (const mode of classifierModes) {
      const analysis = result.analyses?.[mode];
      const signals = analysis?.signals || {};
      rows.push({
        file: result.file,
        inputPath: result.inputPath,
        audioPath: result.audioPath,
        status: result.status,
        error: result.error || '',
        mode,
        sourceClass: analysis?.sourceClass || '',
        operationalLabel: analysis?.operationalLabel || '',
        score: analysis?.score ?? '',
        confidence: analysis?.confidence ?? '',
        supportsVenuePlayback: analysis?.supportsVenuePlayback ?? '',
        overallRms: signals.overallRms ?? '',
        subToMidRatio: signals.subToMidRatio ?? '',
        lowMidToMidRatio: signals.lowMidToMidRatio ?? '',
        ambientContinuity: signals.ambientContinuity ?? signals.windowEnergyContinuity ?? '',
        bandCoverageRatio: signals.bandCoverageRatio ?? '',
        reverbScore: signals.reverbScore ?? '',
        reverbDecayMs: signals.reverbDecayMs ?? '',
      });
    }
  }
  return rows;
};

const writeCsv = async (filePath, rows) => {
  const columns = [
    'file',
    'inputPath',
    'audioPath',
    'status',
    'error',
    'mode',
    'sourceClass',
    'operationalLabel',
    'score',
    'confidence',
    'supportsVenuePlayback',
    'overallRms',
    'subToMidRatio',
    'lowMidToMidRatio',
    'ambientContinuity',
    'bandCoverageRatio',
    'reverbScore',
    'reverbDecayMs',
  ];
  const lines = [
    columns.join(','),
    ...rows.map((row) => columns.map((column) => csvValue(row[column])).join(',')),
  ];
  await fs.writeFile(filePath, `${lines.join('\n')}\n`);
};

const run = async () => {
  const inputDir = path.resolve(getArg('input', process.env.SOURCE_EXPERIMENT_INPUT_DIR || defaultInputDir));
  const outputDir = path.resolve(getArg('output', process.env.SOURCE_EXPERIMENT_OUTPUT_DIR || defaultOutputDir));
  const limit = toPositiveInteger(getArg('limit', process.env.SOURCE_EXPERIMENT_LIMIT || '0'), 0);
  const audioDir = path.join(outputDir, 'audio');

  if (!fsSync.existsSync(inputDir)) {
    throw new Error(`Input folder does not exist: ${inputDir}`);
  }

  await fs.mkdir(outputDir, { recursive: true });

  const mediaFiles = await listMediaFiles(inputDir);
  const selectedFiles = limit ? mediaFiles.slice(0, limit) : mediaFiles;

  if (!selectedFiles.length) {
    throw new Error(`No media files found in ${inputDir}`);
  }

  console.log(`Input: ${inputDir}`);
  console.log(`Output: ${outputDir}`);
  console.log(`Files: ${selectedFiles.length}${limit ? ` of ${mediaFiles.length}` : ''}`);

  const results = [];

  for (const inputPath of selectedFiles) {
    const file = path.basename(inputPath);
    console.log(`\nAnalysing ${file}`);

    try {
      const audioPath = await ensureWav(inputPath, audioDir);
      const wavBuffer = await fs.readFile(audioPath);
      const analyses = {};

      for (const mode of classifierModes) {
        analyses[mode] = summarizeAnalysis(analyzeAudioSource(wavBuffer, { mode }));
      }

      const stable = analyses[SOURCE_CLASSIFIER_MODES.STABLE];
      const fft = analyses[SOURCE_CLASSIFIER_MODES.FFT_EXPERIMENTAL];
      const changed = stable.sourceClass !== fft.sourceClass || stable.score !== fft.score;

      results.push({
        file,
        inputPath,
        audioPath,
        status: 'ok',
        changed,
        analyses,
      });

      console.log(`  ${SOURCE_CLASSIFIER_MODES.STABLE}: ${stable.sourceClass} (${stable.score})`);
      console.log(`  ${SOURCE_CLASSIFIER_MODES.FFT_EXPERIMENTAL}: ${fft.sourceClass} (${fft.score})`);
    } catch (error) {
      results.push({
        file,
        inputPath,
        audioPath: null,
        status: 'error',
        error: error.message,
        analyses: {},
      });
      console.log(`  ERROR: ${error.message}`);
    }
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    inputDir,
    outputDir,
    classifierModes,
    results,
  };

  const jsonPath = path.join(outputDir, 'source-analysis-results.json');
  const csvPath = path.join(outputDir, 'source-analysis-summary.csv');
  await fs.writeFile(jsonPath, `${JSON.stringify(payload, null, 2)}\n`);
  await writeCsv(csvPath, flattenResultRows(results));

  const okResults = results.filter((result) => result.status === 'ok');
  const changedResults = okResults.filter((result) => result.changed);

  console.log('\nDone');
  console.log(`  OK: ${okResults.length}`);
  console.log(`  Errors: ${results.length - okResults.length}`);
  console.log(`  Changed between modes: ${changedResults.length}`);
  console.log(`  JSON: ${jsonPath}`);
  console.log(`  CSV: ${csvPath}`);
};

run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

