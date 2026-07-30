import type { VideoQuality } from 'expo-camera';

const allowedQualities = new Set<VideoQuality>(['1080p', '720p']);
const configuredQuality = process.env.EXPO_PUBLIC_CAPTURE_VIDEO_QUALITY as VideoQuality | undefined;
const configuredBitrate = Number(process.env.EXPO_PUBLIC_CAPTURE_VIDEO_BITRATE || '8000000');
const videoQuality = allowedQualities.has(configuredQuality as VideoQuality) ? configuredQuality! : '1080p' as VideoQuality;
const videoBitrate = Number.isFinite(configuredBitrate)
  ? Math.min(12_000_000, Math.max(4_000_000, Math.round(configuredBitrate)))
  : 8_000_000;

/**
 * Pilot baseline: 1080p H.264-compatible device default, 8 Mbps, 15–20 s.
 * At the 20 s ceiling this targets about 20 MB of video payload (plus audio),
 * comfortably under the 50 MiB server limit while preserving readable venue
 * context. A 720p override exists for an explicitly validated low-end cohort;
 * it is not selectable by an investigator at runtime.
 */
export const PILOT_CAPTURE_PROFILE = Object.freeze({
  id: `pilot-${videoQuality}-${videoBitrate}bps-20s-v1`,
  videoQuality,
  videoBitrate,
  minDurationSeconds: 15,
  maxDurationSeconds: 20,
  estimatedMaxVideoBytes: Math.ceil((videoBitrate / 8) * 20),
});
