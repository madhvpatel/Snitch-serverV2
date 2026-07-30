import { parse as parseCsv } from 'csv-parse/sync';

import {
    canonicalJson,
    isValidIsrc,
    normalizeIdentifier,
    sha256Hex,
} from './domain.js';

const asString = (value) => value == null ? '' : String(value).trim();
const blankToNull = (value) => {
    const normalized = asString(value);
    return normalized ? normalized : null;
};

const setPath = (target, dottedPath, value) => {
    const parts = dottedPath.split('.');
    let cursor = target;
    for (const part of parts.slice(0, -1)) {
        if (!cursor[part] || typeof cursor[part] !== 'object') cursor[part] = {};
        cursor = cursor[part];
    }
    cursor[parts.at(-1)] = value;
};

const sourceValue = (row, source) => {
    const keys = Array.isArray(source) ? source : [source];
    for (const key of keys) {
        if (key != null && row[key] != null && asString(row[key])) return row[key];
    }
    return null;
};

const parseDate = (value) => {
    const raw = blankToNull(value);
    if (!raw) return null;
    const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) throw new Error('invalid_date');
    const date = new Date(`${raw}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== raw) throw new Error('invalid_date');
    return raw;
};

const transformValue = (value, spec) => {
    if ((value == null || asString(value) === '') && Object.prototype.hasOwnProperty.call(spec, 'default')) {
        value = spec.default;
    }
    if (value == null || asString(value) === '') return null;
    switch (spec.type || 'string') {
        case 'string':
            return asString(value);
        case 'uppercase':
            return asString(value).toUpperCase();
        case 'integer': {
            const parsed = Number(value);
            if (!Number.isInteger(parsed)) throw new Error('invalid_integer');
            return parsed;
        }
        case 'decimal': {
            const parsed = Number(value);
            if (!Number.isFinite(parsed)) throw new Error('invalid_decimal');
            return parsed;
        }
        case 'boolean': {
            const normalized = asString(value).toLowerCase();
            if (['true', '1', 'yes', 'y'].includes(normalized)) return true;
            if (['false', '0', 'no', 'n'].includes(normalized)) return false;
            throw new Error('invalid_boolean');
        }
        case 'date':
            return parseDate(value);
        case 'isrc': {
            const normalized = normalizeIdentifier('ISRC', value);
            if (!isValidIsrc(normalized)) throw new Error('invalid_isrc');
            return normalized;
        }
        case 'list':
            return asString(value).split(spec.delimiter || '|').map((item) => item.trim()).filter(Boolean);
        case 'territory_list':
            return asString(value).split(spec.delimiter || '|').map((item) => item.trim().toUpperCase()).filter(Boolean);
        default:
            throw new Error(`unsupported_type:${spec.type}`);
    }
};

export const parseRightsInput = async ({ buffer, format, sheetName = null }) => {
    const normalizedFormat = String(format || '').toLowerCase();
    if (normalizedFormat === 'csv') {
        return parseCsv(buffer, {
            columns: true,
            bom: true,
            skip_empty_lines: true,
            relax_column_count: true,
            trim: true,
        });
    }
    if (normalizedFormat === 'json') {
        const parsed = JSON.parse(buffer.toString('utf8'));
        if (Array.isArray(parsed)) return parsed;
        if (Array.isArray(parsed?.rows)) return parsed.rows;
        throw new Error('JSON input must be an array or an object with a rows array');
    }
    if (normalizedFormat === 'xlsx') {
        const { default: readXlsxFile } = await import('read-excel-file/node');
        const table = await readXlsxFile(buffer, sheetName ? { sheet: sheetName } : undefined);
        if (!table.length) return [];
        const headers = table[0].map((value) => asString(value));
        if (!headers.some(Boolean)) throw new Error('XLSX input has no header row');
        return table.slice(1).map((values) => Object.fromEntries(
            headers.map((header, index) => [header, values[index] ?? null]).filter(([header]) => header),
        ));
    }
    throw new Error(`Unsupported rights import format: ${format}`);
};

const validateMappedEntity = (entityType, mapped) => {
    const errors = [];
    const warnings = [];
    if (entityType === 'recording_rights') {
        if (!mapped.recording?.source_recording_id) errors.push('missing_source_recording_id');
        if (!mapped.recording?.title) errors.push('missing_recording_title');
        if (!mapped.recording?.isrc) warnings.push('missing_isrc');
        const hasAnyMandateField = Boolean(
            mapped.party?.source_party_id
            || mapped.mandate?.source_mandate_id
            || mapped.mandate?.role
        );
        if (hasAnyMandateField) {
            if (!mapped.party?.source_party_id) errors.push('missing_source_party_id');
            if (!mapped.party?.display_name) errors.push('missing_party_name');
            if (!mapped.mandate?.source_mandate_id) errors.push('missing_source_mandate_id');
            if (!mapped.mandate?.role) errors.push('missing_mandate_role');
            if (!mapped.mandate?.territories?.length) errors.push('missing_mandate_territory');
        }
        if (mapped.mandate?.effective_from && mapped.mandate?.effective_through
            && mapped.mandate.effective_from > mapped.mandate.effective_through) {
            errors.push('invalid_effective_date_range');
        }
        if (mapped.mandate?.share_percent != null
            && (mapped.mandate.share_percent < 0 || mapped.mandate.share_percent > 100)) {
            errors.push('invalid_share_percent');
        }
        if (mapped.mandate?.rights_layer
            && !['sound_recording', 'composition'].includes(mapped.mandate.rights_layer)) {
            errors.push('invalid_rights_layer');
        }
        if (mapped.mandate?.role
            && !['owner', 'controller', 'mandated_representative', 'administrator', 'other'].includes(mapped.mandate.role)) {
            errors.push('invalid_mandate_role');
        }
        if (mapped.mandate?.status
            && !['active', 'revoked', 'disputed', 'unknown'].includes(mapped.mandate.status)) {
            errors.push('invalid_mandate_status');
        }
    } else if (entityType === 'venue_licence') {
        if (!mapped.licensee?.source_licensee_id) errors.push('missing_source_licensee_id');
        if (!mapped.licensee?.legal_name) errors.push('missing_licensee_name');
        if (!mapped.venue?.source_venue_id) errors.push('missing_source_venue_id');
        if (!mapped.venue?.name) errors.push('missing_venue_name');
        if (!mapped.licence?.source_licence_id) errors.push('missing_source_licence_id');
        if (!mapped.licence?.status) errors.push('missing_licence_status');
        if (mapped.licence?.status
            && !['active', 'inactive', 'expired', 'revoked', 'cancelled', 'unlicensed', 'unknown'].includes(mapped.licence.status)) {
            errors.push('invalid_licence_status');
        }
        if (mapped.licence?.effective_from && mapped.licence?.effective_through
            && mapped.licence.effective_from > mapped.licence.effective_through) {
            errors.push('invalid_effective_date_range');
        }
    } else if (entityType === 'work_metadata') {
        if (!mapped.work?.source_work_id) errors.push('missing_source_work_id');
        if (!mapped.work?.title) errors.push('missing_work_title');
    } else {
        errors.push('unsupported_entity_type');
    }
    return { errors, warnings };
};

const detectConflicts = (rows, entityType) => {
    const conflictsByIndex = new Map();
    const add = (index, code) => conflictsByIndex.set(index, [...new Set([...(conflictsByIndex.get(index) || []), code])]);
    const groupBy = (keyFn) => {
        const groups = new Map();
        rows.forEach((row, index) => {
            if (row.disposition !== 'accepted') return;
            const key = keyFn(row.mapped);
            if (!key) return;
            groups.set(key, [...(groups.get(key) || []), index]);
        });
        return groups;
    };

    if (entityType === 'recording_rights') {
        for (const indexes of groupBy((mapped) => mapped.recording?.isrc).values()) {
            const recordingIds = new Set(indexes.map((index) => rows[index].mapped.recording.source_recording_id));
            if (recordingIds.size > 1) indexes.forEach((index) => add(index, 'duplicate_identifier_conflict'));
        }
        for (const indexes of groupBy((mapped) => mapped.recording?.source_recording_id).values()) {
            const titles = new Set(indexes.map((index) => rows[index].mapped.recording.title.toLowerCase()));
            if (titles.size > 1) indexes.forEach((index) => add(index, 'recording_metadata_conflict'));
        }
        const mandateGroups = groupBy((mapped) => {
            const mandate = mapped.mandate;
            if (!mandate?.source_mandate_id) return null;
            return [
                mapped.recording.source_recording_id,
                mandate.rights_layer || 'sound_recording',
                (mandate.territories || []).sort().join('|'),
                mandate.effective_from || '',
                mandate.effective_through || '',
            ].join(':');
        });
        for (const indexes of mandateGroups.values()) {
            const total = indexes.reduce((sum, index) => sum + Number(rows[index].mapped.mandate.share_percent || 0), 0);
            const allSharesPresent = indexes.every((index) => rows[index].mapped.mandate.share_percent != null);
            if (allSharesPresent && total > 100.0001) indexes.forEach((index) => add(index, 'mandate_share_conflict'));
        }
    }

    if (entityType === 'venue_licence') {
        for (const indexes of groupBy((mapped) => mapped.licence?.source_licence_id).values()) {
            const signatures = new Set(indexes.map((index) => canonicalJson(rows[index].mapped.licence)));
            if (signatures.size > 1) indexes.forEach((index) => add(index, 'licence_version_conflict'));
        }
    }

    for (const [index, reasonCodes] of conflictsByIndex) {
        rows[index].disposition = 'quarantined';
        rows[index].reasonCodes = reasonCodes;
    }
};

export const mapAndValidateRightsRows = ({ rows, profile }) => {
    if (!profile || !profile.entityType || !profile.fields || typeof profile.fields !== 'object') {
        throw new Error('Mapping profile must define entityType and fields');
    }
    const resultRows = rows.map((raw, index) => {
        const mapped = {};
        const errors = [];
        const warnings = [];
        for (const [target, specValue] of Object.entries(profile.fields)) {
            const spec = typeof specValue === 'string' ? { source: specValue } : specValue;
            try {
                const value = transformValue(sourceValue(raw, spec.source), spec);
                if (spec.required && value == null) errors.push(`missing_required:${target}`);
                if (value != null) setPath(mapped, target, value);
            } catch (error) {
                errors.push(`${error.message}:${target}`);
            }
        }
        const entityValidation = validateMappedEntity(profile.entityType, mapped);
        errors.push(...entityValidation.errors);
        warnings.push(...entityValidation.warnings);
        return {
            rowNumber: index + 1,
            raw,
            rawSha256: sha256Hex(canonicalJson(raw)),
            mapped,
            disposition: errors.length ? 'rejected' : 'accepted',
            reasonCodes: [...new Set(errors)],
            warnings: [...new Set(warnings)],
        };
    });

    const duplicateRaw = new Map();
    resultRows.forEach((row, index) => {
        if (row.disposition !== 'accepted') return;
        const previous = duplicateRaw.get(row.rawSha256);
        if (previous != null) {
            row.disposition = 'quarantined';
            row.reasonCodes.push('duplicate_raw_row');
        } else {
            duplicateRaw.set(row.rawSha256, index);
        }
    });
    detectConflicts(resultRows, profile.entityType);

    const count = (disposition) => resultRows.filter((row) => row.disposition === disposition).length;
    return {
        entityType: profile.entityType,
        rows: resultRows,
        summary: {
            row_count: resultRows.length,
            accepted_count: count('accepted'),
            rejected_count: count('rejected'),
            quarantined_count: count('quarantined'),
            is_publishable: resultRows.length > 0 && count('rejected') === 0 && count('quarantined') === 0,
            reason_counts: resultRows.flatMap((row) => row.reasonCodes).reduce((counts, code) => ({
                ...counts,
                [code]: (counts[code] || 0) + 1,
            }), {}),
        },
    };
};

export const diffMappedVersions = (beforeRows, afterRows, entityType) => {
    const keyFor = (mapped) => {
        if (entityType === 'recording_rights') {
            return `${mapped.recording?.source_recording_id || ''}:${mapped.mandate?.source_mandate_id || ''}`;
        }
        if (entityType === 'venue_licence') return mapped.licence?.source_licence_id || '';
        return mapped.work?.source_work_id || '';
    };
    const before = new Map(beforeRows.map((row) => [keyFor(row), row]).filter(([key]) => key));
    const after = new Map(afterRows.map((row) => [keyFor(row), row]).filter(([key]) => key));
    const added = [...after.keys()].filter((key) => !before.has(key));
    const removed = [...before.keys()].filter((key) => !after.has(key));
    const changed = [...after.keys()].filter((key) => (
        before.has(key) && canonicalJson(before.get(key)) !== canonicalJson(after.get(key))
    ));
    const unchanged = [...after.keys()].filter((key) => (
        before.has(key) && canonicalJson(before.get(key)) === canonicalJson(after.get(key))
    ));
    return { added, removed, changed, unchanged };
};
