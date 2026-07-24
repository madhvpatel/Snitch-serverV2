// Performing-rights-organization name normalization (ASCAP/BMI/SESAC/etc.)
// parsed out of free-text venue signage or metadata.

export const RIGHTS_ORG_ALIASES = [
    { pattern: /\bASCAP\b|AMERICAN SOCIETY OF COMPOSERS/i, normalized: 'ASCAP' },
    { pattern: /\bBMI\b|BROADCAST MUSIC/i, normalized: 'BMI' },
    { pattern: /\bSESAC\b/i, normalized: 'SESAC' },
    { pattern: /\bGMR\b|GLOBAL MUSIC RIGHTS/i, normalized: 'GMR' },
    { pattern: /\bPRS\b|PRS FOR MUSIC/i, normalized: 'PRS' },
    { pattern: /\bGEMA\b/i, normalized: 'GEMA' },
];

export const normalizeRightsOrg = (value) => {
    if (!value) {
        return null;
    }

    const trimmed = value.trim();
    for (const alias of RIGHTS_ORG_ALIASES) {
        if (alias.pattern.test(trimmed)) {
            return alias.normalized;
        }
    }

    return trimmed;
};

export const parseRightsOrgFromText = (value) => {
    if (!value) {
        return null;
    }

    return normalizeRightsOrg(value);
};
