import NetInfo, { type NetInfoState } from '@react-native-community/netinfo';
import Constants from 'expo-constants';
import * as Location from 'expo-location';
import { PermissionsAndroid, Platform } from 'react-native';

type BleModule = typeof import('react-native-ble-plx');
type BleManagerInstance = import('react-native-ble-plx').BleManager;
type BleDevice = import('react-native-ble-plx').Device;
type BleState = import('react-native-ble-plx').State;

export type RadioCollectionStatus = 'captured' | 'not_connected' | 'unavailable' | 'unsupported';

export type NearbyWifiNetwork = {
  ssid: string | null;
  bssid: string;
  rssi: number;
  frequency: number;
  capabilities: string | null;
};

export type NearbyBluetoothDevice = {
  id: string;
  name: string | null;
  localName: string | null;
  displayName: string | null;
  inferredType: string | null;
  manufacturerId: number | null;
  manufacturerName: string | null;
  rssi: number | null;
  serviceUUIDs: string[];
  manufacturerDataPresent: boolean;
  txPowerLevel: number | null;
};

export type RadioEndpointEvidence = {
  status: RadioCollectionStatus;
  captureMode: string;
  supportLevel: string;
  supportsNearbyScan: boolean;
  capturedAt: string;
  platform: string;
  executionEnvironment: string;
  observedTransportType: string | null;
  isConnected: boolean | null;
  isInternetReachable: boolean | null;
  isConnectionExpensive: boolean | null;
  ssid: string | null;
  bssid: string | null;
  strength: number | null;
  frequency: number | null;
  deviceCount: number | null;
  devices: NearbyBluetoothDevice[];
  networks: NearbyWifiNetwork[];
  note: string;
};

export type RadioEvidenceSnapshot = {
  phase: 'start' | 'end';
  capturedAt: string;
  wifi: RadioEndpointEvidence;
  bluetooth: RadioEndpointEvidence;
};

export type RadioEvidenceBundle = {
  collectionVersion: 'radio-evidence-v1';
  start: RadioEvidenceSnapshot | null;
  end: RadioEvidenceSnapshot | null;
  limitations: string[];
};

let netInfoConfigured = false;
let bleManagerPromise: Promise<BleManagerInstance | null> | null = null;

const getExecutionEnvironment = () => {
  const constants = Constants as unknown as { executionEnvironment?: string; appOwnership?: string };
  return constants.executionEnvironment || constants.appOwnership || 'unknown';
};

const isNativeBuild = () => Platform.OS !== 'web' && getExecutionEnvironment() !== 'storeClient';
const shouldAttemptIosWifiSsid = Platform.OS === 'ios' && isNativeBuild();

const ensureNetInfoConfigured = () => {
  if (netInfoConfigured) {
    return;
  }

  NetInfo.configure({
    shouldFetchWiFiSSID: shouldAttemptIosWifiSsid,
  });
  netInfoConfigured = true;
};

const pickBoolean = (value: unknown) => {
  if (value === true || value === false) {
    return value;
  }
  return null;
};

const pickFiniteNumber = (value: unknown) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

const emptyDevices: NearbyBluetoothDevice[] = [];
const emptyNetworks: NearbyWifiNetwork[] = [];

// ─── Wi-Fi Nearby Scan (Android only) ─────────────────────────────────────

// Android 13+ (API 33) gates Wi-Fi scans behind NEARBY_WIFI_DEVICES; older
// versions piggyback on fine location (already granted for GPS before capture).
// Requesting is idempotent — if already granted this resolves instantly.
const ensureAndroidWifiScanPermissions = async (): Promise<boolean> => {
  if (Platform.OS !== 'android') {
    return false;
  }
  const apiLevel = Number(Platform.Version);
  const permissions = [
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
    ...(apiLevel >= 33 && PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES
      ? [PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES]
      : []),
  ].filter(Boolean);
  try {
    const result = await PermissionsAndroid.requestMultiple(permissions);
    return permissions.every((permission) => result[permission] === PermissionsAndroid.RESULTS.GRANTED);
  } catch {
    return false;
  }
};

const scanNearbyWifiNetworks = async (): Promise<{
  status: RadioCollectionStatus;
  networks: NearbyWifiNetwork[];
  note: string;
}> => {
  if (Platform.OS !== 'android') {
    return {
      status: 'unsupported',
      networks: emptyNetworks,
      note: 'Nearby Wi-Fi scanning is only available on Android. iOS restricts access to the connected network only.',
    };
  }

  if (!isNativeBuild()) {
    return {
      status: 'unsupported',
      networks: emptyNetworks,
      note: 'Nearby Wi-Fi scanning requires a native development or release build.',
    };
  }

  const permitted = await ensureAndroidWifiScanPermissions();
  if (!permitted) {
    return {
      status: 'unavailable',
      networks: emptyNetworks,
      note: 'Wi-Fi scan permissions (fine location / nearby Wi-Fi devices) were not granted.',
    };
  }

  try {
    const WifiManager = (await import('react-native-wifi-reborn')).default;
    const raw: any[] = await WifiManager.loadWifiList();

    // Keep up to 30 APs — in dense clusters (markets, food courts, multi-floor
    // complexes) the weaker tail of the constellation is exactly what
    // disambiguates adjacent venues. Server caps at 40.
    const networks: NearbyWifiNetwork[] = raw
      .map((n) => ({
        ssid: typeof n.SSID === 'string' && n.SSID.trim() ? n.SSID : null,
        bssid: typeof n.BSSID === 'string' ? n.BSSID : '',
        rssi: typeof n.level === 'number' ? n.level : -100,
        frequency: typeof n.frequency === 'number' ? n.frequency : 0,
        capabilities: typeof n.capabilities === 'string' ? n.capabilities : null,
      }))
      .filter((n) => n.bssid)
      .sort((a, b) => b.rssi - a.rssi)
      .slice(0, 30);

    return {
      status: 'captured',
      networks,
      note: networks.length
        ? `Scanned ${networks.length} nearby Wi-Fi access point${networks.length === 1 ? '' : 's'}.`
        : 'Android Wi-Fi scan returned no nearby access points.',
    };
  } catch (err: any) {
    return {
      status: 'unavailable',
      networks: emptyNetworks,
      note: err?.message || 'Wi-Fi scan failed.',
    };
  }
};

// Classic Bluetooth SDP service-class UUIDs (1108/110a/etc.) almost never
// appear in BLE advertising packets — they're carried in classic-profile SDP
// records, not GATT service UUID lists, so this map rarely fires on its own.
// Kept as a fallback for dual-mode chipsets that mirror their class-of-device
// into the BLE AD structure. 0xFE2C (Google Fast Pair) is the one entry here
// that's genuinely BLE-native: it's Google's official Fast Pair GATT service
// UUID, and is advertised directly by a wide range of real speakers/earbuds
// (JBL, Bose, Sony, Anker Soundcore, Sennheiser, Skullcandy, Beats, etc.)
// regardless of chip vendor — verified against Google's Fast Pair spec.
const SERVICE_TYPE_MAP: Record<string, string> = {
  fe2c: 'Fast Pair Audio Accessory',
  '1108': 'Headset',
  '110a': 'BT Audio Source',
  '110b': 'BT Speaker',
  '110c': 'AV Remote',
  '110e': 'AV Remote',
  '110f': 'AV Remote',
  '111e': 'Hands-Free',
  '1112': 'Headset Gateway',
  '1812': 'HID Device',
  '180d': 'Heart Rate Monitor',
  '1810': 'BP Monitor',
  '1814': 'Running Sensor',
  '1816': 'Cycling Sensor',
  '1819': 'Navigation',
};

// Bluetooth SIG assigned company identifiers → brand label.
// First 2 bytes of manufacturer data are the company ID, little-endian.
// Verified against the official Bluetooth SIG company identifier registry
// (nordicsemi/bluetooth-numbers-database) — the previous 0x0019/0x003a/0x0026
// entries were wrong (they actually map to Rohde & Schwarz, Panasonic, and
// C Technologies respectively) and have been replaced with real IDs for
// popular speaker/audio brands.
const MANUFACTURER_NAMES: Record<number, string> = {
  0x004c: 'Apple',
  0x0006: 'Microsoft',
  0x0075: 'Samsung',
  0x00e0: 'Google',
  0x0171: 'Amazon',
  0x0059: 'Nordic Semiconductor',
  0x012d: 'Sony',
  0x0057: 'Harman (JBL)',
  0x009e: 'Bose',
  0x05a7: 'Sonos',
  0x01da: 'Logitech (Ultimate Ears)',
  0x0cc2: 'Anker (Soundcore)',
  0x0055: 'Plantronics/Poly',
  0x0150: 'Pioneer',
};

// inferredType values that indicate an audio playback/accessory device.
const AUDIO_ACCESSORY_TYPES = new Set([
  'Fast Pair Audio Accessory',
  'Headset',
  'BT Audio Source',
  'BT Speaker',
  'Headset Gateway',
  'Hands-Free',
  'AV Remote',
]);

// Normalise any UUID format to the 4-char 16-bit hex form used in SERVICE_TYPE_MAP.
const normalizeServiceUUID = (uuid: string): string => {
  const s = uuid.toLowerCase().replace(/-/g, '').replace(/^0x/, '');
  if (s.length === 32) return s.slice(4, 8); // 128-bit Bluetooth base UUID
  return s.padStart(4, '0').slice(-4);
};

const inferDeviceType = (serviceUUIDs: string[]): string | null => {
  for (const uuid of serviceUUIDs) {
    const type = SERVICE_TYPE_MAP[normalizeServiceUUID(uuid)];
    if (type) return type;
  }
  return null;
};

// Extract the Bluetooth SIG company ID from base64-encoded manufacturer data.
const extractManufacturerId = (b64: string | null | undefined): number | null => {
  if (!b64 || b64.length < 3) return null;
  try {
    const decoded = atob(b64);
    if (decoded.length < 2) return null;
    return decoded.charCodeAt(0) | (decoded.charCodeAt(1) << 8);
  } catch {
    return null;
  }
};

const toNearbyBluetoothDevice = (device: BleDevice): NearbyBluetoothDevice => {
  const localName = typeof device.localName === 'string' && device.localName.trim() ? device.localName : null;
  const name = typeof device.name === 'string' && device.name.trim() ? device.name : null;
  const serviceUUIDs = Array.isArray(device.serviceUUIDs) ? device.serviceUUIDs.filter(Boolean) : [];
  const inferredType = inferDeviceType(serviceUUIDs);
  const manufacturerId = extractManufacturerId((device as any).manufacturerData);
  const manufacturerName = manufacturerId != null ? (MANUFACTURER_NAMES[manufacturerId] ?? null) : null;

  // localName is from the live advertisement packet and is more reliable than
  // name, which requires a prior GATT connection or OS cache entry.
  const displayName = localName ?? name ?? inferredType ?? null;

  return {
    id: device.id,
    name,
    localName,
    displayName,
    inferredType,
    manufacturerId,
    manufacturerName,
    rssi: pickFiniteNumber(device.rssi),
    serviceUUIDs,
    manufacturerDataPresent: Boolean(device.manufacturerData),
    txPowerLevel: pickFiniteNumber(device.txPowerLevel),
  };
};

const getBleManager = async () => {
  if (bleManagerPromise) {
    return bleManagerPromise;
  }

  bleManagerPromise = (async () => {
    const ble = await import('react-native-ble-plx') as BleModule;
    return new ble.BleManager();
  })();

  return bleManagerPromise;
};

const waitForBlePoweredOn = async (manager: BleManagerInstance) => {
  const ble = await import('react-native-ble-plx') as BleModule;
  const currentState = await manager.state();
  if (currentState === ble.State.PoweredOn) {
    return currentState;
  }

  return new Promise<BleState>((resolve) => {
    const subscription = manager.onStateChange((nextState) => {
      if (
        nextState === ble.State.PoweredOn
        || nextState === ble.State.Unsupported
        || nextState === ble.State.Unauthorized
        || nextState === ble.State.PoweredOff
      ) {
        subscription.remove();
        resolve(nextState);
      }
    }, true);
  });
};

const ensureAndroidBlePermissions = async () => {
  if (Platform.OS !== 'android') {
    return true;
  }

  const permissions = [
    PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
    PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
  ].filter(Boolean);

  const result = await PermissionsAndroid.requestMultiple(permissions);
  return permissions.every((permission) => result[permission] === PermissionsAndroid.RESULTS.GRANTED);
};

const scanNearbyBluetoothDevices = async () => {
  if (!isNativeBuild()) {
    return {
      status: 'unsupported' as RadioCollectionStatus,
      supportLevel: 'requires_native_dev_or_release_build',
      note: 'Nearby BLE scanning is not active in Expo Go. Use a native development build or release build.',
      devices: emptyDevices,
    };
  }

  const permissionsGranted = await ensureAndroidBlePermissions();
  if (!permissionsGranted) {
    return {
      status: 'unavailable' as RadioCollectionStatus,
      supportLevel: 'permissions_required',
      note: 'Bluetooth scan permissions were not granted.',
      devices: emptyDevices,
    };
  }

  const manager = await getBleManager();
  if (!manager) {
    return {
      status: 'unsupported' as RadioCollectionStatus,
      supportLevel: 'native_module_unavailable',
      note: 'Bluetooth native module was not available in this build.',
      devices: emptyDevices,
    };
  }

  const poweredState = await waitForBlePoweredOn(manager);
  const ble = await import('react-native-ble-plx') as BleModule;
  if (poweredState !== ble.State.PoweredOn) {
    return {
      status: poweredState === ble.State.Unauthorized ? 'unavailable' as RadioCollectionStatus : 'unsupported' as RadioCollectionStatus,
      supportLevel: String(poweredState),
      note: poweredState === ble.State.PoweredOff
        ? 'Bluetooth is powered off.'
        : poweredState === ble.State.Unauthorized
          ? 'Bluetooth access was not authorized.'
          : 'Bluetooth scanning is not available in the current device state.',
      devices: emptyDevices,
    };
  }

  const devices = new Map<string, NearbyBluetoothDevice>();
  let scanError: string | null = null;

  await manager.startDeviceScan(null, { allowDuplicates: false }, (error, scannedDevice) => {
    if (error) {
      scanError = error.message || 'Bluetooth scan failed';
      return;
    }

    if (!scannedDevice?.id) {
      return;
    }

    const nextDevice = toNearbyBluetoothDevice(scannedDevice);
    const current = devices.get(nextDevice.id);
    if (!current || (nextDevice.rssi ?? -999) > (current.rssi ?? -999)) {
      devices.set(nextDevice.id, nextDevice);
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 4000));
  await manager.stopDeviceScan().catch(() => {});

  // Keep up to 20 BLE devices — venue-installed audio hardware (Fast Pair
  // speakers, soundbars) is often not the strongest signal in the room, and
  // the device constellation doubles as a venue fingerprint.
  const sortedDevices = [...devices.values()]
    .sort((left, right) => (right.rssi ?? -999) - (left.rssi ?? -999))
    .slice(0, 20);

  if (scanError && sortedDevices.length === 0) {
    return {
      status: 'unavailable' as RadioCollectionStatus,
      supportLevel: 'scan_failed',
      note: scanError,
      devices: emptyDevices,
    };
  }

  return {
    status: 'captured' as RadioCollectionStatus,
    supportLevel: 'nearby_ble_devices',
    note: sortedDevices.length
      ? `Captured ${sortedDevices.length} nearby BLE advertising device${sortedDevices.length === 1 ? '' : 's'}.`
      : 'No nearby BLE advertising devices were discovered during the scan window.',
    devices: sortedDevices,
  };
};

const buildWifiNote = (netInfo: NetInfoState) => {
  const base = 'This build captures current network context, not a nearby Wi-Fi scan.';

  if (netInfo.type !== 'wifi') {
    return `${base} Device was not connected to Wi-Fi during this snapshot.`;
  }

  if (Platform.OS === 'ios' && !shouldAttemptIosWifiSsid) {
    return `${base} SSID and BSSID are only attempted in a native development or release build.`;
  }

  if (!netInfo.details || !(netInfo.details as { ssid?: string | null }).ssid) {
    return `${base} Wi-Fi was active, but SSID details were unavailable on this platform/build.`;
  }

  return base;
};

const buildBluetoothNote = (transportType: string | null, supportLevel?: string) => {
  const base = 'Nearby BLE scanning is limited to BLE advertising devices and does not detect classic Bluetooth audio hardware.';
  if (supportLevel === 'requires_native_dev_or_release_build') {
    return `${base} This capture ran in Expo Go, so nearby BLE scanning was not available.`;
  }
  if (transportType === 'bluetooth') {
    return `${base} The device transport currently reports Bluetooth networking, but that is not the same as nearby-device discovery.`;
  }
  return base;
};

const buildWifiEvidence = async (netInfo: NetInfoState, capturedAt: string): Promise<RadioEndpointEvidence> => {
  const details = (netInfo.details || {}) as {
    isConnectionExpensive?: boolean;
    ssid?: string | null;
    bssid?: string | null;
    strength?: number | null;
    frequency?: number | null;
  };

  // Run the Android nearby scan in parallel — on iOS this resolves immediately.
  const nearbyScan = await scanNearbyWifiNetworks().catch(() => ({
    status: 'unavailable' as RadioCollectionStatus,
    networks: emptyNetworks,
    note: 'Wi-Fi scan failed.',
  }));

  let status: RadioCollectionStatus = 'unavailable';
  if (netInfo.type === 'wifi') {
    status = 'captured';
  } else if (Platform.OS === 'android' && nearbyScan.networks.length > 0) {
    // Not connected to WiFi but we found nearby APs — still useful evidence.
    status = 'captured';
  } else if (netInfo.type && netInfo.type !== 'none' && netInfo.type !== 'unknown') {
    status = 'not_connected';
  }

  const connectedSsid = typeof details.ssid === 'string' && details.ssid.trim() ? details.ssid : null;
  const note = Platform.OS === 'android' && nearbyScan.networks.length > 0
    ? nearbyScan.note
    : buildWifiNote(netInfo);

  return {
    status,
    captureMode: Platform.OS === 'android' ? 'nearby_wifi_scan' : 'current_network_context_only',
    supportLevel: Platform.OS === 'android' ? 'nearby_wifi_scan_available' : 'current_connection_only',
    supportsNearbyScan: Platform.OS === 'android',
    capturedAt,
    platform: Platform.OS,
    executionEnvironment: getExecutionEnvironment(),
    observedTransportType: netInfo.type || null,
    isConnected: pickBoolean(netInfo.isConnected),
    isInternetReachable: pickBoolean(netInfo.isInternetReachable),
    isConnectionExpensive: pickBoolean(details.isConnectionExpensive),
    ssid: connectedSsid,
    bssid: typeof details.bssid === 'string' && details.bssid.trim() ? details.bssid : null,
    strength: pickFiniteNumber(details.strength),
    frequency: pickFiniteNumber(details.frequency),
    deviceCount: Platform.OS === 'android' ? nearbyScan.networks.length : null,
    devices: emptyDevices,
    networks: nearbyScan.networks,
    note,
  };
};

const buildBluetoothEvidence = async (netInfo: NetInfoState, capturedAt: string): Promise<RadioEndpointEvidence> => {
  const scan = await scanNearbyBluetoothDevices();
  return {
    status: scan.status,
    captureMode: 'nearby_ble_scan',
    supportLevel: scan.supportLevel,
    supportsNearbyScan: scan.status === 'captured',
    capturedAt,
    platform: Platform.OS,
    executionEnvironment: getExecutionEnvironment(),
    observedTransportType: netInfo.type || null,
    isConnected: pickBoolean(netInfo.isConnected),
    isInternetReachable: pickBoolean(netInfo.isInternetReachable),
    isConnectionExpensive: null,
    ssid: null,
    bssid: null,
    strength: null,
    frequency: null,
    deviceCount: scan.devices.length,
    devices: scan.devices,
    networks: emptyNetworks,
    note: `${scan.note} ${buildBluetoothNote(netInfo.type || null, scan.supportLevel)}`.trim(),
  };
};

const bleFallback = (netInfo: NetInfoState, capturedAt: string): RadioEndpointEvidence => ({
  status: 'unavailable',
  captureMode: 'nearby_ble_scan',
  supportLevel: 'scan_failed',
  supportsNearbyScan: false,
  capturedAt,
  platform: Platform.OS,
  executionEnvironment: getExecutionEnvironment(),
  observedTransportType: netInfo.type || null,
  isConnected: pickBoolean(netInfo.isConnected),
  isInternetReachable: pickBoolean(netInfo.isInternetReachable),
  isConnectionExpensive: null,
  ssid: null,
  bssid: null,
  strength: null,
  frequency: null,
  deviceCount: 0,
  devices: emptyDevices,
  networks: emptyNetworks,
  note: 'Bluetooth scan failed unexpectedly in this build.',
});

const wifiFallback = (netInfo: NetInfoState, capturedAt: string): RadioEndpointEvidence => ({
  status: 'unavailable',
  captureMode: 'current_network_context_only',
  supportLevel: 'scan_failed',
  supportsNearbyScan: false,
  capturedAt,
  platform: Platform.OS,
  executionEnvironment: getExecutionEnvironment(),
  observedTransportType: netInfo.type || null,
  isConnected: pickBoolean(netInfo.isConnected),
  isInternetReachable: pickBoolean(netInfo.isInternetReachable),
  isConnectionExpensive: null,
  ssid: null,
  bssid: null,
  strength: null,
  frequency: null,
  deviceCount: null,
  devices: emptyDevices,
  networks: emptyNetworks,
  note: 'Wi-Fi evidence collection failed unexpectedly in this build.',
});

const makeEmptySnapshot = (phase: 'start' | 'end'): RadioEvidenceSnapshot => {
  const capturedAt = new Date().toISOString();
  const base = {
    status: 'unavailable' as RadioCollectionStatus,
    supportsNearbyScan: false,
    capturedAt,
    platform: Platform.OS,
    executionEnvironment: getExecutionEnvironment(),
    observedTransportType: null,
    isConnected: null,
    isInternetReachable: null,
    isConnectionExpensive: null,
    ssid: null,
    bssid: null,
    strength: null,
    frequency: null,
    deviceCount: null,
    devices: emptyDevices,
    networks: emptyNetworks,
    note: 'Radio evidence collection failed unexpectedly.',
  };
  return {
    phase,
    capturedAt,
    wifi: { ...base, captureMode: 'current_network_context_only', supportLevel: 'snapshot_failed' },
    bluetooth: { ...base, captureMode: 'nearby_ble_scan', supportLevel: 'snapshot_failed', deviceCount: 0 },
  };
};

export const collectRadioEvidenceSnapshot = async (
  phase: 'start' | 'end',
): Promise<RadioEvidenceSnapshot> => {
  try {
    ensureNetInfoConfigured();
    const netInfo = await NetInfo.fetch();
    const capturedAt = new Date().toISOString();

    const [wifi, bluetooth] = await Promise.all([
      buildWifiEvidence(netInfo, capturedAt).catch(() => wifiFallback(netInfo, capturedAt)),
      buildBluetoothEvidence(netInfo, capturedAt).catch(() => bleFallback(netInfo, capturedAt)),
    ]);

    return { phase, capturedAt, wifi, bluetooth };
  } catch {
    return makeEmptySnapshot(phase);
  }
};

export const buildRadioEvidenceBundle = (
  start: RadioEvidenceSnapshot | null,
  end: RadioEvidenceSnapshot | null,
): RadioEvidenceBundle => ({
  collectionVersion: 'radio-evidence-v1',
  start,
  end,
  limitations: [
    Platform.OS === 'android'
      ? 'Android Wi-Fi scan captures nearby access points; Android scan throttling may limit frequency of rescans.'
      : 'iOS Wi-Fi evidence is limited to the connected network; nearby AP scanning requires restricted entitlements.',
    'Nearby BLE scanning only captures BLE advertising devices, not classic Bluetooth audio hardware.',
  ],
});

export const serializeRadioEvidence = (bundle: RadioEvidenceBundle | null) => {
  if (!bundle) {
    return '';
  }
  return JSON.stringify(bundle);
};

export const parseRadioEvidenceParam = (value: unknown): RadioEvidenceBundle | null => {
  if (!value) {
    return null;
  }

  if (Array.isArray(value)) {
    return parseRadioEvidenceParam(value[0]);
  }

  if (typeof value === 'object') {
    return value as RadioEvidenceBundle;
  }

  if (typeof value !== 'string') {
    return null;
  }

  try {
    return JSON.parse(value) as RadioEvidenceBundle;
  } catch {
    return null;
  }
};

export const getLatestRadioEndpoint = (
  bundle: RadioEvidenceBundle | null,
  key: 'wifi' | 'bluetooth',
) => bundle?.end?.[key] || bundle?.start?.[key] || null;

export const summarizeRadioEndpoint = (entry: RadioEndpointEvidence | null) => {
  if (!entry) {
    return 'Not captured';
  }

  if (entry.captureMode === 'nearby_ble_scan' && entry.deviceCount != null) {
    if (entry.deviceCount > 0) {
      const audioCount = entry.devices.filter((d) => d.inferredType && AUDIO_ACCESSORY_TYPES.has(d.inferredType)).length;
      const namedCount = entry.devices.filter((d) => d.displayName).length;
      const base = `${entry.deviceCount} BLE device${entry.deviceCount === 1 ? '' : 's'}`;
      if (audioCount > 0) {
        return `${base} • ${audioCount} audio`;
      }
      if (namedCount > 0) {
        return `${base} • ${namedCount} named`;
      }
      return base;
    }

    if (entry.status === 'captured') {
      return 'No BLE devices discovered';
    }
  }

  if (entry.captureMode === 'nearby_wifi_scan' && entry.networks != null) {
    const count = entry.networks.length;
    if (count > 0) {
      const strongest = entry.networks[0].rssi;
      const suffix = entry.ssid ? ` • connected: ${entry.ssid}` : '';
      return `${count} AP${count === 1 ? '' : 's'} visible • ${strongest} dBm${suffix}`;
    }
    return entry.ssid ? `No nearby APs • connected: ${entry.ssid}` : 'No nearby APs found';
  }

  if (entry.status === 'captured' && entry.ssid) {
    const parts = [
      entry.frequency ? `${entry.frequency} MHz` : null,
      entry.strength != null ? `${entry.strength} dBm` : null,
    ].filter(Boolean).join(' • ');
    return parts ? `${entry.ssid} • ${parts}` : entry.ssid;
  }

  if (entry.status === 'captured') {
    return 'Connected (SSID unavailable)';
  }

  if (entry.status === 'not_connected') {
    if (entry.observedTransportType === 'cellular') return 'Cellular only • no WiFi';
    return 'Not on WiFi during capture';
  }

  if (entry.status === 'unavailable') {
    if (entry.captureMode === 'current_network_context_only') {
      return entry.platform === 'ios' ? 'No network • iOS nearby scan unavailable' : 'No network during capture';
    }
    return 'Signal collection unavailable';
  }

  return entry.note;
};

// ─── Device Context Evidence ───────────────────────────────────────────────

export type CellularContext = {
  carrier: string | null;
  generation: string | null;
  isConnected: boolean | null;
};

export type DeviceContextEvidence = {
  capturedAt: string;
  compassHeading: number | null;
  compassAccuracy: number | null;
  cellular: CellularContext;
  deviceName: string | null;
  osName: string;
  osVersion: string;
  timezone: string;
  locale: string;
};

export const collectDeviceContext = async (): Promise<DeviceContextEvidence> => {
  const capturedAt = new Date().toISOString();

  // Compass heading — requires location permission (granted before this is called).
  let compassHeading: number | null = null;
  let compassAccuracy: number | null = null;
  try {
    const heading = await Location.getHeadingAsync();
    // trueHeading is -1 when unavailable (no GPS fix or restricted).
    const raw = heading.trueHeading >= 0 ? heading.trueHeading : heading.magHeading >= 0 ? heading.magHeading : -1;
    if (raw >= 0) {
      compassHeading = raw;
      compassAccuracy = heading.accuracy;
    }
  } catch {
    // Magnetometer unavailable on this device or build.
  }

  // Cellular context from NetInfo — carrier and generation only available when
  // the active transport is cellular.
  const netInfo = await NetInfo.fetch();
  const cellDetails = netInfo.type === 'cellular'
    ? (netInfo.details as { carrier?: string | null; cellularGeneration?: string | null } | null)
    : null;

  const cellular: CellularContext = {
    carrier: cellDetails?.carrier ?? null,
    generation: cellDetails?.cellularGeneration ?? null,
    isConnected: pickBoolean(netInfo.isConnected),
  };

  const constants = Constants as unknown as { deviceName?: string | null };

  return {
    capturedAt,
    compassHeading,
    compassAccuracy,
    cellular,
    deviceName: typeof constants.deviceName === 'string' ? constants.deviceName : null,
    osName: Platform.OS,
    osVersion: String(Platform.Version || 'unknown'),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
  };
};

export const serializeDeviceContext = (ctx: DeviceContextEvidence | null): string => {
  if (!ctx) return '';
  return JSON.stringify(ctx);
};

export const parseDeviceContext = (value: unknown): DeviceContextEvidence | null => {
  if (!value) return null;
  if (Array.isArray(value)) return parseDeviceContext(value[0]);
  if (typeof value === 'object') return value as DeviceContextEvidence;
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value) as DeviceContextEvidence;
  } catch {
    return null;
  }
};
