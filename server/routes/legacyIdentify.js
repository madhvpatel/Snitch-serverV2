// LegacyIdentify router — song identification (ACRCloud), lyrics-fallback
// identification, nearby-venues proxy, forensic report generation, and
// video→audio extraction. Extracted from index.js (routes phase). Absolute
// paths, mounted via app.use(router) with no prefix. The legacy analysis
// surface remains available to authenticated mobile users only.
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import express from 'express';
import { config, ffmpegPath } from '../config.js';
import {
    PROVIDER_KEYS,
    getAvailableVenueProviders,
    getVenueProviderLabel,
} from '../lib/venueProviders.js';
import { generateForensicReport } from '../services/aiAssessments.js';
import { resolveSongIdentity } from '../services/audioIdentity.js';
import {
    findGoogleNearbyVenues,
    findFoursquareNearbyVenues,
} from '../pipeline/index.js';
import { upload } from '../lib/uploads.js';
import { requireMobileAuth } from '../mobileAuth.js';

const router = express.Router();

router.post('/api/identify', requireMobileAuth, upload.single('audio'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No audio file provided' });
        }

        console.log('Received audio file:', req.file.originalname, 'Size:', req.file.size);

        const resolved = await resolveSongIdentity(req.file.buffer, {
            filename: req.file.originalname,
            contentType: req.file.mimetype
        });

        if (!resolved.ok) {
            return res.status(resolved.statusCode).json({
                error: resolved.error,
                details: resolved.details,
                code: resolved.code
            });
        }

        res.json(resolved.data);

    } catch (error) {
        console.error('Error identifying song:', error);
        res.status(500).json({
            error: 'Failed to identify song',
            details: error.message
        });
    }
});

// Lyrics-based identification endpoint (fallback)
router.post('/api/identify-lyrics', requireMobileAuth, async (req, res) => {
    try {
        const { lyrics } = req.body;

        if (!lyrics || lyrics.trim().length < 5) {
            return res.status(400).json({ error: 'Lyrics text is too short or missing' });
        }

        console.log('Received lyrics search request:', lyrics.substring(0, 50) + '...');

        // Simple keyword matching (in production, use Genius API)
        const mockSongDatabase = [
            { keywords: ['shape', 'you', 'mesmerize'], title: 'Shape of You', artist: 'Ed Sheeran', label: 'Atlantic Records', album: '÷ (Divide)' },
            { keywords: ['blinding', 'lights', 'vegas'], title: 'Blinding Lights', artist: 'The Weeknd', label: 'Republic Records', album: 'After Hours' },
            { keywords: ['levitating', 'moonlight'], title: 'Levitating', artist: 'Dua Lipa', label: 'Warner Records', album: 'Future Nostalgia' },
            { keywords: ['never', 'gonna', 'give'], title: 'Never Gonna Give You Up', artist: 'Rick Astley', label: 'RCA Records', album: 'Whenever You Need Somebody' }
        ];

        const lyricsLower = lyrics.toLowerCase();
        let bestMatch = null;
        let maxScore = 0;

        for (const song of mockSongDatabase) {
            let score = 0;
            for (const keyword of song.keywords) {
                if (lyricsLower.includes(keyword)) score++;
            }
            if (score > maxScore) {
                maxScore = score;
                bestMatch = song;
            }
        }

        if (!bestMatch || maxScore === 0) {
            return res.status(404).json({ error: 'No song found matching those lyrics' });
        }

        const mockPros = ["ASCAP", "BMI", "SESAC", "GMR"];
        const rightsOrg = mockPros[Math.floor(Math.random() * mockPros.length)];
        const response = {
            title: bestMatch.title,
            artist: bestMatch.artist,
            label: bestMatch.label,
            rights_org: rightsOrg,
            rights_text: rightsOrg,
            pro: rightsOrg,
            album: bestMatch.album,
            cover: null
        };

        console.log('Lyrics match:', response.title, 'by', response.artist);
        res.json(response);

    } catch (error) {
        console.error('Error in lyrics search:', error);
        res.status(500).json({ error: 'Lyrics search failed', details: error.message });
    }
});
// Nearby Venues Proxy
router.get('/api/nearby-venues', requireMobileAuth, async (req, res) => {
    try {
        const { ll, hacc, altitude } = req.query;
        const availableProviders = getAvailableVenueProviders();

        if (!ll) {
            return res.status(400).json({ error: 'Latitude and longitude are required (ll=lat,lon)' });
        }

        if (!availableProviders.length) {
            return res.status(503).json({ error: 'No venue lookup providers are configured on the server' });
        }

        // Google Maps is the primary venue provider. Foursquare is kept only as
        // a secondary fallback — it never breaks the request: if the primary
        // provider errors or returns nothing, we try the next available one.
        // Ordered try-list: Google first (when configured), then the rest.
        const orderedProviders = [];
        if (availableProviders.includes(PROVIDER_KEYS.googleMaps)) {
            orderedProviders.push(PROVIDER_KEYS.googleMaps);
        }
        for (const candidate of availableProviders) {
            if (!orderedProviders.includes(candidate)) orderedProviders.push(candidate);
        }

        const fetchByProvider = (key) => (key === PROVIDER_KEYS.googleMaps
            ? findGoogleNearbyVenues({ ll, hacc })
            : findFoursquareNearbyVenues({ ll, hacc, altitude }));

        let suggestions = [];
        let usedProvider = orderedProviders[0];
        for (const candidate of orderedProviders) {
            try {
                const result = await fetchByProvider(candidate);
                usedProvider = candidate;
                if (result && result.length) {
                    suggestions = result;
                    break;
                }
            } catch (providerError) {
                console.error(`Nearby venue lookup via ${candidate} failed:`, providerError.message);
                // fall through to the next provider rather than failing the request
            }
        }

        res.json({
            provider: usedProvider,
            providerLabel: getVenueProviderLabel(usedProvider),
            availableProviders,
            bestMatch: suggestions[0]?.name || null,
            suggestions
        });
    } catch (error) {
        console.error('Nearby venue lookup error:', error);
        res.status(error.status || 500).json({ error: error.message || 'Failed to fetch venues' });
    }
});

router.post('/api/forensic-report', requireMobileAuth, upload.fields([{ name: 'audio', maxCount: 1 }]), async (req, res) => {
    try {
        if (!config.groq_key) {
            return res.status(503).json({ error: 'AI API key is not configured on the server' });
        }

        const audioFile = req.files?.audio?.[0];
        if (!audioFile) {
            return res.status(400).json({ error: 'No audio snippet provided' });
        }

        const report = await generateForensicReport({
            frameDataUrl: req.body.frame_data_url,
            mode: req.body.mode || 'detail',
            peakTime: Number(req.body.peak_time || 0)
        });

        res.json({ report });
    } catch (error) {
        console.error('Forensic report error:', error);
        res.status(500).json({ error: 'Failed to generate forensic report', details: error.message });
    }
});

router.post('/api/extract-audio', requireMobileAuth, upload.single('video'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No video file uploaded' });
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-audio-'));
    const inputPath = path.join(tempDir, 'input' + path.extname(req.file.originalname));
    const outputPath = path.join(tempDir, 'output.wav');

    try {
        // Write uploaded file to temp location
        await fs.writeFile(inputPath, req.file.buffer);

        // Extract audio using FFmpeg
        await new Promise((resolve, reject) => {
            const ffmpeg = spawn(ffmpegPath, [
                '-i', inputPath,
                '-vn', // No video
                '-acodec', 'pcm_s16le', // PCM 16-bit
                '-ar', '44100', // Sample rate
                '-ac', '2', // Stereo
                '-f', 'wav', // WAV format
                outputPath
            ]);

            ffmpeg.stderr.on('data', (data) => {
                // FFmpeg outputs progress to stderr
                console.log(`FFmpeg: ${data.toString().trim()}`);
            });

            ffmpeg.on('close', (code) => {
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(`FFmpeg exited with code ${code}`));
                }
            });

            ffmpeg.on('error', reject);
        });

        // Read the extracted WAV file
        const wavBuffer = await fs.readFile(outputPath);

        // Clean up temp files
        await fs.unlink(inputPath);
        await fs.unlink(outputPath);
        await fs.rmdir(tempDir);

        // Return WAV binary
        res.set('Content-Type', 'audio/wav');
        res.set('Content-Length', wavBuffer.length);
        res.send(wavBuffer);

    } catch (error) {
        console.error('Audio extraction error:', error);

        // Clean up on error
        try {
            await fs.unlink(inputPath).catch(() => { });
            await fs.unlink(outputPath).catch(() => { });
            await fs.rmdir(tempDir).catch(() => { });
        } catch (cleanupError) {
            console.warn('Temp cleanup failed:', cleanupError.message);
        }

        res.status(500).json({ error: 'Failed to extract audio', details: error.message });
    }
});

export default router;
