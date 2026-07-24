// Venue place-lookup provider registry (Google Maps / Foursquare). Which
// providers are available depends on which API keys are configured.

import { config } from '../config.js';

export const PROVIDER_KEYS = {
    googleMaps: 'google_maps',
    foursquare: 'foursquare',
};

export const normalizeVenueProvider = (value) => {
    if (!value) {
        return null;
    }

    const normalized = String(value).trim().toLowerCase();
    if (['google', 'google_maps', 'google-places', 'google_places', 'maps'].includes(normalized)) {
        return PROVIDER_KEYS.googleMaps;
    }
    if (['foursquare', 'fsq'].includes(normalized)) {
        return PROVIDER_KEYS.foursquare;
    }

    return null;
};

export const getAvailableVenueProviders = () => {
    const available = [];
    if (config.google_places_key) {
        available.push(PROVIDER_KEYS.googleMaps);
    }
    if (config.foursquare_key) {
        available.push(PROVIDER_KEYS.foursquare);
    }
    return available;
};

export const getVenueProviderLabel = (provider) => (
    provider === PROVIDER_KEYS.googleMaps
        ? 'Google Maps'
        : provider === PROVIDER_KEYS.foursquare
            ? 'Foursquare'
            : 'Unknown'
);
