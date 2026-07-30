import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';
import { p256 } from '@noble/curves/p256';
import { canonicalize } from './signedPayloadContract';
import { storeProtectedSigningKey } from './captureReliability';

// Private signing key never leaves SecureStore (Keychain / Keystore-backed).
const PRIV_KEY_STORE = 'snitch_device_priv_p256';

// DER SubjectPublicKeyInfo prefix for an uncompressed P-256 (prime256v1) point.
// Prepended to the 65-byte raw public key so the server can importKey('spki', …),
// matching verifyInstallSignature's { name: 'ECDSA', namedCurve: 'P-256' } contract.
const SPKI_P256_PREFIX = Uint8Array.from([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Self-contained base64 encoder so we never depend on a btoa polyfill being present.
const bytesToBase64 = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
};

const hexToBytes = (hex: string): Uint8Array => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
};

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');

const utf8Bytes = (text: string): Uint8Array => {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text);
  }
  // Canonical payloads are ASCII (ids, hashes, ISO times, numeric strings),
  // so a byte-per-char fallback is exact here.
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    out[i] = text.charCodeAt(i) & 0xff;
  }
  return out;
};

// Canonicalization lives in the shared signing contract module (paired with
// server/signedPayloadContract.js and guarded by the contract test).
export { canonicalize };

// Generate a P-256 private scalar using expo-crypto's CSPRNG. We deliberately
// avoid noble's p256.utils.randomPrivateKey(), which relies on a global
// crypto.getRandomValues that the Hermes runtime does not provide — that would
// throw at keygen and (via the caller's catch) silently produce unsigned
// submissions. expo-crypto's getRandomBytes is native and known-good on-device.
const generatePrivateKey = (): Uint8Array => {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = Crypto.getRandomBytes(32);
    if (p256.utils.isValidPrivateKey(candidate)) {
      return candidate;
    }
  }
  throw new Error('Failed to generate a valid device key');
};

let cachedPriv: Uint8Array | null = null;
// Set true when loadOrCreatePrivateKey mints a FRESH key because SecureStore had
// none — i.e. a reinstall or keystore wipe. The caller (AuthContext) consumes
// this to (a) re-enroll the new public key and (b) invalidate any unfinished
// captures signed by the now-missing old key (spec D5).
let keyWasRegenerated = false;

// Read-and-clear the regeneration flag. Returns true exactly once after a fresh
// key was created this launch.
export const consumeKeyRegeneratedFlag = (): boolean => {
  const was = keyWasRegenerated;
  keyWasRegenerated = false;
  return was;
};

const loadOrCreatePrivateKey = async (): Promise<Uint8Array> => {
  if (cachedPriv) {
    return cachedPriv;
  }
  let hex: string | null = null;
  try {
    hex = await SecureStore.getItemAsync(PRIV_KEY_STORE);
  } catch {
    hex = null;
  }
  if (hex) {
    cachedPriv = hexToBytes(hex);
    return cachedPriv;
  }
  const priv = generatePrivateKey();
  await SecureStore.setItemAsync(PRIV_KEY_STORE, bytesToHex(priv));
  cachedPriv = priv;
  keyWasRegenerated = true;
  return priv;
};

/**
 * SPKI base64 public key for this device. Generates and persists a keypair on
 * first call. Send this at install registration; the server stores it and uses
 * it to verify the finalize signature.
 */
export const getDevicePublicKeySpki = async (): Promise<string> => {
  const priv = await loadOrCreatePrivateKey();
  const pubRaw = p256.getPublicKey(priv, false); // 65-byte uncompressed point
  const spki = new Uint8Array(SPKI_P256_PREFIX.length + pubRaw.length);
  spki.set(SPKI_P256_PREFIX, 0);
  spki.set(pubRaw, SPKI_P256_PREFIX.length);
  return bytesToBase64(spki);
};

/**
 * Sign a payload object: SHA-256(canonical) → ECDSA P-256 → raw r||s → base64.
 * WebCrypto's ECDSA verify expects the IEEE-P1363 (r||s) signature form, which
 * is exactly what toCompactRawBytes() produces.
 */
export const signPayload = async (payload: Record<string, unknown>): Promise<string> => {
  const priv = await loadOrCreatePrivateKey();
  const digest = await Crypto.digest(
    Crypto.CryptoDigestAlgorithm.SHA256,
    utf8Bytes(canonicalize(payload)) as unknown as ArrayBuffer,
  );
  const signature = p256.sign(new Uint8Array(digest), priv).toCompactRawBytes();
  return bytesToBase64(signature);
};

/**
 * Copies the already-enrolled scalar into the native Keystore envelope keyed
 * by its immutable server device-key id. The scalar is not returned to UI or
 * telemetry; this is the bounded handoff that lets WorkManager sign after the
 * React process has died. Historical key ids are deliberately retained.
 */
export const syncSigningKeyToNative = async (deviceKeyId: string): Promise<void> => {
  if (!deviceKeyId) throw new Error('Device key id is required for native signing continuity.');
  const priv = await loadOrCreatePrivateKey();
  await storeProtectedSigningKey(deviceKeyId, bytesToHex(priv));
};
