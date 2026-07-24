// Pure geo math + location-integrity helpers used by the fraud/farming
// mobility signals (GPS track analysis, venue-distance deltas).

export const toRadians = (value) => (Number(value) * Math.PI) / 180;

export const haversineDistanceMeters = (origin, target) => {
    if (!origin || !target) {
        return null;
    }

    const lat1 = Number(origin.lat);
    const lon1 = Number(origin.lon);
    const lat2 = Number(target.lat);
    const lon2 = Number(target.lon);

    if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) {
        return null;
    }

    const earthRadiusMeters = 6371000;
    const dLat = toRadians(lat2 - lat1);
    const dLon = toRadians(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return Math.round(earthRadiusMeters * c);
};

// Analyses a GPS track array produced during recording.
// Returns mobility signals the application assessment uses to detect farming/fraud.
export const analyzeGpsTrack = (track) => {
    if (!Array.isArray(track) || track.length < 2) {
        return null;
    }

    const points = track
        .map((p) => ({
            lat: Number(p?.lat),
            lon: Number(p?.lon),
            accuracy: Number(p?.accuracy ?? 9999),
            capturedAt: p?.capturedAt || null,
        }))
        .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));

    if (points.length < 2) {
        return null;
    }

    // Total path distance (sum of consecutive segment lengths).
    let totalPathMeters = 0;
    for (let i = 1; i < points.length; i += 1) {
        const d = haversineDistanceMeters(points[i - 1], points[i]);
        if (Number.isFinite(d)) {
            totalPathMeters += d;
        }
    }

    // Max deviation from the starting anchor point.
    const anchor = points[0];
    let maxDeviationMeters = 0;
    for (const p of points) {
        const d = haversineDistanceMeters(anchor, p);
        if (Number.isFinite(d) && d > maxDeviationMeters) {
            maxDeviationMeters = d;
        }
    }

    // Average GPS accuracy across the track.
    const avgAccuracy = points.reduce((sum, p) => sum + p.accuracy, 0) / points.length;

    // Velocity estimate using total duration.
    let velocityMps = null;
    const first = points[0].capturedAt ? new Date(points[0].capturedAt).getTime() : null;
    const last = points[points.length - 1].capturedAt ? new Date(points[points.length - 1].capturedAt).getTime() : null;
    const durationMs = first && last ? last - first : null;
    if (durationMs > 0) {
        velocityMps = totalPathMeters / (durationMs / 1000);
    }

    // Category: stationary (<2 m/s), walking (2-6 m/s), vehicle (>6 m/s).
    let velocityCategory = 'unknown';
    if (velocityMps !== null) {
        if (velocityMps < 2) {
            velocityCategory = 'stationary';
        } else if (velocityMps < 6) {
            velocityCategory = 'walking';
        } else {
            velocityCategory = 'vehicle';
        }
    }

    // Stationary: total path < 25 m and max deviation < 20 m (accounting for GPS drift).
    const avgAcc = Number.isFinite(avgAccuracy) ? avgAccuracy : 35;
    const driftBudget = Math.max(20, avgAcc * 0.8);
    const isStationary = totalPathMeters < Math.max(25, driftBudget) && maxDeviationMeters < driftBudget;

    return {
        pointCount: points.length,
        totalPathMeters: Math.round(totalPathMeters),
        maxDeviationMeters: Math.round(maxDeviationMeters),
        avgAccuracyMeters: Math.round(avgAccuracy),
        velocityMps: velocityMps !== null ? Number(velocityMps.toFixed(2)) : null,
        velocityCategory,
        isStationary,
    };
};

export const averageFiniteNumbers = (values = []) => {
    const numeric = values.map((value) => Number(value)).filter(Number.isFinite);
    if (!numeric.length) {
        return null;
    }

    return numeric.reduce((sum, value) => sum + value, 0) / numeric.length;
};

// Local one-line normalize instead of importing index.js's cleanString —
// cleanString is used far outside the geo cluster and pulling it in here would
// create a needless cross-module dependency for `(v||'').trim().toLowerCase()`.
const cleanForCompare = (value) => (value || '').trim().toLowerCase();

export const namesLikelyMatch = (left, right) => {
    const normalize = (value) => cleanForCompare(value).replace(/[^a-z0-9]+/g, ' ').trim();
    const a = normalize(left);
    const b = normalize(right);

    if (!a || !b) {
        return false;
    }

    return a === b || a.includes(b) || b.includes(a);
};

export const scoreZeroToOne = (value, fallback = 0) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
        return fallback;
    }

    return Math.max(0, Math.min(1, numeric));
};

export const buildGeoBucket = ({ distanceMeters, accuracyMeters }) => {
    if (!Number.isFinite(distanceMeters)) {
        return 'unknown';
    }

    const accuracy = Number.isFinite(accuracyMeters) ? accuracyMeters : 35;
    if (distanceMeters <= Math.max(35, accuracy * 1.2)) {
        return 'inside';
    }
    if (distanceMeters <= Math.max(90, accuracy * 2.2)) {
        return 'perimeter';
    }
    return 'outside';
};

export const toLatLonPoint = (value) => {
    if (!value || typeof value !== 'object') {
        return null;
    }

    const lat = Number(value.lat ?? value.latitude);
    const lon = Number(value.lon ?? value.longitude);
    if (![lat, lon].every(Number.isFinite)) {
        return null;
    }

    return { lat, lon };
};

export const summarizeVenueDistances = ({ startPoint, endPoint, venuePoint }) => {
    const startDistanceMeters = haversineDistanceMeters(startPoint, venuePoint);
    const endDistanceMeters = haversineDistanceMeters(endPoint, venuePoint);
    const distanceValues = [startDistanceMeters, endDistanceMeters].filter(Number.isFinite);

    return {
        startDistanceMeters,
        endDistanceMeters,
        minDistanceMeters: distanceValues.length ? Math.min(...distanceValues) : null,
        maxDistanceMeters: distanceValues.length ? Math.max(...distanceValues) : null,
        avgDistanceMeters: distanceValues.length
            ? Math.round(distanceValues.reduce((sum, value) => sum + value, 0) / distanceValues.length)
            : null,
    };
};

export const buildLocationDelta = ({ submission, venue }) => {
    const startPoint = toLatLonPoint(submission?.geolocationStart);
    const endPoint = toLatLonPoint(submission?.geolocationEnd);
    const selectedVenuePoint = toLatLonPoint(submission?.selectedVenue);
    const matchedVenuePoint = toLatLonPoint(venue);
    const selectedVenue = summarizeVenueDistances({ startPoint, endPoint, venuePoint: selectedVenuePoint });
    const matchedVenue = summarizeVenueDistances({ startPoint, endPoint, venuePoint: matchedVenuePoint });
    const averageAccuracyMeters = averageFiniteNumbers([submission?.geolocationStart?.accuracy, submission?.geolocationEnd?.accuracy]);
    const primaryVenueSource = matchedVenue.minDistanceMeters != null
        ? 'matched_venue'
        : selectedVenue.minDistanceMeters != null
            ? 'selected_venue'
            : 'none';
    const primaryDistanceMeters = primaryVenueSource === 'matched_venue'
        ? matchedVenue.minDistanceMeters
        : primaryVenueSource === 'selected_venue'
            ? selectedVenue.minDistanceMeters
            : null;
    const accuracyEnvelopeMeters = Number.isFinite(averageAccuracyMeters)
        ? Math.max(25, Math.round(averageAccuracyMeters * 1.25))
        : null;

    return {
        selectedVenueDistanceStartMeters: selectedVenue.startDistanceMeters,
        selectedVenueDistanceEndMeters: selectedVenue.endDistanceMeters,
        matchedVenueDistanceStartMeters: matchedVenue.startDistanceMeters,
        matchedVenueDistanceEndMeters: matchedVenue.endDistanceMeters,
        minVenueDistanceMeters: primaryDistanceMeters,
        maxVenueDistanceMeters: primaryVenueSource === 'matched_venue'
            ? matchedVenue.maxDistanceMeters
            : primaryVenueSource === 'selected_venue'
                ? selectedVenue.maxDistanceMeters
                : null,
        avgVenueDistanceMeters: primaryVenueSource === 'matched_venue'
            ? matchedVenue.avgDistanceMeters
            : primaryVenueSource === 'selected_venue'
                ? selectedVenue.avgDistanceMeters
                : null,
        capturePathDeltaMeters: haversineDistanceMeters(startPoint, endPoint),
        venueAnchorDeltaMeters: haversineDistanceMeters(selectedVenuePoint, matchedVenuePoint),
        accuracyStartMeters: Number.isFinite(Number(submission?.geolocationStart?.accuracy))
            ? Number(submission.geolocationStart.accuracy)
            : null,
        accuracyEndMeters: Number.isFinite(Number(submission?.geolocationEnd?.accuracy))
            ? Number(submission.geolocationEnd.accuracy)
            : null,
        averageAccuracyMeters,
        accuracyEnvelopeMeters,
        withinAccuracyEnvelope: Number.isFinite(primaryDistanceMeters) && Number.isFinite(accuracyEnvelopeMeters)
            ? primaryDistanceMeters <= accuracyEnvelopeMeters
            : null,
        geoBucket: buildGeoBucket({
            distanceMeters: primaryDistanceMeters,
            accuracyMeters: averageAccuracyMeters,
        }),
        selectedMatchedAligned: namesLikelyMatch(submission?.selectedVenue?.name, venue?.name || submission?.matchedVenue || null),
        primaryVenueSource,
    };
};
