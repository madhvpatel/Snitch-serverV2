import { NativeModules, Platform } from 'react-native';

export const EVIDENCE_CONTRACT_VERSION = 'evidence-contract-v2' as const;
export const SIGNED_PAYLOAD_CONTRACT_VERSION = 2 as const;
export const CANONICALIZATION_VERSION = 'sorted-json-v1' as const;

type NativeRuntimeInfo = {
  packageName: string;
  versionName: string;
  versionCode: number;
  release: string;
  debug: boolean;
  hardwareAttestationState: 'not_collected_or_verified';
};

export type NativeEvidenceItem = {
  id: string;
  sessionId: string;
  recordType: 'capture-draft' | 'outbox';
  state: string;
  ownerUserId: string;
  installId: string;
  deviceKeyId: string;
  origin: string;
  evidenceContractVersion: string;
  signedPayloadContractVersion: number;
  canonicalizationVersion: string;
  appRelease: string;
  mediaPath: string;
  mediaUri: string | null;
  mediaSha256: string;
  fileSize: number;
  mimeType: string;
  fileName: string;
  submissionId: string | null;
  referenceId: string | null;
  recovered: number;
  durableSaveMs: number;
  [key: string]: unknown;
};

type NativeReliabilityModule = {
  getRuntimeInfo(): Promise<NativeRuntimeInfo>;
  commitCaptureDraft(manifestJson: string, sourceUri: string): Promise<NativeEvidenceItem>;
  updateCaptureDraftRouteParams(captureId: string, routeParamsJson: string): Promise<NativeEvidenceItem>;
  activateCaptureDraft(captureId: string, queueJson: string, venuePhotoUri: string | null): Promise<NativeEvidenceItem>;
  discardCaptureDraft(captureId: string): Promise<NativeEvidenceItem>;
  reconcileEvidenceStore(): Promise<{ recovered: number; missing: number; items: NativeEvidenceItem[] }>;
  getEvidenceItem(captureId: string): Promise<NativeEvidenceItem | null>;
  listEvidenceItems(ownerUserId?: string | null): Promise<NativeEvidenceItem[]>;
  setProtectedAuthSession(token: string, ownerUserId: string, origin: string): Promise<boolean>;
  getProtectedAuthSession(): Promise<{ token: string; ownerUserId: string; origin: string } | null>;
  clearProtectedAuthSession(): Promise<boolean>;
  storeProtectedSigningKey(deviceKeyId: string, privateScalarHex: string): Promise<boolean>;
  scheduleEvidenceUploads(ownerUserId?: string | null): Promise<boolean>;
  cancelEvidenceUpload(captureId: string): Promise<NativeEvidenceItem>;
};

const nativeModule = NativeModules.EvidenceReliability as NativeReliabilityModule | undefined;
export const nativeReliabilityAvailable = Platform.OS === 'android' && Boolean(nativeModule);

let runtimeInfoPromise: Promise<NativeRuntimeInfo> | null = null;

export const getRuntimeInfo = async (): Promise<NativeRuntimeInfo> => {
  if (!nativeReliabilityAvailable || !nativeModule) {
    return {
      packageName: 'unavailable',
      versionName: '1.0.0',
      versionCode: 1,
      release: '1.0.0+1-js-fallback',
      debug: __DEV__,
      hardwareAttestationState: 'not_collected_or_verified',
    };
  }
  runtimeInfoPromise ||= nativeModule.getRuntimeInfo();
  return runtimeInfoPromise;
};

export const normalizePinnedOrigin = (value: string): string => {
  const parsed = new URL(value);
  const allowedProtocol = parsed.protocol === 'https:' || (__DEV__ && parsed.protocol === 'http:');
  if (!allowedProtocol || !parsed.host || parsed.username || parsed.password
      || !['', '/'].includes(parsed.pathname) || parsed.search || parsed.hash) {
    throw new Error('The evidence backend must be a bare HTTPS origin without credentials, path, query or fragment.');
  }
  return parsed.origin.replace(/\/$/, '');
};

export const commitCaptureDraft = async ({
  sourceUri,
  ownerUserId,
  installId,
  deviceKeyId,
  origin,
  sessionId,
  mediaSha256,
  fileSize,
  mimeType,
  fileName,
  routeParams,
}: {
  sourceUri: string;
  ownerUserId: string;
  installId: string;
  deviceKeyId: string;
  origin: string;
  sessionId: string;
  mediaSha256?: string | null;
  fileSize: number;
  mimeType: string;
  fileName: string;
  routeParams: Record<string, string>;
}): Promise<{
  captureId: string;
  mediaUri: string;
  mediaSha256: string;
  fileSize: number;
  durableSaveMs: number;
  native: boolean;
  recovered: boolean;
}> => {
  if (!ownerUserId || !installId || !deviceKeyId || !sessionId) {
    throw new Error('The capture cannot be secured without its immutable account, install, key and session identity.');
  }
  if (!nativeReliabilityAvailable || !nativeModule) {
    if (!mediaSha256) throw new Error('The fallback custody path requires a precomputed media commitment.');
    return {
      captureId: '', mediaUri: sourceUri, mediaSha256, fileSize,
      durableSaveMs: 0, native: false, recovered: false,
    };
  }
  const runtime = await getRuntimeInfo();
  const item = await nativeModule.commitCaptureDraft(JSON.stringify({
    ownerUserId,
    installId,
    deviceKeyId,
    origin: normalizePinnedOrigin(origin),
    evidenceContractVersion: EVIDENCE_CONTRACT_VERSION,
    signedPayloadContractVersion: SIGNED_PAYLOAD_CONTRACT_VERSION,
    canonicalizationVersion: CANONICALIZATION_VERSION,
    appRelease: runtime.release,
    hardwareAttestationState: runtime.hardwareAttestationState,
    createdAtEpochMs: Date.now(),
    sessionId,
    mediaSha256,
    fileSize,
    mimeType,
    fileName,
    routeParams,
  }), sourceUri);
  if (!item?.id || !item.mediaUri || !item.mediaSha256 || (mediaSha256 && item.mediaSha256 !== mediaSha256)) {
    throw new Error('The native custody layer did not confirm the durable capture and hash commitment.');
  }
  return {
    captureId: item.id,
    mediaUri: item.mediaUri,
    mediaSha256: item.mediaSha256,
    fileSize: item.fileSize,
    durableSaveMs: item.durableSaveMs,
    native: true,
    recovered: Boolean(item.recovered),
  };
};

export const updateCaptureDraftRouteParams = async (
  captureId: string,
  routeParams: Record<string, string>,
): Promise<void> => {
  if (!captureId || !nativeReliabilityAvailable || !nativeModule) return;
  await nativeModule.updateCaptureDraftRouteParams(captureId, JSON.stringify(routeParams));
};

export const activateCaptureDraft = async (
  captureId: string,
  queue: Record<string, unknown>,
  venuePhotoUri?: string | null,
): Promise<NativeEvidenceItem | null> => {
  if (!captureId || !nativeReliabilityAvailable || !nativeModule) return null;
  return nativeModule.activateCaptureDraft(captureId, JSON.stringify(queue), venuePhotoUri || null);
};

export const discardCaptureDraft = async (captureId: string): Promise<void> => {
  if (!captureId || !nativeReliabilityAvailable || !nativeModule) return;
  await nativeModule.discardCaptureDraft(captureId);
};

export const reconcileEvidenceStore = async () => {
  if (!nativeReliabilityAvailable || !nativeModule) return { recovered: 0, missing: 0, items: [] as NativeEvidenceItem[] };
  return nativeModule.reconcileEvidenceStore();
};

export const listNativeEvidenceItems = async (ownerUserId?: string | null) => {
  if (!nativeReliabilityAvailable || !nativeModule) return [] as NativeEvidenceItem[];
  return nativeModule.listEvidenceItems(ownerUserId || null);
};

export const getNativeEvidenceItem = async (captureId: string) => {
  if (!captureId || !nativeReliabilityAvailable || !nativeModule) return null;
  return nativeModule.getEvidenceItem(captureId);
};

export const setProtectedAuthSession = async (token: string, ownerUserId: string, origin: string) => {
  if (!nativeReliabilityAvailable || !nativeModule) return false;
  return nativeModule.setProtectedAuthSession(token, ownerUserId, normalizePinnedOrigin(origin));
};

export const getProtectedAuthSession = async () => {
  if (!nativeReliabilityAvailable || !nativeModule) return null;
  return nativeModule.getProtectedAuthSession();
};

export const clearProtectedAuthSession = async () => {
  if (!nativeReliabilityAvailable || !nativeModule) return false;
  return nativeModule.clearProtectedAuthSession();
};

export const storeProtectedSigningKey = async (deviceKeyId: string, privateScalarHex: string) => {
  if (!nativeReliabilityAvailable || !nativeModule) return false;
  return nativeModule.storeProtectedSigningKey(deviceKeyId, privateScalarHex);
};

export const scheduleNativeEvidenceUploads = async (ownerUserId?: string | null) => {
  if (!nativeReliabilityAvailable || !nativeModule) return false;
  return nativeModule.scheduleEvidenceUploads(ownerUserId || null);
};

export const cancelNativeEvidenceUpload = async (captureId: string) => {
  if (!nativeReliabilityAvailable || !nativeModule) return null;
  return nativeModule.cancelEvidenceUpload(captureId);
};

const versionParts = (value: string): number[] => value.split('+')[0].split('-')[0]
  .split('.').slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);

const isVersionBelow = (actual: string, minimum: string): boolean => {
  const left = versionParts(actual);
  const right = versionParts(minimum);
  for (let index = 0; index < 3; index += 1) {
    if ((left[index] || 0) !== (right[index] || 0)) return (left[index] || 0) < (right[index] || 0);
  }
  return false;
};

export const assertServerCaptureCompatibility = async (server: {
  minimum_mobile_app_version?: string;
  minimum_evidence_contract_version?: string;
  minimum_signed_payload_contract_version?: number;
}): Promise<void> => {
  const runtime = await getRuntimeInfo();
  const minimumApp = server.minimum_mobile_app_version || '0.0.0';
  if (isVersionBelow(runtime.versionName, minimumApp)) {
    throw new Error(`This capture app must be upgraded to ${minimumApp} or newer before recording evidence.`);
  }
  const minimumEvidence = server.minimum_evidence_contract_version || 'evidence-contract-v1';
  if (!['evidence-contract-v1', EVIDENCE_CONTRACT_VERSION].includes(minimumEvidence)) {
    throw new Error(`The server requires unsupported evidence contract ${minimumEvidence}. Upgrade before recording.`);
  }
  if (Number(server.minimum_signed_payload_contract_version || 1) > SIGNED_PAYLOAD_CONTRACT_VERSION) {
    throw new Error('The server requires a newer signed-evidence format. Upgrade before recording.');
  }
};
