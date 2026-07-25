// AI assessment services (Groq). Home for the shared Groq plumbing —
// withTimeout, buildGroqContent, generateAIText — plus enrichMetadataWithAI.
// The generate*/sanitize*/recompute assessment functions will land here too;
// they currently still live in index.js and import generateAIText from here.

import Groq from 'groq-sdk';
import { config, GROQ_MODEL, AI_TIMEOUT_MS } from '../config.js';
import { normalizeRightsOrg } from '../lib/rightsOrg.js';

const withTimeout = async (promise, timeoutMs, label) => {
    let timer = null;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
};

export async function enrichMetadataWithAI(title, artist) {
    try {
        const groq = new Groq({ apiKey: config.groq_key });
        const prompt = `Identified Song: "${title}" by "${artist}".
I need the record label and the primary performing rights organization for this song.

Return STRICT JSON only (no markdown, no explanation):
{"label": "Record label or null", "rights_org": "PRO acronym like ASCAP, BMI, SESAC, GMR, PRS, or GEMA, or null"}`;

        const completion = await withTimeout(
            groq.chat.completions.create({
                model: GROQ_MODEL,
                messages: [{ role: 'user', content: prompt }],
            }),
            AI_TIMEOUT_MS,
            'metadata enrichment',
        );
        const text = completion.choices[0].message.content.replace(/```json|```/g, '').trim();
        const parsed = JSON.parse(text);
        return {
            label: parsed.label || null,
            rights_org: normalizeRightsOrg(parsed.rights_org),
        };
    } catch (error) {
        console.error('AI metadata enrichment error:', error);
        return null;
    }
}

// Build an OpenAI-compatible content array for Groq from a list of parts.
// Each part is either { text } or { inlineData: { data, mimeType } }.
// Audio inlineData is skipped — Groq vision models don't support inline audio.
const buildGroqContent = (parts) => {
    const content = [];
    for (const part of parts) {
        if (part.text !== undefined) {
            content.push({ type: 'text', text: part.text });
        } else if (part.inlineData) {
            const { mimeType, data } = part.inlineData;
            if (mimeType.startsWith('image/')) {
                content.push({ type: 'image_url', image_url: { url: `data:${mimeType};base64,${data}` } });
            }
            // audio inlineData intentionally dropped — not supported
        }
    }
    return content;
};

// jsonMode: true forces Groq to return a valid JSON object (no markdown/prose).
// Use for all calls where we parseModelJson the result.
export const generateAIText = async ({ parts, label, jsonMode = false }) => {
    const groq = new Groq({ apiKey: config.groq_key });
    const content = buildGroqContent(parts);
    const createParams = {
        model: GROQ_MODEL,
        messages: [
            ...(jsonMode ? [{ role: 'system', content: 'You are a JSON-only response assistant. Return only a valid JSON object. No markdown, no explanation, no text outside the JSON.' }] : []),
            { role: 'user', content },
        ],
        ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    };
    const completion = await withTimeout(
        groq.chat.completions.create(createParams),
        AI_TIMEOUT_MS,
        label,
    );
    return completion.choices[0].message.content.trim();
};
