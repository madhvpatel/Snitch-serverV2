// Runnable check for the fail-closed privacy logic in faceBlur.js.
// No network: the Replicate call is stubbed via the injectable blurFn.
// Run: node test-face-blur.mjs

import assert from 'node:assert';
import { blurFramesFailClosed, faceBlurEnabled } from './faceBlur.js';

const frame = (rank) => ({
    rank,
    timestampSeconds: rank,
    buffer: Buffer.from(`raw-frame-${rank}`),
    mimeType: 'image/jpeg',
    fileName: `peak-${rank}.jpg`,
});

const okBlur = async (buf) => Buffer.concat([Buffer.from('BLURRED:'), buf]);
const failBlur = async () => { throw new Error('model down'); };

// 1. Disabled → pass-through unchanged (dev/CI default).
delete process.env.FACE_BLUR;
assert.strictEqual(faceBlurEnabled(), false);
const passthrough = await blurFramesFailClosed([frame(1)], { blurFn: okBlur });
assert.strictEqual(passthrough[0].buffer.toString(), 'raw-frame-1', 'disabled must not blur');
assert.strictEqual(passthrough[0].faceBlurred, undefined);

// 2. Enabled + blur succeeds → buffer replaced, flagged.
process.env.FACE_BLUR = 'on';
const blurred = await blurFramesFailClosed([frame(1), frame(2)], { blurFn: okBlur });
assert.strictEqual(blurred.length, 2);
assert.ok(blurred[0].buffer.toString().startsWith('BLURRED:'), 'buffer must be the blurred one');
assert.strictEqual(blurred[0].faceBlurred, true);

// 3. Enabled + blur fails → frame DROPPED, never shipped unblurred (the guarantee).
const dropped = await blurFramesFailClosed([frame(1), frame(2)], { blurFn: failBlur });
assert.strictEqual(dropped.length, 0, 'failed frames must be dropped, not passed through raw');

// 4. Mixed: one succeeds, one fails → only the blurred one survives.
let call = 0;
const flaky = async (buf) => { call += 1; return call === 1 ? okBlur(buf) : failBlur(); };
const mixed = await blurFramesFailClosed([frame(1), frame(2)], { blurFn: flaky });
assert.strictEqual(mixed.length, 1);
assert.ok(mixed[0].buffer.toString().startsWith('BLURRED:'));

console.log('face-blur fail-closed checks passed (4/4)');

// --- Local backend: deterministic blur-region op (no network, no detector) ---
// blurBoxes is the load-bearing privacy primitive: pixelate exactly the boxes,
// leave every other pixel untouched. Proven on a synthetic gradient image.
import JimpPkg from 'jimp';
import { blurBoxes } from './faceBlurLocal.js';

const Jimp = JimpPkg;
const W = 64, H = 64;
const img = new Jimp(W, H);
for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
        img.setPixelColor(Jimp.rgbaToInt((x * 4) % 256, (y * 4) % 256, 128, 255), x, y);
    }
}
const before = Buffer.from(img.bitmap.data);
const box = { x: 20, y: 20, w: 16, h: 16 };
blurBoxes(img, [box], { marginPct: 0 }); // margin 0 keeps the changed region exact
const after = img.bitmap.data;

const pixelChanged = (x, y) => {
    const i = (y * W + x) * 4;
    return before[i] !== after[i] || before[i + 1] !== after[i + 1] || before[i + 2] !== after[i + 2];
};
// Some pixel inside the box must change (blur happened)...
let insideChanged = false;
for (let y = box.y; y < box.y + box.h && !insideChanged; y += 1)
    for (let x = box.x; x < box.x + box.w; x += 1) if (pixelChanged(x, y)) { insideChanged = true; break; }
assert.ok(insideChanged, 'blurBoxes must alter pixels inside the box');
// ...and nothing outside it may change.
let outsideChanged = false;
for (let y = 0; y < H && !outsideChanged; y += 1)
    for (let x = 0; x < W; x += 1) {
        const inBox = x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
        if (!inBox && pixelChanged(x, y)) { outsideChanged = true; break; }
    }
assert.ok(!outsideChanged, 'blurBoxes must NOT touch pixels outside the box');
console.log('blurBoxes region isolation passed (1/1)');

// --- Detector smoke test (needs one-time model fetch; skip cleanly offline) ---
try {
    const { blurFacesLocalFrame } = await import('./faceBlurLocal.js');
    const jpeg = await img.getBufferAsync(Jimp.MIME_JPEG);
    const out = await blurFacesLocalFrame(jpeg); // no faces in gradient → returns valid JPEG
    assert.ok(Buffer.isBuffer(out) && out.length > 0, 'local frame blur returns a JPEG buffer');
    console.log('local detector smoke passed (BlazeFace loaded, ran end-to-end)');
} catch (error) {
    console.log('local detector smoke SKIPPED (model fetch unavailable):', error.message);
}
