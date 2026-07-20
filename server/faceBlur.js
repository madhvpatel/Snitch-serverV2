// Bystander face-blur for DERIVED video frames only (DPDP data-minimization).
//
// The signed raw-video original is NEVER touched — it is the BSA §63 exhibit
// (sha256-bound, sealed, access-logged). Only the derived `video-frame` JPEGs
// the CRM/analyst sees are blurred. See docs/india-evidence-plan.md:63.
//
// Privacy is FAIL-CLOSED: if a frame cannot be blurred, it is DROPPED, never
// shipped unblurred to a derived asset. Fewer frames degrades analysis
// gracefully; an unblurred bystander face is a compliance breach.
//
// Guarded by FACE_BLUR (default off, so dev/CI capture is unchanged). Set
// FACE_BLUR=on in the production env. Model is pinned via
// REPLICATE_FACE_BLUR_MODEL (no default — an unset model fails closed, which
// with FACE_BLUR=off is a no-op and with FACE_BLUR=on drops frames loudly
// until you pin a verified model id, exactly like REPLICATE_DEMUCS_MODEL).

import Replicate from 'replicate';

const FACE_BLUR_MODEL = process.env.REPLICATE_FACE_BLUR_MODEL || '';

export const faceBlurEnabled = () =>
    String(process.env.FACE_BLUR || 'off').toLowerCase() === 'on';

const resolveImageUrl = (value) => {
    if (!value) return null;
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return resolveImageUrl(value[0]);
    if (typeof value.url === 'function') return String(value.url());
    if (value.url) return String(value.url);
    return null;
};

// Blur faces in one JPEG frame. Dispatches on FACE_BLUR_BACKEND (default
// `local` — no network, images never leave the server; `replicate` is the
// hosted fallback). Throws on any failure — callers MUST fail-closed (drop the
// frame), never ship the original.
export const blurFacesInFrame = async (buffer, mimeType = 'image/jpeg') => {
    const backend = String(process.env.FACE_BLUR_BACKEND || 'local').toLowerCase();
    if (backend === 'replicate') return blurFacesReplicate(buffer, mimeType);
    // Lazy import: tfjs/blazeface/jimp only load when the local backend runs.
    const { blurFacesLocalFrame } = await import('./faceBlurLocal.js');
    return blurFacesLocalFrame(buffer, mimeType);
};

const blurFacesReplicate = async (buffer, mimeType = 'image/jpeg') => {
    if (!process.env.REPLICATE_API_TOKEN) throw new Error('REPLICATE_API_TOKEN is not set');
    if (!FACE_BLUR_MODEL) throw new Error('REPLICATE_FACE_BLUR_MODEL is not set');

    const replicate = new Replicate();
    const dataUri = `data:${mimeType};base64,${buffer.toString('base64')}`;
    const output = await replicate.run(FACE_BLUR_MODEL, { input: { image: dataUri } });

    const url = resolveImageUrl(output);
    if (!url) throw new Error('face-blur model returned no image');
    const res = await fetch(url);
    if (!res.ok) throw new Error(`face-blur fetch ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
};

// Blur every extracted frame; drop any that fail (privacy fail-closed).
// Pass-through unchanged when FACE_BLUR is off. blurFn is injectable for tests.
export const blurFramesFailClosed = async (frames, { blurFn = blurFacesInFrame } = {}) => {
    if (!faceBlurEnabled()) return frames;

    const blurred = [];
    for (const frame of frames) {
        try {
            const buffer = await blurFn(frame.buffer, frame.mimeType);
            blurred.push({ ...frame, buffer, faceBlurred: true });
        } catch (error) {
            console.warn(
                `Face-blur failed at ${frame.timestampSeconds}s — dropping frame (fail-closed):`,
                error.message,
            );
        }
    }
    return blurred;
};
