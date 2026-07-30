import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import {
  clearProtectedAuthSession,
  getProtectedAuthSession,
  normalizePinnedOrigin,
  setProtectedAuthSession,
} from './captureReliability';
import { buildLegacyAuthSession, type ProtectedAuthSession } from './authSessionMigration';

// Build-time production origin — baked in per EAS/build profile. Only debug
// builds expose a runtime override for local test servers.
export const DEFAULT_BACKEND_URL = process.env.EXPO_PUBLIC_BACKEND_URL || '';
const BACKEND_URL_OVERRIDE_KEY = 'snitch_backend_url_override';

// MOBILE_BACKEND_URL is kept as a live-updating export (not a frozen const)
// for the one existing direct import (app/auth.tsx's connection display).
export let MOBILE_BACKEND_URL = DEFAULT_BACKEND_URL;

const DEFAULT_TIMEOUT_MS = 10000;
const UPLOAD_TIMEOUT_MS = 180000;

const STORAGE_KEY = 'snitch_auth_token';
const SECURE_SESSION_KEY = 'snitch_auth_session_v2';

type StoredAuthSession = ProtectedAuthSession;

export type NearbyVenueSuggestion = {
  provider: string;
  provider_label: string;
  place_provider_id: string | null;
  name: string;
  address: string;
  city: string | null;
  latitude: number | null;
  longitude: number | null;
  distance: number | null;
  categories: string[];
};

type ServerTimePayload = {
  serverTime: string;
  server_time?: string;
  unix_ms?: number;
  clockSkewToleranceMs?: number;
  minimum_mobile_app_version?: string;
  minimum_evidence_contract_version?: string;
  minimum_signed_payload_contract_version?: number;
};

const getBackendConfigHint = () => {
  if (!MOBILE_BACKEND_URL) {
    return 'Mobile backend URL is not configured. Set EXPO_PUBLIC_BACKEND_URL to your root backend, for example http://192.168.x.x:3001.';
  }

  const looksLocalhost = /localhost|127\.0\.0\.1/i.test(MOBILE_BACKEND_URL);
  if (looksLocalhost && Platform.OS !== 'web') {
    return 'This app is using localhost. On a physical phone, localhost points to the phone itself. Use your Mac LAN IP or a public tunnel instead.';
  }

  return null;
};

export const getMobileBackendHint = () => getBackendConfigHint();

const apiBase = () => `${MOBILE_BACKEND_URL}/api`;

const fetchWithTimeout = async (url: string, options: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      redirect: 'error',
      signal: options.signal ?? controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
};

class ApiClient {
  private token: string | null = null;
  private tokenOwnerUserId: string | null = null;
  private tokenOrigin: string | null = null;

  async init() {
    if (MOBILE_BACKEND_URL) {
      // Fail before authentication or capture if the build-time production
      // origin is not a bare HTTPS origin (debug builds may use HTTP).
      MOBILE_BACKEND_URL = normalizePinnedOrigin(MOBILE_BACKEND_URL);
    }
    if (__DEV__) try {
      const override = await AsyncStorage.getItem(BACKEND_URL_OVERRIDE_KEY);
      if (override && override.trim()) {
        MOBILE_BACKEND_URL = normalizePinnedOrigin(override.trim());
      }
    } catch {}

    let restoredFromSecureStore = false;
    let stored = await getProtectedAuthSession().catch(() => null);
    if (!stored) {
      stored = await SecureStore.getItemAsync(SECURE_SESSION_KEY)
        .then((value) => (value ? JSON.parse(value) as StoredAuthSession : null))
        .catch(() => null);
      restoredFromSecureStore = Boolean(stored);
    }
    if (!stored) {
      // One-time migration from the historical AsyncStorage bearer token.
      const [legacyToken, legacyUser] = await Promise.all([
        AsyncStorage.getItem(STORAGE_KEY).catch(() => null),
        AsyncStorage.getItem('snitch_user').catch(() => null),
      ]);
      const migrated = MOBILE_BACKEND_URL
        ? buildLegacyAuthSession(legacyToken, legacyUser, normalizePinnedOrigin(MOBILE_BACKEND_URL))
        : null;
      if (migrated) {
        stored = migrated;
        await this.persistSession(stored);
        await AsyncStorage.removeItem(STORAGE_KEY);
      }
    }
    if (stored && MOBILE_BACKEND_URL && normalizePinnedOrigin(stored.origin) === normalizePinnedOrigin(MOBILE_BACKEND_URL)) {
      if (restoredFromSecureStore) {
        // Repair a missing native Keystore envelope so WorkManager can resume
        // without waiting for the user to sign in again.
        await setProtectedAuthSession(stored.token, stored.ownerUserId, stored.origin);
      }
      this.token = stored.token;
      this.tokenOwnerUserId = stored.ownerUserId;
      this.tokenOrigin = stored.origin;
    } else if (stored) {
      // Never leave a background credential active for an origin this build
      // is not configured to use.
      await this.setToken(null);
    }
  }

  async setToken(token: string | null, ownerUserId?: string | null) {
    if (token) {
      if (!ownerUserId) throw new Error('Authenticated user identity is required to protect the access token.');
      const session = {
        token,
        ownerUserId,
        origin: normalizePinnedOrigin(MOBILE_BACKEND_URL),
      };
      await this.persistSession(session);
      this.token = token;
      this.tokenOwnerUserId = ownerUserId;
      this.tokenOrigin = session.origin;
      await AsyncStorage.removeItem(STORAGE_KEY);
    } else {
      this.token = null;
      this.tokenOwnerUserId = null;
      this.tokenOrigin = null;
      await Promise.all([
        SecureStore.deleteItemAsync(SECURE_SESSION_KEY).catch(() => {}),
        clearProtectedAuthSession().catch(() => false),
        AsyncStorage.removeItem(STORAGE_KEY),
      ]);
    }
  }

  getToken() {
    return this.token;
  }

  getTokenOwnerUserId() {
    return this.tokenOwnerUserId;
  }

  // Debug-only local/test override. Production releases stay on the origin
  // baked into the build; null clears back to that default.
  getBackendUrl() {
    return MOBILE_BACKEND_URL;
  }

  getDefaultBackendUrl() {
    return DEFAULT_BACKEND_URL;
  }

  async setBackendUrl(url: string | null) {
    if (!__DEV__) {
      throw new Error('Production builds cannot persist or select an arbitrary evidence backend.');
    }
    const trimmed = url && url.trim() ? url.trim().replace(/\/+$/, '') : null;
    const next = trimmed ? normalizePinnedOrigin(trimmed) : DEFAULT_BACKEND_URL;
    if (this.token && this.tokenOrigin && normalizePinnedOrigin(next) !== normalizePinnedOrigin(this.tokenOrigin)) {
      throw new Error('Sign out before changing the development backend so a token cannot cross origins.');
    }
    MOBILE_BACKEND_URL = next;
    if (trimmed) {
      await AsyncStorage.setItem(BACKEND_URL_OVERRIDE_KEY, trimmed);
    } else {
      await AsyncStorage.removeItem(BACKEND_URL_OVERRIDE_KEY);
    }
  }

  private async persistSession(session: StoredAuthSession) {
    await SecureStore.setItemAsync(SECURE_SESSION_KEY, JSON.stringify(session));
    try {
      await setProtectedAuthSession(session.token, session.ownerUserId, session.origin);
    } catch (error) {
      await SecureStore.deleteItemAsync(SECURE_SESSION_KEY).catch(() => {});
      throw error;
    }
  }

  private async request(path: string, options: RequestInit = {}) {
    const backendHint = getBackendConfigHint();
    if (!MOBILE_BACKEND_URL) {
      throw new Error(backendHint || 'Mobile backend URL is not configured.');
    }
    this.assertCurrentTokenOrigin();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(options.headers as Record<string, string> || {}),
    };
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }
    let res: Response;
    try {
      res = await fetchWithTimeout(`${apiBase()}${path}`, { ...options, headers });
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        throw new Error('Request timed out. Check that the root backend is reachable from this device.');
      }
      throw new Error(backendHint || 'Network request failed. Check that the root backend is reachable from this device.');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Request failed' }));
      const failure: Error & { status?: number; code?: string; body?: any } = new Error(err.error || err.detail || `HTTP ${res.status}`);
      // The outbox retry engine branches on this: 4xx = permanent (blocked
      // for human attention), everything else = transient (retry/backoff).
      failure.status = res.status;
      if (err.code) failure.code = err.code;
      // Full parsed body so callers can read structured fields (e.g. the
      // re-enrollment challenge_id on a 409 device_key_rotation_required).
      failure.body = err;
      throw failure;
    }
    return res.json();
  }

  // Auth — phone-primary (2026-07-15): the E.164 phone is the account
  // identifier; email is optional and arrives via completeSetup.
  signup(phoneE164: string, password: string, displayName?: string, referralCode?: string) {
    return this.request('/mobile/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ phone_e164: phoneE164, password, displayName, referralCode }),
    });
  }

  // identifier = phone (primary) or email (legacy accounts).
  login(identifier: string, password: string) {
    return this.request('/mobile/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier, password }),
    });
  }

  // "Finish account setup": attach optional email / display name post-signup.
  completeSetup(fields: { email?: string; displayName?: string }) {
    return this.request('/mobile/auth/complete-setup', {
      method: 'POST',
      body: JSON.stringify(fields),
    }) as Promise<{ user: { user_id: string; phone_e164: string | null; email: string | null; display_name: string; trust_tier: string } }>;
  }

  getSession() {
    return this.request('/mobile/auth/me');
  }

  // Capture
  registerInstall(deviceModel: string, osVersion: string, appVersion: string, publicKey?: string | null) {
    return this.request('/mobile/capture/install', {
      method: 'POST',
      body: JSON.stringify({
        device_model: deviceModel,
        os_version: osVersion,
        app_version: appVersion,
        public_key: publicKey || null,
      }),
    });
  }

  // OTP-gated re-enrollment (Device Identity & Key Lifecycle v1). Sends the
  // code to the phone for a live challenge issued by registerInstall's 409.
  // phoneE164 is optional: when the account has a verified number on file the
  // server sends there regardless (continuity-of-person).
  requestReenrollOtp(challengeId: string, installId: string, phoneE164?: string | null) {
    return this.request('/mobile/identity/otp/request', {
      method: 'POST',
      body: JSON.stringify({ challenge_id: challengeId, install_id: installId, phone_e164: phoneE164 || null }),
    }) as Promise<{ sent: boolean; phone_e164_masked: string; phone_on_file: boolean }>;
  }

  // Verify the code; on success the server activates the re-enrolled key and
  // returns the new device_key_id.
  verifyReenrollOtp(challengeId: string, installId: string, phoneE164: string | null, code: string) {
    return this.request('/mobile/identity/otp/verify', {
      method: 'POST',
      body: JSON.stringify({ challenge_id: challengeId, install_id: installId, phone_e164: phoneE164 || null, code }),
    }) as Promise<{ enrolled: boolean; device_key_id: string; idempotent?: boolean }>;
  }

  // Signup phone binding (spec addendum 2026-07-15): verify a phone for the
  // authenticated account so future re-enrollments are locked to it.
  requestPhoneOtp(phoneE164: string) {
    return this.request('/mobile/identity/phone/request', {
      method: 'POST',
      body: JSON.stringify({ phone_e164: phoneE164 }),
    }) as Promise<{ sent: boolean; phone_e164_masked: string }>;
  }

  verifyPhoneOtp(phoneE164: string, code: string) {
    return this.request('/mobile/identity/phone/verify', {
      method: 'POST',
      body: JSON.stringify({ phone_e164: phoneE164, code }),
    }) as Promise<{ phone_verified: boolean; phone_e164_masked: string; idempotent?: boolean }>;
  }

  createSession(installId: string, lat?: number, lng?: number) {
    return this.request('/mobile/capture/session', {
      method: 'POST',
      body: JSON.stringify({ install_id: installId, location_lat: lat, location_lng: lng }),
    });
  }

  getNearbyVenues(lat: number, lng: number, accuracy?: number | null, altitude?: number | null, provider?: string) {
    const search = new URLSearchParams({
      ll: `${lat},${lng}`,
    });
    if (accuracy != null) {
      search.set('hacc', String(accuracy));
    }
    if (altitude != null) {
      search.set('altitude', String(altitude));
    }
    if (provider) {
      search.set('provider', provider);
    }
    return this.request(`/nearby-venues?${search.toString()}`) as Promise<{
      provider: string;
      providerLabel: string;
      availableProviders: string[];
      bestMatch: string | null;
      suggestions: NearbyVenueSuggestion[];
    }>;
  }

  getServerTime() {
    return this.request('/capture/time').then((payload: ServerTimePayload) => ({
      ...payload,
      serverTime: payload.serverTime || payload.server_time || new Date().toISOString(),
      unix_ms: payload.unix_ms ?? new Date(payload.serverTime || payload.server_time || Date.now()).getTime(),
    }));
  }

  startSession(sessionId: string) {
    return this.request(`/mobile/capture/session/${sessionId}/start`, { method: 'POST' });
  }

  createSubmission(data: any) {
    // v2: production-shaped, lossless capture store (data.production.*).
    return this.request('/mobile/v2/capture/submissions', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async uploadMedia(submissionId: string, file: { uri: string; name: string; type: string }) {
    const backendHint = getBackendConfigHint();
    if (!MOBILE_BACKEND_URL) {
      throw new Error(backendHint || 'Mobile backend URL is not configured.');
    }
    this.assertCurrentTokenOrigin();

    const formData = new FormData();
    formData.append('video', {
      uri: file.uri,
      name: file.name,
      type: file.type,
    } as any);

    const headers: Record<string, string> = {};
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    let res: Response;
    try {
      res = await fetchWithTimeout(`${apiBase()}/mobile/v2/capture/submissions/${submissionId}/upload`, {
        method: 'POST',
        headers,
        body: formData,
      }, UPLOAD_TIMEOUT_MS);
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        throw new Error('Upload timed out. Large video uploads over mobile data or public tunnels can take longer than normal.');
      }
      throw new Error(backendHint || 'Upload failed because the backend is not reachable from this device.');
    }

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Upload failed' }));
      throw new Error(err.error || err.detail || `HTTP ${res.status}`);
    }

    return res.json();
  }

  // Optional, non-blocking bonus venue-evidence photo (bill/UPI QR, event
  // poster, signage, ...) — see captureProtocols.ts's bonusAsk. Same shape as
  // uploadMedia, single-shot (the photo is small; no chunking needed).
  async uploadVenuePhoto(submissionId: string, file: { uri: string; name: string; type: string }) {
    const backendHint = getBackendConfigHint();
    if (!MOBILE_BACKEND_URL) {
      throw new Error(backendHint || 'Mobile backend URL is not configured.');
    }
    this.assertCurrentTokenOrigin();

    const formData = new FormData();
    formData.append('photo', {
      uri: file.uri,
      name: file.name,
      type: file.type,
    } as any);

    const headers: Record<string, string> = {};
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    let res: Response;
    try {
      res = await fetchWithTimeout(`${apiBase()}/mobile/v2/capture/submissions/${submissionId}/venue-photo`, {
        method: 'POST',
        headers,
        body: formData,
      }, UPLOAD_TIMEOUT_MS);
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        throw new Error('Photo upload timed out.');
      }
      throw new Error(backendHint || 'Upload failed because the backend is not reachable from this device.');
    }

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Upload failed' }));
      throw new Error(err.error || err.detail || `HTTP ${res.status}`);
    }

    return res.json();
  }

  finalizeSubmission(
    submissionId: string,
    mediaHash: string,
    attestation?: { signature: string; signed: Record<string, unknown> } | null,
    gpsTrack?: Record<string, unknown>[] | null,
    clientTimings?: Record<string, number | null> | null,
  ) {
    return this.request(`/mobile/v2/capture/submissions/${submissionId}/finalize`, {
      method: 'POST',
      body: JSON.stringify({
        media_hash: mediaHash,
        signature: attestation?.signature || null,
        signed_payload: attestation?.signed || null,
        gps_track: gpsTrack && gpsTrack.length >= 2 ? gpsTrack : null,
        // Stage timings measured on-device (hash/create/upload ms) — persisted
        // server-side as the record→submission latency baseline. Not signed;
        // informational telemetry only.
        client_timings: clientTimings || null,
      }),
    });
  }

  getSubmissionStatus(submissionId: string) {
    return this.request(`/mobile/v2/capture/submissions/${submissionId}/status`);
  }

  // ── Chunked / resumable upload (used by the outbox; chunk PUTs themselves
  // go through FileSystem.uploadAsync for raw binary streaming) ──
  getChunkStatus(submissionId: string): Promise<{ uploaded: boolean; received: number[] }> {
    return this.request(`/mobile/v2/capture/submissions/${submissionId}/upload/chunks`);
  }

  completeChunkedUpload(
    submissionId: string,
    body: { total_chunks: number; file_name: string; mime_type: string },
  ) {
    return this.request(`/mobile/v2/capture/submissions/${submissionId}/upload/complete`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // User
  getProfile() {
    return this.request('/user/profile');
  }

  getSubmissions(status?: string) {
    const q = status && status !== 'all' ? `?status=${status}` : '';
    return this.request(`/user/submissions${q}`);
  }

  getRewards() {
    return this.request('/user/rewards');
  }

  getTrust() {
    return this.request('/user/trust');
  }

  // Health
  health() {
    return this.request('/health');
  }

  private assertCurrentTokenOrigin() {
    if (this.token && this.tokenOrigin
        && normalizePinnedOrigin(MOBILE_BACKEND_URL) !== normalizePinnedOrigin(this.tokenOrigin)) {
      throw new Error('The protected session is pinned to another backend origin. Sign in again.');
    }
  }
}

export const api = new ApiClient();
