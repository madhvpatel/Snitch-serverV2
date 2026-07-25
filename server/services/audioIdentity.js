// Audio identity service: ACRCloud fingerprint identify + normalization into
// the song-identity shape (with optional Groq metadata enrichment when ACRCloud
// leaves the label / performing-rights org blank).

import crypto from 'crypto';
import FormData from 'form-data';
import fetch from 'node-fetch';
import { config } from '../config.js';
import { parseRightsOrgFromText } from '../lib/rightsOrg.js';
import { enrichMetadataWithAI } from './aiAssessments.js';

// Function to identify audio using ACRCloud REST API
export async function identifyAudio(audioBuffer, options = {}) {
    const current_date = new Date();
    const timestamp = Math.floor(current_date.getTime() / 1000);

    const stringToSign = `POST\n/v1/identify\n${config.access_key}\naudio\n1\n${timestamp}`;
    const signature = crypto.createHmac('sha1', config.access_secret)
        .update(Buffer.from(stringToSign, 'utf-8'))
        .digest()
        .toString('base64');

    const formData = new FormData();
    formData.append('sample', audioBuffer, {
        filename: options.filename || 'sample.webm',
        contentType: options.contentType || 'audio/webm'
    });
    formData.append('access_key', config.access_key);
    formData.append('data_type', 'audio');
    formData.append('signature_version', '1');
    formData.append('signature', signature);
    formData.append('sample_bytes', audioBuffer.length.toString());
    formData.append('timestamp', timestamp.toString());

    const url = `https://${config.host}/v1/identify`;

    const response = await fetch(url, {
        method: 'POST',
        body: formData,
        headers: formData.getHeaders()
    });

    return await response.json();
}

export async function resolveSongIdentity(audioBuffer, uploadMeta = {}) {
    const result = await identifyAudio(audioBuffer, uploadMeta);

    if (result.status.code !== 0) {
        return {
            ok: false,
            statusCode: result.status.code === 3001 ? 401 : 404,
            error: result.status.code === 3001 ? 'Authentication failed' : 'Song not recognized',
            details: result.status.msg,
            code: result.status.code
        };
    }

    const metadata = result.metadata;
    if (!metadata || !metadata.music || metadata.music.length === 0) {
        return {
            ok: false,
            statusCode: 404,
            error: 'No music found in audio'
        };
    }

    const song = metadata.music[0];
    const rightsText = song.external_metadata?.spotify?.album?.copyrights?.[0]?.text || null;
    const response = {
        title: song.title,
        artist: song.artists ? song.artists.map((artist) => artist.name).join(', ') : 'Unknown Artist',
        label: song.label || 'Unknown Label',
        matchScore: Number(song.score || 0),
        rights_org: parseRightsOrgFromText(rightsText),
        rights_text: rightsText,
        pro: parseRightsOrgFromText(rightsText),
        album: song.album?.name,
        release_date: song.release_date,
        cover: song.album?.cover || null,
        external_ids: song.external_ids,
        external_metadata: song.external_metadata
    };

    const needsLabel = !response.label || response.label === 'Unknown Label';
    const needsPRO = !response.rights_org;

    if ((needsLabel || needsPRO) && config.groq_key) {
        try {
            const aiMetadata = await enrichMetadataWithAI(response.title, response.artist);
            if (needsLabel && aiMetadata?.label) {
                response.label = aiMetadata.label;
            }
            if (needsPRO && aiMetadata?.rights_org) {
                response.rights_org = aiMetadata.rights_org;
                response.pro = aiMetadata.rights_org;
            }
        } catch (error) {
            console.error('Song enrichment error:', error);
        }
    }

    return {
        ok: true,
        data: response
    };
}
