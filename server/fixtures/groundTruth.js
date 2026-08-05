import crypto from 'node:crypto';

export const GROUND_TRUTH_SCHEMA_VERSION = 'fixture-ground-truth-v1';
export const TRUTH_DIMENSIONS = Object.freeze([
    'identity',
    'acoustic_emitter',
    'content_origin',
    'venue',
]);

const truthDimensionSet = new Set(TRUTH_DIMENSIONS);
const supportedStatuses = new Set(['verified', 'provisional', 'unknown', 'disputed', 'unlabelled']);
const supportedConfidence = new Set(['high', 'medium', 'low', 'unknown']);
const supportedEmitters = new Set([
    'pa_system', 'small_speaker', 'television', 'live_performer',
    'personal_device', 'other', 'inconclusive',
]);
const supportedContentOrigins = new Set([
    'recorded_music', 'television_broadcast', 'radio_broadcast',
    'live_performance', 'other', 'inconclusive',
]);
const disallowedIndependentMethods = new Set(['system_output', 'provider_output', 'model_prediction']);
const venueWithheldInputs = Object.freeze([
    'venue_name',
    'venue_address',
    'place_provider_id',
]);

const normalizedName = (value) => String(value || '').trim().toLowerCase();
const nonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const isIsoTimestamp = (value) => nonEmptyString(value) && Number.isFinite(Date.parse(value));
const clone = (value) => JSON.parse(JSON.stringify(value));

const assertionError = (message) => {
    const error = new Error(message);
    error.code = 'INVALID_FIXTURE_GROUND_TRUTH';
    return error;
};

const assertStringArray = (value, label, { allowEmpty = false } = {}) => {
    if (!Array.isArray(value) || (!allowEmpty && value.length === 0)
        || value.some((entry) => !nonEmptyString(entry))) {
        throw assertionError(`${label} must be ${allowEmpty ? 'an' : 'a non-empty'} array of strings`);
    }
};

export const parseTruthDimensions = (value) => {
    if (Array.isArray(value)) {
        value = value.join(',');
    }
    const dimensions = String(value || '')
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
    const unique = [...new Set(dimensions)];
    const unsupported = unique.filter((dimension) => !truthDimensionSet.has(dimension));
    if (unsupported.length) {
        throw assertionError(`Unsupported truth dimension(s): ${unsupported.join(', ')}`);
    }
    return unique;
};

const assertDimensionValue = (dimension, label, path) => {
    const value = label.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw assertionError(`${path}.value must be an object`);
    }
    if (dimension === 'identity') {
        if (value.music_status !== 'identified') {
            throw assertionError(`${path}.value.music_status must be identified for a verified identity label`);
        }
        if (!nonEmptyString(value.track?.title) || !nonEmptyString(value.track?.artist)
            || !nonEmptyString(value.track?.isrc)) {
            throw assertionError(`${path}.value.track requires title, artist, and ISRC`);
        }
    }
    if (dimension === 'acoustic_emitter') {
        if (!supportedEmitters.has(value.acoustic_emitter) || value.acoustic_emitter === 'inconclusive') {
            throw assertionError(`${path}.value.acoustic_emitter must be a conclusive supported label`);
        }
    }
    if (dimension === 'content_origin') {
        if (!supportedContentOrigins.has(value.content_origin) || value.content_origin === 'inconclusive') {
            throw assertionError(`${path}.value.content_origin must be a conclusive supported label`);
        }
    }
    if (dimension === 'venue') {
        if (!nonEmptyString(value.venue_name) || !nonEmptyString(value.venue_id)) {
            throw assertionError(`${path}.value requires venue_id and venue_name`);
        }
        if (label.evaluation_mode !== 'blind') {
            throw assertionError(`${path}.evaluation_mode must be blind`);
        }
        assertStringArray(label.withheld_inputs, `${path}.withheld_inputs`);
        const withheld = new Set(label.withheld_inputs.map(normalizedName));
        const missing = venueWithheldInputs.filter((input) => !withheld.has(input));
        if (missing.length) {
            throw assertionError(`${path}.withheld_inputs must include ${missing.join(', ')}`);
        }
    }
};

const validateProvenance = (dimension, label, path, providersUnderTest) => {
    const provenance = label.provenance;
    if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) {
        throw assertionError(`${path}.provenance is required`);
    }
    if (!nonEmptyString(provenance.labeler_id)) {
        throw assertionError(`${path}.provenance.labeler_id is required`);
    }
    if (!nonEmptyString(provenance.labeler_role)) {
        throw assertionError(`${path}.provenance.labeler_role is required`);
    }
    if (!nonEmptyString(provenance.method)) {
        throw assertionError(`${path}.provenance.method is required`);
    }
    if (!supportedConfidence.has(provenance.confidence)) {
        throw assertionError(`${path}.provenance.confidence must be high, medium, low, or unknown`);
    }
    if (!isIsoTimestamp(provenance.labelled_at)) {
        throw assertionError(`${path}.provenance.labelled_at must be an ISO timestamp`);
    }
    assertStringArray(provenance.evidence_refs, `${path}.provenance.evidence_refs`);
    assertStringArray(provenance.system_outputs_used, `${path}.provenance.system_outputs_used`, { allowEmpty: true });
    if (typeof provenance.independent_from_system_under_test !== 'boolean') {
        throw assertionError(`${path}.provenance.independent_from_system_under_test must be boolean`);
    }

    const testedProviders = new Set(providersUnderTest.map(normalizedName));
    const usedTestedProvider = provenance.system_outputs_used
        .map(normalizedName)
        .some((provider) => testedProviders.has(provider));
    const methodIsSystemOutput = disallowedIndependentMethods.has(normalizedName(provenance.method));
    const independent = provenance.independent_from_system_under_test === true
        && !usedTestedProvider
        && !methodIsSystemOutput;

    if (label.status === 'verified' && !independent) {
        throw assertionError(
            `${path} is marked verified but its provenance is not independent of the system/provider under test`,
        );
    }
    if (label.status === 'verified' && provenance.confidence !== 'high') {
        throw assertionError(`${path} must have high confidence before it can be scored as verified`);
    }
    if (label.status === 'verified') assertDimensionValue(dimension, label, path);
    return independent;
};

export const validateGroundTruthManifest = (manifest, {
    providersUnderTest = manifest?.providers_under_test || [],
} = {}) => {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw assertionError('Ground-truth manifest must be an object');
    }
    if (manifest.schema_version !== GROUND_TRUTH_SCHEMA_VERSION) {
        throw assertionError(`Ground-truth manifest schema_version must be ${GROUND_TRUTH_SCHEMA_VERSION}`);
    }
    if (!nonEmptyString(manifest.manifest_id)) {
        throw assertionError('Ground-truth manifest manifest_id is required');
    }
    if (!Number.isInteger(manifest.revision) || manifest.revision < 1) {
        throw assertionError('Ground-truth manifest revision must be a positive integer');
    }
    if (!isIsoTimestamp(manifest.created_at)) {
        throw assertionError('Ground-truth manifest created_at must be an ISO timestamp');
    }
    assertStringArray(providersUnderTest, 'providers_under_test');
    if (!Array.isArray(manifest.labels)) {
        throw assertionError('Ground-truth manifest labels must be an array');
    }

    const byFixture = new Map();
    for (let index = 0; index < manifest.labels.length; index += 1) {
        const fixture = manifest.labels[index];
        const fixturePath = `labels[${index}]`;
        if (!nonEmptyString(fixture?.fixture_id)) {
            throw assertionError(`${fixturePath}.fixture_id is required`);
        }
        if (byFixture.has(fixture.fixture_id)) {
            throw assertionError(`Duplicate ground-truth fixture_id ${fixture.fixture_id}`);
        }
        if (!fixture.dimensions || typeof fixture.dimensions !== 'object' || Array.isArray(fixture.dimensions)) {
            throw assertionError(`${fixturePath}.dimensions must be an object`);
        }
        const unsupported = Object.keys(fixture.dimensions).filter((dimension) => !truthDimensionSet.has(dimension));
        if (unsupported.length) {
            throw assertionError(`${fixturePath} has unsupported dimension(s): ${unsupported.join(', ')}`);
        }
        const dimensions = {};
        for (const [dimension, label] of Object.entries(fixture.dimensions)) {
            const path = `${fixturePath}.dimensions.${dimension}`;
            if (!label || typeof label !== 'object' || Array.isArray(label)) {
                throw assertionError(`${path} must be an object`);
            }
            if (!supportedStatuses.has(label.status)) {
                throw assertionError(`${path}.status is unsupported`);
            }
            const independent = validateProvenance(dimension, label, path, providersUnderTest);
            dimensions[dimension] = {
                ...clone(label),
                eligible_for_scoring: label.status === 'verified' && independent,
            };
        }
        byFixture.set(fixture.fixture_id, { fixture_id: fixture.fixture_id, dimensions });
    }

    return {
        schema_version: manifest.schema_version,
        manifest_id: manifest.manifest_id,
        revision: manifest.revision,
        created_at: manifest.created_at,
        providers_under_test: [...providersUnderTest],
        byFixture,
    };
};

export const requireScorableTruth = ({ validatedManifest, fixtureIds, dimensions }) => {
    const requestedDimensions = parseTruthDimensions(dimensions);
    if (!requestedDimensions.length) {
        throw assertionError('At least one truth dimension is required');
    }
    const missing = [];
    for (const fixtureId of fixtureIds) {
        const fixtureTruth = validatedManifest.byFixture.get(fixtureId);
        for (const dimension of requestedDimensions) {
            if (fixtureTruth?.dimensions?.[dimension]?.eligible_for_scoring !== true) {
                missing.push(`${fixtureId}:${dimension}`);
            }
        }
    }
    if (missing.length) {
        throw assertionError(`Missing verified independent truth for ${missing.join(', ')}`);
    }
    return requestedDimensions;
};

export const groundTruthManifestSha256 = (rawManifestBytes) => crypto
    .createHash('sha256')
    .update(rawManifestBytes)
    .digest('hex');

export const buildGroundTruthSnapshot = ({
    validatedManifest,
    manifestSha256,
    fixtureIds,
    dimensions,
    capturedAt,
}) => {
    const requestedDimensions = parseTruthDimensions(dimensions);
    const cases = {};
    for (const fixtureId of fixtureIds) {
        const source = validatedManifest.byFixture.get(fixtureId)?.dimensions || {};
        cases[fixtureId] = {};
        for (const dimension of requestedDimensions) {
            if (source[dimension]) cases[fixtureId][dimension] = clone(source[dimension]);
        }
    }
    return {
        schema_version: GROUND_TRUTH_SCHEMA_VERSION,
        manifest_id: validatedManifest.manifest_id,
        manifest_revision: validatedManifest.revision,
        manifest_sha256: manifestSha256,
        providers_under_test: [...validatedManifest.providers_under_test],
        requested_dimensions: requestedDimensions,
        captured_at: capturedAt,
        cases,
    };
};

export const truthForCase = (snapshot, fixtureId, dimension) => {
    if (!truthDimensionSet.has(dimension)) return null;
    const label = snapshot?.cases?.[fixtureId]?.[dimension] || null;
    return label?.eligible_for_scoring === true ? label : null;
};

export const shouldWithholdVenueInputs = (snapshot, fixtureId) => (
    truthForCase(snapshot, fixtureId, 'venue')?.evaluation_mode === 'blind'
);
