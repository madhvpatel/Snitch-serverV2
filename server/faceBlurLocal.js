// Local, no-network face blur: BlazeFace (detect) + Jimp (pixelate).
//
// Pure-JS stack (@tensorflow/tfjs CPU backend + jimp) — no native build, runs
// anywhere Node does. We only process a few peak frames per capture offline, so
// pure-JS inference speed is a non-issue. The IMAGES never leave this server
// (the DPDP win over a hosted blur API); only the ~400 KB BlazeFace weights are
// fetched once from Google's CDN at first use and cached for process lifetime.
//
// ponytail: BlazeFace detects faces, so a bystander turned fully away can slip
// through, and there's no temporal tracking. Boxes are dilated to hedge the
// first; add a "faces=0 but motion present → manual review" flag later if audit
// wants belt-and-suspenders.

import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const execFileAsync = promisify(execFile);
const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';

// Lazy singletons so tfjs/blazeface/jimp only load when the local backend is
// actually used (replicate backend pays nothing for them).
let _tf = null;
let _Jimp = null;
let _modelPromise = null;

const getDeps = async () => {
    if (!_tf) _tf = await import('@tensorflow/tfjs');
    if (!_Jimp) _Jimp = (await import('jimp')).default;
    return { tf: _tf, Jimp: _Jimp };
};

// NOTE (2026-07-22): BlazeFace is a near-frontal, well-lit, selfie-range
// detector and is UNRELIABLE on real dim-venue bystanders. Tested on night
// capture frames: it misses clearly-visible seated bystanders entirely, and
// lowering scoreThreshold + tiling to chase them just floods false positives
// onto fairy lights / foliage / signage while STILL missing the real faces.
// Do not treat local BlazeFace as compliance-grade. The real fix is the
// `replicate` backend with a stronger model (RetinaFace/SCRFD-class) and/or a
// "low-confidence frame → manual review, don't auto-publish the proxy" gate.
const loadModel = async () => {
    if (!_modelPromise) {
        _modelPromise = (async () => {
            const blazeface = await import('@tensorflow-models/blazeface');
            return blazeface.load(); // fetches weights once, then cached
        })();
    }
    return _modelPromise;
};

// Detect faces in a Jimp image → [{ x, y, w, h }] in pixel coords.
export const detectFaces = async (image) => {
    const { tf } = await getDeps();
    const model = await loadModel();
    const { data, width, height } = image.bitmap;

    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
        rgb[j] = data[i];
        rgb[j + 1] = data[i + 1];
        rgb[j + 2] = data[i + 2];
    }

    const input = tf.tensor3d(rgb, [height, width, 3]);
    try {
        const predictions = await model.estimateFaces(input, false);
        return predictions.map((p) => {
            const [x1, y1] = p.topLeft;
            const [x2, y2] = p.bottomRight;
            return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
        });
    } finally {
        input.dispose();
    }
};

// Pixelate each box (dilated by marginPct) in place. Pure + deterministic given
// boxes — this is the load-bearing privacy op, tested directly. Exported so the
// test can exercise it without needing the detector/network.
export const blurBoxes = (image, boxes, { marginPct = 0.2 } = {}) => {
    const { width, height } = image.bitmap;
    for (const box of boxes) {
        const mx = box.w * marginPct;
        const my = box.h * marginPct;
        const x = Math.max(0, Math.round(box.x - mx));
        const y = Math.max(0, Math.round(box.y - my));
        const w = Math.min(width - x, Math.round(box.w + 2 * mx));
        const h = Math.min(height - y, Math.round(box.h + 2 * my));
        if (w <= 0 || h <= 0) continue;
        const blockSize = Math.max(8, Math.round(Math.max(w, h) / 6));
        image.pixelate(blockSize, x, y, w, h);
    }
    return image;
};

// Blur faces in one JPEG frame → JPEG buffer. This is the `blurFn` the local
// backend hands to blurFramesFailClosed. Throws on failure (caller fail-closes).
export const blurFacesLocalFrame = async (buffer, mimeType = 'image/jpeg') => {
    const { Jimp } = await getDeps();
    const image = await Jimp.read(buffer);
    const boxes = await detectFaces(image);
    blurBoxes(image, boxes);
    return image.getBufferAsync(mimeType === 'image/png' ? Jimp.MIME_PNG : Jimp.MIME_JPEG);
};

// Blur faces across a WHOLE video → writes outputPath. Extract frames → blur
// each with the same primitive → reassemble, muxing the ORIGINAL audio back in.
//
// This is only ever for a DERIVED review proxy — NEVER the signed raw-video
// original (that stays sealed). Nothing in the pipeline calls this yet (no
// review-proxy MP4 exists), so it's provided as capability, not wired.
//
// ponytail: decodes + detects every frame (CPU-heavy, minutes for a 20s clip)
// and has no temporal smoothing, so a frame BlazeFace misses flashes unblurred
// for 1/fps s. Fine for short offline proxies; add interframe box-carry +
// downsampled detection if it needs to be fast or airtight.
export const blurFacesInVideo = async (inputPath, outputPath, { fps = null } = {}) => {
    const { Jimp } = await getDeps();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'faceblur-vid-'));
    try {
        const framesDir = path.join(dir, 'frames');
        await fs.mkdir(framesDir);

        // 1. explode to frames (native fps unless overridden)
        const extractArgs = ['-y', '-i', inputPath];
        if (fps) extractArgs.push('-vf', `fps=${fps}`);
        extractArgs.push(path.join(framesDir, 'f-%06d.png'));
        await execFileAsync(ffmpegPath, extractArgs);

        // 2. blur each frame in place
        const files = (await fs.readdir(framesDir)).filter((f) => f.endsWith('.png')).sort();
        for (const file of files) {
            const p = path.join(framesDir, file);
            const image = await Jimp.read(p);
            blurBoxes(image, await detectFaces(image));
            await image.writeAsync(p);
        }

        // 3. reassemble; carry the original audio + framerate from the source
        const outFps = fps || 'source';
        const rate = fps ? ['-framerate', String(fps)] : [];
        await new Promise((resolve, reject) => {
            const args = [
                '-y',
                ...rate,
                '-i', path.join(framesDir, 'f-%06d.png'),
                '-i', inputPath,
                '-map', '0:v:0',
                '-map', '1:a:0?',
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
                '-c:a', 'aac',
                '-shortest',
                outputPath,
            ];
            const proc = spawn(ffmpegPath, args);
            proc.stderr.on('data', () => {});
            proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg reassemble exited ${code} (fps=${outFps})`))));
            proc.on('error', reject);
        });

        return outputPath;
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
};
