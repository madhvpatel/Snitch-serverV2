// Dedicated pipeline worker — the second deploy unit from the migration plan
// (§6.2 "snitch-worker"). Consumes the durable quick-id / advanced-processing
// queues so heavy work (ffmpeg, Demucs waits, Groq calls) never shares a
// process with live capture ingest.
//
// Run:   node worker.js        (same env as the API: DATABASE_URL etc.)
// Pair:  set PIPELINE_WORKER=off on the web service so this is the only
//        consumer role in the environment.
//
// Phase F.2: the pipeline closure now lives in ./pipeline/index.js and the
// fail-closed boot guards in ./boot.js, so this process no longer imports the
// HTTP entrypoint (index.js). The guards ran "for free" as an index.js import
// side effect before — now the worker MUST call runBootGuards() itself (no gate
// catches its absence), so a mis-migrated schema / unreachable pg fails closed
// here exactly as it does on the web process.

import { runBootGuards } from './boot.js';
import { runQuickIdJob, runAdvancedJob } from './pipeline/index.js';
import { pipelineMode, startPipelineWorker, stopPipeline } from './jobQueue.js';

if (pipelineMode() !== 'queue') {
    console.error('worker.js requires PIPELINE_MODE=queue (and DATABASE_URL). In inline mode the web process runs the pipeline itself.');
    process.exit(1);
}

await runBootGuards();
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
