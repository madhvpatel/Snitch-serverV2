// Backfill audio_deconstruction (Demucs result) + frame_asset_ids onto
// production reports that were processed before those fields lived on the
// report. The data already exists in each submission's full_pipeline processing
// job (response_payload.audio_deconstruction + output_asset_ids); this copies it
// onto the report so the CRM mapper can surface stems and frames without a fresh
// (paid) Demucs run.
//
// General + idempotent: skips reports that already carry audio_deconstruction.
// Dry-run by default; pass --commit to persist.
//
//   node scripts/backfill-audio-deconstruction.mjs           # report only
//   node scripts/backfill-audio-deconstruction.mjs --commit   # write

import { readPlatformData, mutatePlatformData } from '../platformStore.js';

const COMMIT = process.argv.includes('--commit');

const latestFullPipelineJob = (jobs, submissionId) => jobs
    .filter((j) => j.submission_id === submissionId && j.job_type === 'full_pipeline')
    .sort((a, b) => new Date(b.finished_at || b.created_at || 0) - new Date(a.finished_at || a.created_at || 0))[0]
    || null;

const run = async () => {
    const data = await readPlatformData();
    const prod = data.production || {};
    const reports = prod.reports || [];
    const jobs = prod.processing_jobs || [];
    const assetById = new Map((prod.assets || []).map((a) => [a.id, a]));

    const plan = [];
    for (const report of reports) {
        if (report.audio_deconstruction) continue; // already populated
        const job = latestFullPipelineJob(jobs, report.submission_id);
        const decon = job?.response_payload?.audio_deconstruction || null;
        if (!decon) continue; // nothing to backfill (quick_id-only or pre-Demucs)

        // Frames: the video-frame assets among the job's output assets.
        const frameIds = (job.output_asset_ids || [])
            .filter((id) => assetById.get(id)?.kind === 'video-frame');

        plan.push({
            reportId: report.id,
            reference: report.reference,
            stems: (decon.stems || []).map((s) => s.stem),
            status: decon.status,
            frameCount: frameIds.length,
            _decon: decon,
            _frameIds: frameIds,
        });
    }

    if (!plan.length) {
        console.log('Nothing to backfill — every report already carries audio_deconstruction (or has no Demucs job).');
        return;
    }

    console.log(`${COMMIT ? 'Backfilling' : '[dry-run] Would backfill'} ${plan.length} report(s):`);
    for (const p of plan) {
        console.log(`  ${p.reference} (${p.reportId.slice(0, 8)}) — ${p.status}, stems: [${p.stems.join(', ')}], frames: ${p.frameCount}`);
    }

    if (!COMMIT) {
        console.log('\nDry run only. Re-run with --commit to persist.');
        return;
    }

    await mutatePlatformData((draft) => {
        const byId = new Map((draft.production?.reports || []).map((r) => [r.id, r]));
        for (const p of plan) {
            const row = byId.get(p.reportId);
            if (!row) continue;
            row.audio_deconstruction = p._decon;
            if (!Array.isArray(row.frame_asset_ids) || row.frame_asset_ids.length === 0) {
                row.frame_asset_ids = p._frameIds;
            }
            row.updated_at = new Date().toISOString();
        }
    });
    console.log(`\nDone. Backfilled ${plan.length} report(s).`);
};

run().catch((err) => {
    console.error('Backfill failed:', err);
    process.exit(1);
});
