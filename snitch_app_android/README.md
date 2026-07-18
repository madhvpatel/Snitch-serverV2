# Snitch Android (snitch_app_android)

Android-focused copy of `SnitchV1/frontend` (copied 2026-07-13; `ios/` and
`node_modules` excluded — run `npm install`, and `npx expo prebuild -p android`
regenerates native projects if needed). This app carries the capture-vision
deltas; SnitchV1 remains the untouched baseline.

What's different from SnitchV1:

- **Venue-based capture protocols** — `src/services/captureProtocols.ts` maps
  each declared event type (café, DJ night, hotel, wedding, society event,
  gym/retail, private home, other) to an archetype recipe: coaching lines, one
  optional identity ask (bill/UPI QR, event poster, ticket), stealth posture,
  venue-binding mode. Rendered as the protocol card in the review flow's
  context step; travels as `capture_protocol` + `evidence_grade` on the
  submission (stored, never signed).
- **Wi-Fi constellation capture** — nearby-AP scan keeps up to 30 APs, requests
  `NEARBY_WIFI_DEVICES` on Android 13+ (manifest + runtime), and the server now
  flattens the constellation into relational `wifi_observations` rows.
- **BLE vicinity capture** — nearby BLE scan keeps up to 20 devices; the server
  persists them as `bluetooth_observations` rows with an `is_audio_accessory`
  flag (Fast Pair speakers/soundbars corroborate playback hardware).

Server counterpart: `server/migrations/004_radio_observations_and_capture_protocol.sql`
must be applied before a `SNITCH_STORE_DRIVER=pg` server boots with this schema.

---

This app supports two different local launch modes. They are not interchangeable.

## 1. Expo Go preview

Use this when you want to sanity-check the main mobile flows quickly.

```bash
cd /Users/madhavpatel/Snitch_1/SnitchV1/frontend
EXPO_PUBLIC_BACKEND_URL=https://YOUR-BACKEND-URL npm run start:go
```

Important:

- this opens the project in `Expo Go`
- use the QR code from that command, not from a `--dev-client` session
- BLE scanning is not available in Expo Go
- SSID/BSSID collection is limited in Expo Go

## 2. Native development build

Use this when you need the native-only evidence features.

Install the app on the device:

```bash
cd /Users/madhavpatel/Snitch_1/SnitchV1/frontend
npx expo run:ios --device
```

Then start Metro for the dev build:

```bash
cd /Users/madhavpatel/Snitch_1/SnitchV1/frontend
EXPO_PUBLIC_BACKEND_URL=https://YOUR-BACKEND-URL npm run start:dev-client
```

Important:

- open the installed `frontend` app on the device, not Expo Go
- use this mode for BLE scanning and the native radio-evidence path

## Backend

Run the root backend separately:

```bash
cd /Users/madhavpatel/Snitch_1/server
npm start
```

## Why the "Could not connect to server" error happens

In practice, this usually means the wrong client was used for the current Metro session:

- `npm run start:dev-client` paired with `Expo Go`
- or `npm run start:go` paired with the installed native dev build

Use matching pairs:

- `start:go` <-> `Expo Go`
- `start:dev-client` <-> installed native dev app
