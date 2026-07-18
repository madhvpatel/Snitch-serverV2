// Dedicated pipeline worker — the second deploy unit from the migration plan
// (§6.2 "snitch-worker"). Consumes the durable quick-id / advanced-processing
// queues so heavy work (ffmpeg, Demucs waits, Groq calls) never shares a
// process with live capture ingest.
//
// Run:   node worker.js        (same env as the API: DATABASE_URL etc.)
// Pair:  set PIPELINE_WORKER=off on the web service so this is the only
//        consumer role in the environment.
//
// Importing index.js is deliberate: the pipeline implementation and its ~50
// helpers live there; index.js only starts its HTTP listener / embedded
// worker when it is the main module, so this import is side-effect-safe
// (boot guards still run, which a worker wants too).

import { runQuickIdJob, runAdvancedJob } from './index.js';
import { pipelineMode, startPipelineWorker, stopPipeline } from './jobQueue.js';

if (pipelineMode() !== 'queue') {
    console.error('worker.js requires PIPELINE_MODE=queue (and DATABASE_URL). In inline mode the web process runs the pipeline itself.');
    process.exit(1);
}

await startPipelineWorker({ runQuickIdJob, runAdvancedJob });
console.log('🧵 snitch-worker running (quick-id + advanced-processing)');

const shutdown = async (signal) => {
    console.log(`[worker] ${signal} — draining…`);
    await stopPipeline();
    process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// pg-boss maintenance timers are unref'd in some states; hold the loop open
// explicitly so the worker never exits while idle.
setInterval(() => {}, 1 << 30);
