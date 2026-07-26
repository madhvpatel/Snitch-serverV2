// Pipeline context leaf — assessment context + heuristics + venue resolution
// (Phase G split from pipeline/index.js). Self-contained leaf: imports lower
// tiers only, NEVER a sibling (evidence.js) — that would cycle. The
// orchestrator (pipeline/index.js) imports FROM here.

import fetch from 'node-fetch';

import {
    toOperationalSourceLabel,
    sourceClassSupportsVenuePlayback,
    isNonMusicSourceClass,
} from '../sourceAnalysis.js';
import { scoreBssidVenueMatch, scoreVenueCueMatch } from '../venueFingerprints.js';
import {
    config,
} from '../config.js';
import {
    haversineDistanceMeters,
    analyzeGpsTrack,
    averageFiniteNumbers,
    scoreZeroToOne,
    buildLocationDelta,
} from '../lib/geo.js';
import {
    PROVIDER_KEYS,
    getVenueProviderLabel,
} from '../lib/venueProviders.js';
import {
    sanitizeApplicationAssessment,
} from '../services/aiAssessments.js';

const findFoursquareNearbyVenues = async ({ ll, hacc, altitude }) => {
    if (!config.foursquare_key) {
        const error = new Error('Foursquare is not configured on the server');
        error.status = 503;
        throw error;
    }

    console.log('Foursquare proxy request for:', ll, 'Accuracy:', hacc);

    let url = `https://places-api.foursquare.com/places/search?ll=${ll}&limit=15&radius=1000&sort=DISTANCE&categories=13000,10000,16000,19000&open_now=true`;
    if (hacc) url += `&hacc=${hacc}`;
    if (altitude) url += `&altitude=${altitude}`;

    const response = await fetch(url, {
        headers: {
            Authorization: `Bearer ${config.foursquare_key}`,
            Accept: 'application/json',
            'X-Places-Api-Version': '2025-06-17'
        }
    });

    if (response.status === 429) {
        const error = new Error('Foursquare credits exceeded');
        error.status = 429;
        throw error;
    }

    if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        const error = new Error(payload.message || 'Foursquare API failed');
        error.status = response.status;
        throw error;
    }

    const data = await response.json();
    return (data.results || []).map((fsq) => ({
        provider: PROVIDER_KEYS.foursquare,
        provider_label: getVenueProviderLabel(PROVIDER_KEYS.foursquare),
        place_provider_id: fsq.fsq_place_id || fsq.id || null,
        name: fsq.name,
        address: fsq.location?.formatted_address || 'Nearby',
        city: fsq.location?.locality || fsq.location?.region || null,
        latitude: fsq.geocodes?.main?.latitude ?? null,
        longitude: fsq.geocodes?.main?.longitude ?? null,
        distance: fsq.distance,
        categories: (fsq.categories || []).map((entry) => entry.name)
    }));
};

const findGoogleNearbyVenues = async ({ ll, hacc }) => {
    if (!config.google_places_key) {
        const error = new Error('Google Maps is not configured on the server');
        error.status = 503;
        throw error;
    }

    const [latRaw, lonRaw] = String(ll).split(',');
    const lat = Number(latRaw);
    const lon = Number(lonRaw);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        const error = new Error('Latitude and longitude are required (ll=lat,lon)');
        error.status = 400;
        throw error;
    }

    const radius = Math.min(Math.max(Number(hacc || 120), 60), 1200);
    const response = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': config.google_places_key,
            'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.primaryTypeDisplayName,places.types,places.addressComponents'
        },
        body: JSON.stringify({
            maxResultCount: 20,
            includedTypes: ['restaurant', 'bar', 'night_club', 'cafe', 'hotel', 'shopping_mall'],
            rankPreference: 'DISTANCE',
            locationRestriction: {
                circle: {
                    center: {
                        latitude: lat,
                        longitude: lon
                    },
                    radius
                }
            }
        })
    });

    if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        const error = new Error(payload.error?.message || payload.message || 'Google Places API failed');
        error.status = response.status;
        throw error;
    }

    const data = await response.json();
    return (data.places || []).map((place) => {
        const cityComponent = place.addressComponents?.find((component) => component.types?.includes('locality'));
        const target = {
            lat: place.location?.latitude ?? null,
            lon: place.location?.longitude ?? null,
        };

        return {
            provider: PROVIDER_KEYS.googleMaps,
            provider_label: getVenueProviderLabel(PROVIDER_KEYS.googleMaps),
            place_provider_id: place.id || null,
            name: place.displayName?.text || 'Nearby venue',
            address: place.formattedAddress || 'Nearby',
            city: cityComponent?.longText || null,
            latitude: place.location?.latitude ?? null,
            longitude: place.location?.longitude ?? null,
            distance: haversineDistanceMeters({ lat, lon }, target),
            categories: [
                place.primaryTypeDisplayName?.text,
                ...(place.types || [])
            ].filter(Boolean).slice(0, 4)
        };
    });
};

const buildApplicationAssessmentContext = ({
    data,
    report,
    submission,
    venue,
    merchant,
    caseRecord,
    contributor,
    sourceAnalysis,
    visualAnalysis,
    forensicSummary,
    radioEvidence,
}) => {
    const start = submission?.geolocationStart || null;
    const end = submission?.geolocationEnd || null;
    const locationDelta = buildLocationDelta({ submission, venue });
    const averageAccuracyMeters = locationDelta.averageAccuracyMeters;
    const geoDistanceMeters = locationDelta.minVenueDistanceMeters;
    const geoBucket = locationDelta.geoBucket;
    const selectedVenueName = submission?.selectedVenue?.name || null;
    const matchedVenueName = venue?.name || submission?.matchedVenue || null;
    const selectedMatchedAligned = locationDelta.selectedMatchedAligned;
    const gpsTrackAnalysis = submission?.gpsTrackAnalysis || analyzeGpsTrack(submission?.gpsTrack) || null;
    const wifiEvidence = getLatestRadioEntry(radioEvidence, 'wifi');
    const bluetoothEvidence = getLatestRadioEntry(radioEvidence, 'bluetooth');
    const narrativeText = [
        forensicSummary,
        visualAnalysis?.summary,
        ...(visualAnalysis?.visibleEquipment || []),
        ...(visualAnalysis?.venueIdentitySignals || []),
        ...(visualAnalysis?.obstructionFlags || []),
        ...(visualAnalysis?.frameObservations || []).map((entry) => entry.observation),
    ].filter(Boolean).join(' ');
    const venueCueCount = (visualAnalysis?.visibleEquipment || []).length + (visualAnalysis?.venueIdentitySignals || []).length;
    const installHistory = buildInstallHistorySignals({ data, submission, currentReport: report });

    return {
        capture: {
            durationSeconds: Number(submission?.durationSeconds || 0),
            averageAccuracyMeters,
            geoDistanceMeters,
            geoBucket,
            start,
            end,
            deviceTrustBand: report?.deviceTrustBand || null,
            gpsTrack: gpsTrackAnalysis ? {
                pointCount: gpsTrackAnalysis.pointCount,
                totalPathMeters: gpsTrackAnalysis.totalPathMeters,
                maxDeviationMeters: gpsTrackAnalysis.maxDeviationMeters,
                velocityCategory: gpsTrackAnalysis.velocityCategory,
                isStationary: gpsTrackAnalysis.isStationary,
            } : null,
        },
        locationDelta,
        venue: {
            selectedVenueName,
            matchedVenueName,
            selectedMatchedAligned,
            matchedVenueAddress: venue?.address || submission?.selectedVenue?.address || null,
            city: venue?.city || submission?.selectedVenue?.city || null,
            placeProviderId: venue?.placeProviderId || submission?.selectedVenue?.placeProviderId || null,
        },
        merchant: {
            venueType: merchant?.venueType || null,
            outletCount: merchant?.outletCount || null,
            gstinPresent: Boolean(merchant?.gstin),
        },
        caseContext: {
            estimatedRecoverableValueInr: Number(report?.estimatedRecoverableValueInr || caseRecord?.estimatedRecoverableValueInr || 0),
            licenseStatus: report?.licenseAssessment?.status || caseRecord?.licenseStatus || 'unknown',
            planningBand: caseRecord?.planningBand || null,
        },
        audio: {
            matchedTrackConfidence: Number(report?.matchedTrackConfidence || 0),
            forensicSummary: forensicSummary || '',
            sourceClass: sourceAnalysis?.sourceClass || 'inconclusive',
            sourceConfidence: Number(sourceAnalysis?.confidence || 0),
            nearFieldBloomSuspicion: Number(sourceAnalysis?.signals?.nearFieldBloomSuspicion || 0),
        },
        visual: {
            playbackContext: visualAnalysis?.playbackContext || 'inconclusive',
            confidence: Number(visualAnalysis?.confidence || 0),
            visibleEquipment: visualAnalysis?.visibleEquipment || [],
            venueIdentitySignals: visualAnalysis?.venueIdentitySignals || [],
            obstructionFlags: visualAnalysis?.obstructionFlags || [],
            summary: visualAnalysis?.summary || '',
            frameObservations: visualAnalysis?.frameObservations || [],
            venueCueCount,
            narrativeText,
        },
        radio: {
            wifi: {
                connected: wifiEvidence?.isConnected === true || wifiEvidence?.status === 'connected',
                status: wifiEvidence?.status || null,
                transport: wifiEvidence?.transport || null,
                ssid: wifiEvidence?.ssid || null,
                bssid: wifiEvidence?.bssid || null,
                summary: summarizeRadioEntry(wifiEvidence),
                ssidPresent: Boolean(wifiEvidence?.ssid),
                bssidPresent: Boolean(wifiEvidence?.bssid),
            },
            bluetooth: {
                status: bluetoothEvidence?.status || null,
                deviceCount: Number(bluetoothEvidence?.deviceCount || 0),
                audioAccessoryCount: (bluetoothEvidence?.devices || [])
                    .filter((device) => device?.inferredType && BLUETOOTH_AUDIO_ACCESSORY_TYPES.has(device.inferredType))
                    .length,
                knownBrands: Array.from(new Set(
                    (bluetoothEvidence?.devices || [])
                        .map((device) => device?.manufacturerName)
                        .filter(Boolean),
                )),
            },
            limitations: radioEvidence?.limitations || [],
        },
        contributor: contributor ? {
            trustTier: contributor.trustTier || null,
            status: contributor.status || null,
        } : null,
        installHistory,
    };
};

const buildFallbackApplicationAssessment = (context) => {
    const text = context.visual.narrativeText || '';
    const selectedMatchedAligned = Boolean(context.venue.selectedMatchedAligned);
    const sourceClass = context.audio.sourceClass;
    // The structured classifier is authoritative for what kind of playback (if
    // any) is present. A small venue speaker is a venue source, not a personal
    // device; no-music/speech/TV classes mean there is no enforceable venue
    // playback regardless of what the narrative text says.
    const sourceVenuePlayback = sourceClassSupportsVenuePlayback(sourceClass);
    const sourceNonMusic = isNonMusicSourceClass(sourceClass);
    const sourcePersonal = ['likely_personal_device', 'personal_device'].includes(sourceClass);
    const sourcePa = sourceVenuePlayback;
    const nearField = context.audio.nearFieldBloomSuspicion >= 1;
    const crowdCue = includesAnyPattern(text, crowdPatterns);
    const publicVenueCue = includesAnyPattern(text, publicVenuePatterns);
    const directFeedCue = hasDirectFeedReplayCue(text);
    const venueNameTokens = [
        context.venue.selectedVenueName,
        context.venue.matchedVenueName,
    ]
        .flatMap((name) => cleanString(name).split(/[^a-z0-9]+/i))
        .filter((token) => token.length >= 4);
    const radioText = cleanString([
        context.radio.wifi.ssid,
        context.radio.wifi.bssid,
        context.radio.wifi.summary,
    ].filter(Boolean).join(' '));
    const radioVenueCue = Boolean(
        context.radio.wifi.connected
        && radioText
        && venueNameTokens.some((token) => radioText.includes(token))
    );
    const strongVenueContext = selectedMatchedAligned
        && context.capture.geoBucket === 'inside'
        && (crowdCue || publicVenueCue || radioVenueCue || context.visual.venueCueCount >= 3);
    const homeCue = includesAnyPattern(text, privateHomePatterns) && !strongVenueContext;
    const screenCue = sourceClass === 'tv_screen' || directFeedCue || (includesAnyPattern(text, screenReplayPatterns) && !strongVenueContext);
    const vehicleCue = includesAnyPattern(text, vehiclePatterns);
    const hotelCue = includesAnyPattern(text, hotelRoomPatterns)
        || (cleanString(context.merchant.venueType).includes('hotel') && homeCue);
    const outdoorCue = includesAnyPattern(text, outdoorPerimeterPatterns);
    const propertyAmbiguityCue = includesAnyPattern(text, propertyAmbiguityPatterns)
        || cleanString(context.merchant.venueType).includes('banquet')
        || cleanString(context.merchant.venueType).includes('hotel');
    const gpsTrack = context.capture.gpsTrack || null;
    const trackConfirmedStationary = gpsTrack?.isStationary === true;
    const trackConfirmedVehicle = gpsTrack?.velocityCategory === 'vehicle';
    const trackHasData = gpsTrack?.pointCount >= 3;
    const largeCaptureMovement = trackHasData
        ? (gpsTrack.totalPathMeters >= 80 || gpsTrack.maxDeviationMeters >= 60)
        : Number(context.locationDelta.capturePathDeltaMeters || 0) >= 80;
    const anchorMismatch = Number(context.locationDelta.venueAnchorDeltaMeters || 0) >= 120;
    const obstructionPenalty = Math.min(0.3, (context.visual.obstructionFlags.length || 0) * 0.08);
    const venueCueSupport = Math.min(0.28, context.visual.venueCueCount * 0.08);
    const venueContextMitigation = strongVenueContext ? 0.26 : 0;
    const radioVenueMitigation = radioVenueCue ? 0.08 : 0;
    const installedPlaybackMitigation = strongVenueContext && sourcePa && !nearField ? 0.12 : 0;

    let attributionConfidence = 0.16;
    if (context.capture.geoBucket === 'inside') {
        attributionConfidence += 0.34;
    } else if (context.capture.geoBucket === 'perimeter') {
        attributionConfidence += 0.16;
    }
    if (selectedMatchedAligned) {
        attributionConfidence += 0.12;
    }
    attributionConfidence += venueCueSupport;
    if (crowdCue) {
        attributionConfidence += 0.08;
    }
    if (context.radio.wifi.connected && (context.radio.wifi.ssidPresent || context.radio.wifi.bssidPresent)) {
        attributionConfidence += radioVenueCue ? 0.1 : 0.05;
    }
    if (sourcePa && !nearField) {
        attributionConfidence += 0.08;
    }
    if (strongVenueContext) {
        attributionConfidence += 0.08;
    }
    // GPS track bonus: a confirmed-stationary track is strong venue-dwell evidence.
    if (trackConfirmedStationary && trackHasData) {
        attributionConfidence += 0.10;
    }
    if (context.capture.geoBucket === 'outside') {
        attributionConfidence -= 0.16;
    }
    if (sourcePersonal) {
        attributionConfidence -= 0.12;
    }
    if (sourceNonMusic) {
        attributionConfidence -= 0.2;
    }
    if (screenCue || homeCue || vehicleCue || trackConfirmedVehicle) {
        attributionConfidence -= 0.18;
    }
    if (context.locationDelta.withinAccuracyEnvelope === false) {
        attributionConfidence -= 0.1;
    }
    if (anchorMismatch) {
        attributionConfidence -= 0.08;
    }
    attributionConfidence -= obstructionPenalty;
    attributionConfidence = scoreZeroToOne(attributionConfidence, 0.15);

    const venueAttributionRisk = scoreZeroToOne(
        (1 - attributionConfidence)
        + (context.capture.geoBucket === 'outside' ? 0.12 : 0)
        + (context.locationDelta.withinAccuracyEnvelope === false ? 0.08 : 0)
        + (!selectedMatchedAligned && context.venue.selectedVenueName && context.venue.matchedVenueName ? 0.08 : 0),
        0.5
    );
    const privateSpaceRisk = scoreZeroToOne(
        (homeCue ? 0.42 : 0)
        + (hotelCue ? 0.38 : 0)
        + ((vehicleCue || largeCaptureMovement) ? 0.3 : 0)
        + (screenCue ? 0.18 : 0)
        + (sourcePersonal ? 0.18 : 0)
        + (nearField ? 0.15 : 0)
        + (!crowdCue && context.visual.venueCueCount === 0 ? 0.1 : 0)
        - venueContextMitigation
        - radioVenueMitigation
        - installedPlaybackMitigation,
        0.3
    );
    const replayRisk = scoreZeroToOne(
        (screenCue ? 0.48 : 0)
        + (directFeedCue ? 0.24 : 0)
        + (sourcePersonal ? 0.16 : 0)
        + (nearField ? 0.12 : 0)
        + (context.visual.venueCueCount === 0 ? 0.08 : 0)
        + (!crowdCue ? 0.06 : 0)
        - venueContextMitigation
        - radioVenueMitigation
        - installedPlaybackMitigation,
        0.25
    );
    const outletAmbiguityRisk = scoreZeroToOne(
        (propertyAmbiguityCue ? 0.32 : 0)
        + (anchorMismatch ? 0.22 : 0)
        + (!selectedMatchedAligned && context.venue.selectedVenueName && context.venue.matchedVenueName ? 0.22 : 0)
        + (context.visual.venueCueCount === 0 ? 0.08 : 0)
        + (context.capture.geoBucket === 'inside' ? 0.04 : 0),
        0.24
    );
    const farmingRisk = scoreZeroToOne(
        (context.installHistory.recentReportCount30d >= 4 ? 0.22 : 0)
        + (context.installHistory.weakReportCount30d >= 3 ? 0.34 : 0)
        + (context.installHistory.distinctVenueCount30d >= 3 ? 0.22 : 0)
        + (context.capture.deviceTrustBand === 'low' ? 0.14 : 0),
        0.18
    );

    let locationContext = 'inconclusive';
    if (screenCue && replayRisk >= 0.6) {
        locationContext = 'screen_replay';
    } else if ((vehicleCue || largeCaptureMovement) && privateSpaceRisk >= 0.5) {
        locationContext = 'vehicle';
    } else if (hotelCue && privateSpaceRisk >= 0.52) {
        locationContext = 'private_hotel_room';
    } else if (homeCue && privateSpaceRisk >= 0.52) {
        locationContext = 'private_home';
    } else if (outletAmbiguityRisk >= 0.58 && context.capture.geoBucket !== 'outside') {
        locationContext = 'outlet_ambiguity';
    } else if (context.capture.geoBucket === 'inside' && attributionConfidence >= 0.6) {
        locationContext = 'inside_venue';
    } else if (context.capture.geoBucket === 'perimeter' && attributionConfidence >= 0.42) {
        locationContext = 'venue_perimeter';
    } else if (context.capture.geoBucket === 'outside' && (crowdCue || outdoorCue)) {
        locationContext = 'adjacent_bleed';
    }

    const sceneDominantRisk = Math.max(
        venueAttributionRisk,
        privateSpaceRisk,
        replayRisk,
        outletAmbiguityRisk
    );
    const dominantRisk = Math.max(
        sceneDominantRisk,
        farmingRisk
    );
    const attackReadiness = scoreZeroToOne(
        (attributionConfidence * 0.68)
        + (sourcePa ? 0.1 : 0)
        + (crowdCue ? 0.08 : 0)
        + (context.visual.venueCueCount >= 2 ? 0.08 : 0)
        - (dominantRisk * 0.55),
        0.25
    );
    const confidence = scoreZeroToOne(
        0.32
        + Math.min(0.26, context.visual.venueCueCount * 0.06)
        + (context.capture.geoBucket !== 'unknown' ? 0.12 : 0)
        + ((screenCue || homeCue || vehicleCue || crowdCue) ? 0.12 : 0)
        - obstructionPenalty,
        0.3
    );

    let recommendedDisposition = 'manual_review';
    if (locationContext === 'inside_venue' && attackReadiness >= 0.7 && sceneDominantRisk < 0.4 && farmingRisk < 0.4) {
        recommendedDisposition = 'attack_now';
    } else if (
        ['inside_venue', 'venue_perimeter', 'adjacent_bleed', 'outlet_ambiguity'].includes(locationContext)
        && sceneDominantRisk < 0.58
        && farmingRisk >= 0.78
    ) {
        recommendedDisposition = 'manual_review';
    } else if (
        ['inside_venue', 'venue_perimeter', 'adjacent_bleed', 'outlet_ambiguity'].includes(locationContext)
        && attackReadiness >= 0.42
        && sceneDominantRisk < 0.72
        && farmingRisk < 0.72
    ) {
        recommendedDisposition = 'build_corroboration';
    } else if (
        ['private_home', 'private_hotel_room', 'screen_replay'].includes(locationContext)
        || sceneDominantRisk >= 0.78
    ) {
        recommendedDisposition = 'do_not_pursue';
    }

    const reasons = [];
    const evidenceGaps = [];
    const edgeCaseTags = [];

    if (context.locationDelta.matchedVenueDistanceStartMeters != null || context.locationDelta.matchedVenueDistanceEndMeters != null) {
        reasons.push(`Matched venue delta: start ${context.locationDelta.matchedVenueDistanceStartMeters != null ? `${Math.round(context.locationDelta.matchedVenueDistanceStartMeters)} m` : 'n/a'} / end ${context.locationDelta.matchedVenueDistanceEndMeters != null ? `${Math.round(context.locationDelta.matchedVenueDistanceEndMeters)} m` : 'n/a'}.`);
    } else if (context.locationDelta.selectedVenueDistanceStartMeters != null || context.locationDelta.selectedVenueDistanceEndMeters != null) {
        reasons.push(`Selected venue delta: start ${context.locationDelta.selectedVenueDistanceStartMeters != null ? `${Math.round(context.locationDelta.selectedVenueDistanceStartMeters)} m` : 'n/a'} / end ${context.locationDelta.selectedVenueDistanceEndMeters != null ? `${Math.round(context.locationDelta.selectedVenueDistanceEndMeters)} m` : 'n/a'}.`);
    } else if (context.capture.geoDistanceMeters != null) {
        reasons.push(`Capture point sits ${Math.round(context.capture.geoDistanceMeters)} m from the primary venue anchor.`);
    } else {
        evidenceGaps.push('Reliable venue-distance measurement is unavailable.');
    }
    if (context.venue.selectedVenueName && context.locationDelta.selectedVenueDistanceStartMeters == null && context.locationDelta.selectedVenueDistanceEndMeters == null) {
        evidenceGaps.push('Selected venue coordinates are missing, so chosen-venue delta could not be measured.');
    }
    if (context.venue.matchedVenueName && context.locationDelta.matchedVenueDistanceStartMeters == null && context.locationDelta.matchedVenueDistanceEndMeters == null) {
        evidenceGaps.push('Matched venue coordinates are missing, so matched-venue delta could not be measured.');
    }
    if (context.locationDelta.capturePathDeltaMeters != null) {
        reasons.push(`Capture path moved ${Math.round(context.locationDelta.capturePathDeltaMeters)} m between start and end.`);
    }
    if (context.locationDelta.venueAnchorDeltaMeters != null) {
        reasons.push(`Selected vs matched venue anchors are ${Math.round(context.locationDelta.venueAnchorDeltaMeters)} m apart.`);
    }
    if (context.locationDelta.withinAccuracyEnvelope === false) {
        evidenceGaps.push('Capture sits outside the current GPS accuracy envelope for the primary venue anchor.');
    }
    if (selectedMatchedAligned) {
        reasons.push('Selected venue and matched venue names align.');
    } else if (context.venue.selectedVenueName && context.venue.matchedVenueName) {
        reasons.push('Selected venue and matched venue names do not align cleanly.');
        edgeCaseTags.push('chain_outlet_mismatch');
    }
    if (crowdCue) {
        reasons.push('Narrative cues suggest crowd or public-space ambience.');
    } else {
        evidenceGaps.push('Crowd or public-performance ambience is weak.');
    }
    if (context.visual.venueCueCount) {
        reasons.push(`Visual layer surfaced ${context.visual.venueCueCount} venue/equipment cue(s).`);
    } else {
        evidenceGaps.push('Visual venue identity cues are missing.');
    }
    if (context.radio.wifi.connected) {
        reasons.push('Device was connected to Wi-Fi during capture, but that remains corroborating only.');
        edgeCaseTags.push('radio_overclaim_risk');
    }
    if (radioVenueCue) {
        reasons.push('Connected Wi-Fi context includes venue-name cues.');
    }
    if (sourcePersonal || nearField) {
        reasons.push('Audio source signals lean toward near-field or personal-device playback.');
    }
    if (sourceNonMusic) {
        reasons.push(`Source classifier reports no enforceable venue music playback (${toOperationalSourceLabel(sourceClass)}).`);
        evidenceGaps.push('No venue music playback was detected in the capture audio.');
    }
    if (screenCue) {
        edgeCaseTags.push('screen_replay');
        if (directFeedCue || /\blivestream\b|\breel\b|\binstagram\b/i.test(text)) {
            edgeCaseTags.push('livestream_replay');
        }
    }
    if (directFeedCue) {
        reasons.push('Forensic audio narrative suggests direct feed or digital overlay risk.');
        evidenceGaps.push('Confirm the audio is ambient room capture rather than injected or overlaid media.');
    }
    if (homeCue) {
        edgeCaseTags.push('home_recording');
    }
    if (hotelCue) {
        edgeCaseTags.push('private_room');
    }
    if (vehicleCue || largeCaptureMovement || trackConfirmedVehicle) {
        edgeCaseTags.push('vehicle_capture');
    }
    if (trackConfirmedVehicle) {
        reasons.push('GPS track velocity pattern is consistent with vehicle movement during capture.');
    }
    if (trackConfirmedStationary && trackHasData) {
        reasons.push(`GPS track (${gpsTrack.pointCount} pts, path ${Math.round(gpsTrack.totalPathMeters)} m) confirms device was stationary throughout capture.`);
    } else if (trackHasData && largeCaptureMovement) {
        reasons.push(`GPS track shows significant movement: path ${Math.round(gpsTrack.totalPathMeters)} m, max deviation ${Math.round(gpsTrack.maxDeviationMeters)} m.`);
    }
    if (context.capture.geoBucket === 'perimeter') {
        edgeCaseTags.push('venue_perimeter');
    }
    if (context.capture.geoBucket === 'outside' && (crowdCue || outdoorCue)) {
        edgeCaseTags.push('adjacent_bleed');
    }
    if (outletAmbiguityRisk >= 0.55) {
        edgeCaseTags.push(propertyAmbiguityCue ? 'property_ambiguity' : 'wrong_unit');
    }
    if (farmingRisk >= 0.5) {
        edgeCaseTags.push('farming_risk');
        if (
            ['inside_venue', 'venue_perimeter', 'adjacent_bleed', 'outlet_ambiguity'].includes(locationContext)
            && sceneDominantRisk < 0.58
        ) {
            reasons.push('Install-level abuse/farming risk is elevated, but scene-level signals still support a venue capture.');
            evidenceGaps.push('Escalate to analyst or abuse review before acting on this packet.');
        }
    }
    if (context.caseContext.estimatedRecoverableValueInr >= 75000 && dominantRisk >= 0.5) {
        edgeCaseTags.push('high_value_low_clarity');
    }
    if (context.capture.averageAccuracyMeters != null && context.capture.averageAccuracyMeters > 50) {
        edgeCaseTags.push('gps_ambiguity');
        evidenceGaps.push(`GPS accuracy is coarse at roughly ${Math.round(context.capture.averageAccuracyMeters)} m.`);
    }

    return sanitizeApplicationAssessment({
        locationContext,
        confidence,
        venueAttributionRisk,
        privateSpaceRisk,
        replayRisk,
        outletAmbiguityRisk,
        farmingRisk,
        attackReadiness,
        recommendedDisposition,
        reasons,
        evidenceGaps,
        edgeCaseTags,
        modelVersion: 'application-v1-fallback',
    }, context, 'application-v1-fallback');
};

// Assemble the structured, media-free context the brief reasons over. Keys are
// stable and human-meaningful so the model's citations are auditable.
// recommendedDisposition is deliberately EXCLUDED so the brief can't echo a
// disposition back as if it were its own.
const buildReviewBriefContext = ({
    song, declared, sourceAnalysis, visualAnalysis, signageOcr,
    venueResolutionReview, reconciliation, selectedVenue, unresolvedFields,
}) => ({
    declared_context: declared || null,
    song_match: song ? {
        title: song.title || null,
        artist: song.artist || null,
        label: song.label || null,
        confidence: Number(song.matchScore ?? 0),
    } : null,
    source_analysis: sourceAnalysis ? {
        sourceClass: sourceAnalysis.sourceClass,
        operationalLabel: sourceAnalysis.operationalLabel,
        supportsVenuePlayback: sourceAnalysis.supportsVenuePlayback,
        confidence: sourceAnalysis.confidence,
    } : null,
    visual_playback: visualAnalysis ? {
        playbackContext: visualAnalysis.playbackContext,
        confidence: visualAnalysis.confidence,
        visibleEquipment: visualAnalysis.visibleEquipment || [],
    } : null,
    signage_ocr: signageOcr ? { detectedSignageText: signageOcr.detectedSignageText || '' } : null,
    venue_resolution: venueResolutionReview ? {
        recommendation: venueResolutionReview.recommendation,
        agreement: venueResolutionReview.agreement,
        signalsAvailable: venueResolutionReview.signalsAvailable,
    } : null,
    // The actual venue delta — both names + reason — so the model can name the
    // disagreement instead of only seeing the abstract "disagrees_with_user".
    // Null unless the engine flagged a selected-vs-identified discrepancy.
    venue_discrepancy: venueResolutionReview?.discrepancy?.flagged ? {
        userSelectedVenue: venueResolutionReview.discrepancy.userSelectedVenue
            || venueResolutionReview.userSelectedVenue || null,
        systemRecommendedVenue: venueResolutionReview.discrepancy.systemRecommendedVenue
            || venueResolutionReview.systemRecommendedVenue || null,
        severity: venueResolutionReview.discrepancy.severity || null,
        note: venueResolutionReview.discrepancy.note || null,
    } : null,
    declared_venue: selectedVenue?.name || null,
    context_reconciliation: reconciliation ? {
        spaceClass: reconciliation.spaceClass,
        agreement: reconciliation.agreement,
        mismatchFlags: reconciliation.mismatchFlags || [],
    } : null,
    unresolved_fields: unresolvedFields || [],
});

// Live v2 equivalent of buildVenueResolutionReview: instead of reading a
// pre-computed nearbyVenueCandidates list off an imported case, it takes a
// freshly fetched nearby-venues list (same provider call the picker uses) and
// the submission's own GPS/radio evidence. Adds adjacent-venue-ambiguity
// detection (is there another venue within the GPS accuracy envelope of the
// selected one?) on top of the shared Wi-Fi/visual/BSSID scoring. POLICY:
// recommend only — never writes back to submission.selected_venue_context or
// report.venue_id/place_provider_id.
const buildVenueResolutionReviewV2 = ({
    submission,
    venue,
    nearbyCandidates = [],
    visualSignageText = '',
    fingerprintRegistry = [],
}) => {
    const selectedName = venue?.name || submission?.selected_venue_context?.name || '';
    const selectedPlaceProviderId = venue?.placeProviderId
        || submission?.selected_venue_context?.place_provider_id
        || null;

    // v2 geo points are stored as {lat, lng} (see geoPoint() at submission
    // ingest), while toLatLonPoint/haversineDistanceMeters expect {lat, lon} —
    // normalize here rather than touching the shared legacy helper.
    const toCapturePoint = (point) => {
        const lat = Number(point?.lat);
        const lon = Number(point?.lng ?? point?.lon ?? point?.longitude);
        return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
    };
    const capturePoint = toCapturePoint(submission?.geolocation_start)
        || toCapturePoint(submission?.geolocation_end);
    const accuracyMeters = averageFiniteNumbers([
        submission?.geolocation_start_raw?.accuracy,
        submission?.geolocation_end_raw?.accuracy,
    ]);
    const accuracyEnvelopeMeters = Number.isFinite(accuracyMeters)
        ? Math.max(25, Math.round(accuracyMeters * 1.25))
        : null;

    const rawCandidates = (nearbyCandidates || []).map((cand) => ({
        name: cand.name,
        placeProviderId: cand.place_provider_id || null,
        distanceMeters: Number.isFinite(cand.distance) ? cand.distance : null,
        isSelectedVenue: Boolean(selectedPlaceProviderId) && cand.place_provider_id === selectedPlaceProviderId,
    }));
    if (selectedName && !rawCandidates.some((c) => c.isSelectedVenue || c.name === selectedName)) {
        rawCandidates.push({
            name: selectedName,
            placeProviderId: selectedPlaceProviderId,
            distanceMeters: haversineDistanceMeters(capturePoint, toCapturePoint(venue?.location)),
            isSelectedVenue: true,
        });
    }

    const radioEntry = getLatestRadioEntry(submission?.radio_context, 'wifi');
    const wifiText = radioEntry?.ssid || '';
    const usableWifi = isUsableWifiCue(wifiText) ? wifiText : '';
    const wifiBssid = radioEntry?.bssid || null;
    const visualText = cleanString(visualSignageText || '');

    const scored = scoreVenueResolutionCandidates({
        selectedName,
        rawCandidates,
        usableWifi,
        wifiBssid,
        visualText,
        fingerprintRegistry,
        caseId: submission?.id || null,
        installId: submission?.install_id || null,
    });

    const selectedCandidate = scored.candidates.find((c) => c.isUserSelected) || null;
    const closestAlternateVenueCandidate = scored.candidates
        .filter((c) => !c.isUserSelected && Number.isFinite(c.distanceMeters))
        .sort((a, b) => a.distanceMeters - b.distanceMeters)[0] || null;
    const closestAlternateDeltaMeters = closestAlternateVenueCandidate && Number.isFinite(selectedCandidate?.distanceMeters)
        ? Math.abs(closestAlternateVenueCandidate.distanceMeters - selectedCandidate.distanceMeters)
        : null;
    // Ambiguous only when an alternate venue sits inside the same GPS accuracy
    // envelope as the selected one — distinguishes a genuinely adjacent venue
    // from "just another place somewhere in the search radius."
    const adjacentVenueAmbiguity = Boolean(
        closestAlternateVenueCandidate
        && Number.isFinite(accuracyEnvelopeMeters)
        && closestAlternateVenueCandidate.distanceMeters <= accuracyEnvelopeMeters,
    );

    return {
        evaluatedAt: new Date().toISOString(),
        policy: 'recommend_only_never_autocorrect',
        userSelectedVenue: selectedName || null,
        systemRecommendedVenue: scored.systemRecommendedVenue,
        recommendation: scored.recommendation,
        agreement: scored.agreement,
        confidence: scored.confidence,
        locationDelta: {
            selectedVenueDistanceMeters: selectedCandidate?.distanceMeters ?? null,
            accuracyMeters: Number.isFinite(accuracyMeters) ? Math.round(accuracyMeters) : null,
            accuracyEnvelopeMeters,
            closestAlternateVenueCandidate: closestAlternateVenueCandidate
                ? {
                    name: closestAlternateVenueCandidate.name,
                    placeProviderId: closestAlternateVenueCandidate.placeProviderId,
                    distanceMeters: closestAlternateVenueCandidate.distanceMeters,
                }
                : null,
            closestAlternateDeltaMeters,
            adjacentVenueAmbiguity,
            gpsTrackSummary: submission?.gps_track_analysis ? {
                pointCount: submission.gps_track_analysis.pointCount,
                totalPathMeters: submission.gps_track_analysis.totalPathMeters,
                isStationary: submission.gps_track_analysis.isStationary,
                velocityCategory: submission.gps_track_analysis.velocityCategory,
            } : null,
        },
        signalsAvailable: {
            wifiSsid: usableWifi || null,
            wifiBssid,
            visualSignage: Boolean(visualText),
            bssidFingerprint: Boolean(wifiBssid) && Array.isArray(fingerprintRegistry) && fingerprintRegistry.length > 0,
        },
        limitations: [
            'Venue identity is scored from the connected Wi-Fi SSID, the BSSID hardware fingerprint history, and blind signage OCR.',
            'AI visual narrative (playbackContext/venueIdentitySignals) is excluded as circular — it is told the claimed venue name. Signage OCR is a separate model call that never sees the claimed venue and only transcribes literal visible text.',
            'BSSID corroboration requires at least two independently-verified prior cases linking that BSSID to the venue; an unverified or single-case link contributes no fingerprint signal.',
        ],
        nearbyVenueCandidates: scored.candidates,
        discrepancy: scored.discrepancy,
    };
};

const cleanString = (value) => (value || '').trim().toLowerCase();

const getLatestRadioEntry = (radioEvidence, key) => radioEvidence?.end?.[key] || radioEvidence?.start?.[key] || null;

// Mirrors AUDIO_ACCESSORY_TYPES in SnitchV1/frontend/src/services/radioEvidence.ts
// (client computes inferredType from BLE service UUIDs — the server only
// aggregates it). Keep these two lists in sync if either changes.
const BLUETOOTH_AUDIO_ACCESSORY_TYPES = new Set([
    'Fast Pair Audio Accessory',
    'Headset',
    'BT Audio Source',
    'BT Speaker',
    'Headset Gateway',
    'Hands-Free',
    'AV Remote',
]);

const summarizeRadioEntry = (entry) => {
    if (!entry) {
        return 'Not captured';
    }

    if (entry.captureMode === 'nearby_ble_scan' && entry.deviceCount != null) {
        if (entry.deviceCount > 0) {
            return `${entry.deviceCount} BLE device${entry.deviceCount === 1 ? '' : 's'} nearby`;
        }

        if (entry.status === 'captured') {
            return 'No BLE devices discovered';
        }
    }

    if (entry.status === 'captured' && entry.ssid) {
        return `${entry.ssid}${entry.frequency ? ` • ${entry.frequency} MHz` : ''}`;
    }

    if (entry.status === 'captured') {
        return 'Connected context captured';
    }

    if (entry.status === 'not_connected') {
        return 'Not connected during capture';
    }

    return entry.note || entry.status || 'Unavailable';
};

const privateHomePatterns = [
    /\bcouch\b/i,
    /\bsofa\b/i,
    /\bbed\b/i,
    /\bbedroom\b/i,
    /\bliving room\b/i,
    /\bapartment\b/i,
    /\bhome\b/i,
    /\bhouse\b/i,
];

const screenReplayPatterns = [
    /\bscreen\b/i,
    /\bmonitor\b/i,
    /\btv\b/i,
    /\btelevision\b/i,
    /\btablet\b/i,
    /\binstagram\b/i,
    /\breel\b/i,
    /\blivestream\b/i,
    /\byoutube\b/i,
    /\blaptop screen\b/i,
    /\bphone screen\b/i,
    /\bplaying on (a )?phone\b/i,
    /\bplaying on (a )?laptop\b/i,
];

const publicVenuePatterns = [
    /\bcafe\b/i,
    /\bcoffee shop\b/i,
    /\brestaurant\b/i,
    /\bbarista\b/i,
    /\bpatron\b/i,
    /\btables\b/i,
    /\bchairs\b/i,
    /\bservice counter\b/i,
    /\bcounter\b/i,
    /\bmenu\b/i,
    /\bsignage\b/i,
    /\bbranded wall\b/i,
];

const vehiclePatterns = [
    /\bcar\b/i,
    /\btaxi\b/i,
    /\bvehicle\b/i,
    /\bdashboard\b/i,
    /\bwindshield\b/i,
    /\bsteering\b/i,
];

const hotelRoomPatterns = [
    /\bhotel room\b/i,
    /\bsuite\b/i,
    /\bbedside\b/i,
    /\bminibar\b/i,
    /\broom service\b/i,
];

const outdoorPerimeterPatterns = [
    /\bparking\b/i,
    /\bvalet\b/i,
    /\bstreet\b/i,
    /\broad\b/i,
    /\bsidewalk\b/i,
    /\boutdoor\b/i,
    /\bsmoking area\b/i,
];

const propertyAmbiguityPatterns = [
    /\bhotel\b/i,
    /\bmall\b/i,
    /\bfood court\b/i,
    /\bbanquet\b/i,
    /\bplaza\b/i,
    /\blobby\b/i,
    /\bproperty\b/i,
];

const crowdPatterns = [
    /\bcrowd\b/i,
    /\bchatter\b/i,
    /\bcheer/i,
    /\bsinging along\b/i,
    /\bbar\b/i,
    /\btables\b/i,
    /\bdj\b/i,
    /\bstage\b/i,
    /\bvenue\b/i,
    /\bservice area\b/i,
];

const includesAnyPattern = (text, patterns = []) => patterns.some((pattern) => pattern.test(text));

const hasDirectFeedReplayCue = (text) => {
    const value = String(text || '');
    const hasOverlayCue = directFeedReplayPatterns
        .slice(0, 4)
        .some((pattern) => pattern.test(value));
    if (hasOverlayCue) {
        return true;
    }

    return /\b(direct|line) feed\b/i.test(value)
        && !includesAnyPattern(value, negatedDirectFeedPatterns);
};

const buildInstallHistorySignals = ({ data, submission, currentReport = null }) => {
    if (!submission?.installId) {
        return {
            recentSubmissionCount30d: 0,
            recentReportCount30d: 0,
            weakReportCount30d: 0,
            distinctVenueCount30d: 0,
        };
    }

    const now = Date.now();
    const sameInstallSubmissions = data.submissions.filter((entry) => (
        entry.installId === submission.installId
        && (now - new Date(entry.createdAt || 0).getTime()) <= 30 * 24 * 60 * 60 * 1000
    ));
    const reportIds = new Set(sameInstallSubmissions.flatMap((entry) => entry.reportIds || []));
    const sameInstallReports = data.reports.filter((entry) => reportIds.has(entry.id));
    if (currentReport) {
        sameInstallReports.push(currentReport);
    }

    const weakReportCount30d = sameInstallReports.filter((entry) => {
        const sourceClass = entry.sourceAnalysis?.sourceClass || null;
        return Number(entry.matchedTrackConfidence || 0) < 0.5
            || ['likely_small_speaker', 'likely_personal_device', 'inconclusive'].includes(sourceClass);
    }).length;

    const distinctVenueCount30d = new Set(
        sameInstallSubmissions.map((entry) => cleanString(entry.selectedVenue?.name || entry.matchedVenue || entry.businessName || entry.venueId || ''))
            .filter(Boolean)
    ).size;

    return {
        recentSubmissionCount30d: sameInstallSubmissions.length,
        recentReportCount30d: sameInstallReports.length,
        weakReportCount30d,
        distinctVenueCount30d,
    };
};

// Ignore Wi-Fi placeholders that carry no venue identity ("Connected context
// captured", "Not connected during capture", etc.) so they cannot masquerade as
// a usable SSID cue.
const isUsableWifiCue = (text) => Boolean(text) && !/^connected context|^not connected|context captured/i.test(text);

// Shared scoring core behind the "venue resolution review" feature. Scores
// every nearby candidate against all available identity signals (Wi-Fi SSID,
// visual signage, BSSID hardware fingerprint) and reports what the system
// *thinks* vs. what the user *chose*, plus a discrepancy flag for review when
// they disagree. Used by both the legacy prototype-case import path
// (buildVenueResolutionReview) and the live v2 pipeline
// (buildVenueResolutionReviewV2) so the logic only exists once.
const scoreVenueResolutionCandidates = ({
    selectedName,
    rawCandidates = [],
    usableWifi = '',
    wifiBssid = null,
    visualText = '',
    fingerprintRegistry = [],
    caseId = null,
    installId = null,
}) => {
    // Candidate universe = nearby candidates plus the selected venue itself.
    const byName = new Map();
    for (const cand of rawCandidates) {
        if (cand?.name) byName.set(cand.name, cand);
    }
    if (selectedName && !byName.has(selectedName)) {
        byName.set(selectedName, { name: selectedName, isSelectedVenue: true });
    }

    const candidates = [...byName.values()].map((cand) => {
        const wifi = scoreVenueCueMatch(cand.name, usableWifi);
        const visual = scoreVenueCueMatch(cand.name, visualText);
        // Hardware fingerprint: does this BSSID's *independent* trusted history
        // point at this candidate? Self-excluded so a case can't confirm itself.
        const bssid = wifiBssid
            ? scoreBssidVenueMatch(fingerprintRegistry, wifiBssid, {
                placeProviderId: cand?.placeProviderId,
                name: cand.name,
            }, { excludeCaseId: caseId, excludeInstallId: installId })
            : { score: 0, corroboratingCount: 0, matchedVenue: null };
        const distanceMeters = Number.isFinite(cand?.distanceMeters) ? Number(cand.distanceMeters) : null;
        const signals = [];
        if (wifi.score > 0) signals.push({ signal: 'wifi_ssid', score: wifi.score, matched: wifi.matchedTokens });
        if (visual.score > 0) signals.push({ signal: 'visual_signage', score: visual.score, matched: visual.matchedTokens });
        if (bssid.score > 0) signals.push({ signal: 'wifi_bssid', score: bssid.score, corroboratingCases: bssid.corroboratingCount });
        return {
            name: cand.name,
            placeProviderId: cand?.placeProviderId || null,
            isUserSelected: cand.name === selectedName,
            distanceMeters,
            support: Number((wifi.score + visual.score + bssid.score).toFixed(2)),
            signalCount: signals.length,
            signals,
        };
    }).sort((a, b) => b.support - a.support || (a.distanceMeters ?? 1e9) - (b.distanceMeters ?? 1e9));

    const selected = candidates.find((c) => c.isUserSelected) || null;
    const selectedSupport = selected?.support || 0;
    const best = candidates[0] || null;
    const anySupport = candidates.some((c) => c.support > 0);

    let recommendation = 'insufficient_evidence';
    let systemRecommendedVenue = null;
    let agreement = 'unsupported';
    let discrepancy = null;

    if (anySupport && best) {
        if (best.isUserSelected) {
            recommendation = 'confirms_selected';
            agreement = 'agrees_with_user';
            systemRecommendedVenue = best.name;
        } else if (best.support > selectedSupport && best.signalCount >= 1) {
            recommendation = 'suggests_alternate';
            agreement = 'disagrees_with_user';
            systemRecommendedVenue = best.name;
            const margin = Number((best.support - selectedSupport).toFixed(2));
            // Fraud-review severity: strongest when the user's pick has zero
            // identity support but a nearby venue has multi-signal support.
            const severity = (selectedSupport === 0 && best.signalCount >= 2) ? 'high'
                : (best.signalCount >= 2 || margin >= 2) ? 'medium'
                    : 'low';
            discrepancy = {
                flagged: true,
                severity,
                userSelectedVenue: selectedName || null,
                systemRecommendedVenue: best.name,
                supportMargin: margin,
                userSelectedSupport: selectedSupport,
                recommendedSupport: best.support,
                note: `User selected ${selectedName || 'an unnamed venue'} but identity signals support ${best.name} (${best.signals.map((s) => s.signal).join(', ')}). Review for possible mis-selection or staged capture.`,
            };
        } else if (selectedSupport > 0) {
            // An alternate leads on a tiebreak but is not clearly stronger than
            // the user's pick, which itself has support: treat as confirming.
            recommendation = 'confirms_selected';
            agreement = 'agrees_with_user';
            systemRecommendedVenue = selectedName;
        }
    }

    const lead = systemRecommendedVenue
        ? candidates.find((c) => c.name === systemRecommendedVenue)
        : null;
    // Confidence in the recommendation (not in the venue itself): grows with
    // total support and the number of agreeing signals on the leading candidate.
    const confidence = lead
        ? Number(Math.max(0.3, Math.min(0.95, 0.3 + lead.support * 0.18 + (lead.signalCount - 1) * 0.12)).toFixed(2))
        : 0;

    return { candidates, recommendation, systemRecommendedVenue, agreement, confidence, discrepancy };
};

const directFeedReplayPatterns = [
    /\bdigital audio overlay\b/i,
    /\baudio overlay\b/i,
    /\boverdub\b/i,
    /\bnot an ambient microphone recording\b/i,
    /\bdirect feed\b/i,
    /\bline feed\b/i,
];

const negatedDirectFeedPatterns = [
    /\brather than (a )?(direct|line) feed\b/i,
    /\bnot (a )?(direct|line) feed\b/i,
    /\bno (direct|line) feed\b/i,
    /\bwithout (a )?(direct|line) feed\b/i,
];

// ─────────────────────────────────────────────────────────────────────────────
// Public surface — the orchestrator (pipeline/index.js) imports these. Leaf
// module: never imports a sibling (evidence.js).
// ─────────────────────────────────────────────────────────────────────────────
export {
    buildApplicationAssessmentContext,
    buildFallbackApplicationAssessment,
    buildReviewBriefContext,
    buildVenueResolutionReviewV2,
    scoreVenueResolutionCandidates,
    findGoogleNearbyVenues,
    findFoursquareNearbyVenues,
    cleanString,
    getLatestRadioEntry,
    summarizeRadioEntry,
    isUsableWifiCue,
};
