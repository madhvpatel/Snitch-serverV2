const API_FILE = '/api/authority-prototype/cases';
const CASE_FILE = '../data/prototype-cases-new-shape.json';

const state = {
  cases: [],
  activeId: null,
  activePrompt: '',
  sourceLabel: 'Loading',
  generatedAt: null,
  filter: 'all',
  query: '',
};

const el = (id) => document.getElementById(id);

const escapeHtml = (value) => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#039;');

const clean = (value, fallback = 'Not captured') => {
  if (value === null || value === undefined || value === '') return fallback;
  return String(value);
};

const labelize = (value) => clean(value, '')
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replaceAll('_', ' ');

const titleCase = (value) => labelize(value).replace(/\b\w/g, (char) => char.toUpperCase());

const yesNo = (value) => (value ? 'Yes' : 'No');

const normalizeScore = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return num <= 1 ? num * 100 : num;
};

const pct = (value) => {
  const num = normalizeScore(value);
  return Number.isFinite(num) ? `${Math.round(num)}%` : 'Not scored';
};

const score = (value) => {
  const num = normalizeScore(value);
  return Number.isFinite(num) ? `${Math.round(num)}/100` : 'Not scored';
};

const meters = (value) => {
  const num = Number(value);
  return Number.isFinite(num) ? `${Math.round(num)} m` : 'Not captured';
};

const dateTime = (value) => {
  if (!value) return 'Not captured';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString([], {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const formatCurrency = (value) => {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return 'Value pending';
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount);
};

const getStage = (caseData = {}) => clean(caseData.stage || caseData.authorityStage, 'New');

const getReadiness = (caseData = {}) => normalizeScore(
  caseData.enforcementReadiness
  ?? caseData.enforcementReadinessScore
  ?? caseData.readinessScore
);

const getValidity = (caseData = {}) => normalizeScore(
  caseData.evidenceValidity
  ?? caseData.evidenceValidityScore
  ?? caseData.validityScore
);

const toneFromScore = (value) => {
  const num = normalizeScore(value);
  if (!Number.isFinite(num)) return 'info';
  if (num >= 80) return 'good';
  if (num >= 55) return 'warn';
  return 'bad';
};

const stageTone = (stage = '') => {
  const normalized = stage.toLowerCase();
  if (normalized.includes('legal') || normalized.includes('action')) return 'good';
  if (normalized.includes('monitor') || normalized.includes('enrich')) return 'warn';
  if (normalized.includes('bad') || normalized.includes('reject')) return 'bad';
  return 'info';
};

const bandTone = (band) => {
  const normalized = clean(band, '').toLowerCase();
  if (normalized === 'high') return 'good';
  if (normalized === 'moderate' || normalized === 'medium') return 'warn';
  if (normalized) return 'bad';
  return 'info';
};

const isResolvedSong = (song = {}) => {
  const title = clean(song.title, '').trim().toLowerCase();
  const ids = [song.isrc, song.upc].map((item) => clean(item, '').trim().toLowerCase());
  const hasTitle = title && !['unknown track', 'unknown', 'unavailable', 'n/a'].includes(title);
  const hasId = ids.some((item) => item && !['unknown', 'unavailable', 'n/a', 'none'].includes(item));
  return Boolean(hasTitle && hasId);
};

const venueStatusKind = (caseData) => {
  const status = clean(caseData.venueAttribution?.status, '').toLowerCase();
  const radioType = clean(caseData.radioVenueResolution?.type, '').toLowerCase();
  const blocked = ['wrong_venue_or_unit', 'coordinate_only', 'blocked', 'rejected'].includes(status);
  const supported = ['target_venue_supported', 'radio_confirmed_selected_venue', 'radio_corrected_alternate_venue'].includes(status);
  const confirmed = !blocked && (supported || status.includes('confirmed') || ['confirmed', 'corrected'].includes(radioType));
  const ambiguous = status === 'adjacent_venue_ambiguous' || caseData.venueAttribution?.adjacentVenueAmbiguity;
  if (confirmed) return 'confirmed';
  if (blocked) return 'blocked';
  if (ambiguous) return 'needs_corroboration';
  return 'unresolved';
};

const sourceSupportsVenuePlayback = (source = {}) => {
  const sourceClass = clean(source.sourceClass, '').toLowerCase();
  return Boolean(source.supportsVenuePlayback)
    || ['likely_pa_system', 'likely_small_speaker'].includes(sourceClass);
};

const sourceUseType = (source = {}, aiText = '') => {
  const sourceClass = clean(source.sourceClass, '').toLowerCase();
  const text = clean(aiText, '').toLowerCase();
  if (text.includes('live performer') || text.includes('live performance') || text.includes('dj booth')) {
    return 'performance';
  }
  if (sourceClass === 'likely_pa_system' || sourceSupportsVenuePlayback(source)) return 'playback';
  if (sourceClass === 'likely_small_speaker') return 'small-speaker playback';
  if (sourceClass.includes('personal')) return 'personal-device playback risk';
  if (sourceClass === 'tv_screen') return 'screen/media playback';
  return 'unknown use';
};

const getVisualCueText = (caseData) => {
  const factors = [
    ...(caseData.scoring?.venueIdentityScore?.factors || []),
    ...(caseData.scoring?.evidenceStrengthScore?.factors || []),
  ];
  const cues = factors
    .filter((factor) => /visual|venue cue|frame|signage|obstruction/i.test(clean(factor.signal + factor.reason, '')))
    .map((factor) => factor.reason)
    .filter(Boolean);
  return cues[0] || caseData.absoluteProof?.performanceContext || caseData.aiExplanation || 'No structured visual/signage cue was returned.';
};

const trustGateRows = (trustGates = {}) => Object.entries({
  'Media hash key': trustGates.mediaHashKey,
  'Payload signature': trustGates.payloadSignature,
  'Clock skew clear': trustGates.clockSkewDetection,
  'Geofence continuity': trustGates.geofencingContinuity,
  'Device trust band': trustGates.deviceTrustBand,
}).map(([label, value]) => `${label}: ${yesNo(Boolean(value))}`);

const getCaseImages = (caseData) => {
  const proofImages = caseData.absoluteProof?.venueImages || [];
  const vaultImages = (caseData.evidenceVaults || []).flatMap((vault) => vault.images || []);
  return [...proofImages, ...vaultImages].filter(Boolean);
};

const getCaseVideo = (caseData) => (
  caseData.absoluteProof?.smallVideoUrl
  || caseData.videoProofUrl
  || caseData.evidenceVaults?.find((vault) => vault.videoUrl)?.videoUrl
  || ''
);

const resolveAssetUrl = (url) => {
  const value = clean(url, '').trim();
  if (!value) return '';
  if (state.sourceLabel === 'Local export' && value.startsWith('/media/')) {
    return `../data/assets/${value.slice('/media/'.length)}`;
  }
  return value;
};

const caseMatchesFilter = (caseData) => {
  const stage = getStage(caseData).toLowerCase();
  if (state.filter === 'new') return stage === 'new';
  if (state.filter === 'monitor') return stage.includes('monitor') || stage.includes('enrich');
  if (state.filter === 'legal') return stage.includes('legal');
  return true;
};

const caseMatchesQuery = (caseData) => {
  const query = state.query.trim().toLowerCase();
  if (!query) return true;
  const haystack = [
    caseData.id,
    caseData.reference,
    caseData.location?.name,
    caseData.location?.city,
    caseData.location?.address,
    caseData.songAssessment?.title,
    ...(caseData.songAssessment?.artists || []),
    caseData.musicLabel,
    getStage(caseData),
  ].map((item) => clean(item, '')).join(' ').toLowerCase();
  return haystack.includes(query);
};

const getFilteredCases = () => state.cases.filter((caseData) => (
  caseMatchesFilter(caseData) && caseMatchesQuery(caseData)
));

const buildVenueAnswer = (caseData) => {
  const kind = venueStatusKind(caseData);
  const venue = caseData.venueAttribution || {};
  const delta = caseData.locationDelta || {};
  const radio = caseData.radioVenueResolution || {};
  const confirmed = kind === 'confirmed';
  const tone = confirmed ? 'good' : kind === 'blocked' ? 'bad' : 'warn';
  const alternate = delta.closestAlternateVenueCandidate || venue.closestAlternateVenueCandidate;
  const resolvedVenueName = radio.correctedVenueName || radio.confirmedVenueName || venue.actualSource || venue.targetVenue || caseData.location?.name;
  const isCorrectedVenue = radio.type === 'corrected' || clean(venue.status, '').toLowerCase() === 'radio_corrected_alternate_venue';
  const reasons = [];

  if (confirmed) {
    reasons.push(clean(radio.reason || venue.note, 'Venue confirmation came from current case attribution signals.'));
    if (isCorrectedVenue) {
      reasons.push(`Server corrected the attribution from ${clean(radio.previousVenueName || venue.matchedVenue, 'the originally matched venue')} to ${clean(resolvedVenueName)}.`);
    }
  } else if (kind === 'blocked') {
    reasons.push(`Venue status is ${titleCase(venue.status)}; do not treat the selected venue as confirmed.`);
  } else {
    reasons.push(`Venue is still ${titleCase(venue.status || 'unresolved')}; GPS alone is not enough where nearby venues overlap.`);
  }

  if (isCorrectedVenue) {
    reasons.push(`GPS alone was ambiguous: the nearest selected/matched anchor was ${meters(delta.minVenueDistanceMeters)}, while the corrected venue candidate was ${meters(alternate?.distanceMeters)} inside a ${meters(delta.accuracyEnvelopeMeters)} envelope.`);
  } else {
    reasons.push(`GPS is ${meters(delta.minVenueDistanceMeters)} from target with ${meters(delta.averageAccuracyMeters)} average accuracy and ${meters(delta.accuracyEnvelopeMeters)} envelope.`);
  }
  if (alternate && clean(alternate.name, '') !== clean(resolvedVenueName, '')) {
    reasons.push(`Closest alternate is ${alternate.name} at ${meters(alternate.distanceMeters)}; separation is ${meters(delta.closestAlternateDeltaMeters || venue.closestAlternateDeltaMeters)}.`);
  }
  if (!confirmed) {
    reasons.push('Next action: collect venue-specific signage/frame evidence or a Wi-Fi/radio identifier that names the venue.');
  }

  return {
    question: 'Is the venue confirmed?',
    verdict: confirmed ? 'Yes, venue confirmed' : 'No, needs venue proof',
    tone,
    badge: titleCase(venue.status || kind),
    copy: confirmed
      ? `${clean(resolvedVenueName)} is supported by venue attribution signals, with GPS kept visible as corroboration.`
      : 'The case needs a venue-specific corroboration signal before enforcement.',
    reasons,
  };
};

const buildSongAnswer = (caseData) => {
  const song = caseData.songAssessment || {};
  const source = caseData.sourceAssessment || {};
  const summary = caseData.signalSummary || {};
  const resolved = isResolvedSong(song);
  const classifierScore = normalizeScore(source.score ?? summary.sourceScore ?? 0) || 0;
  const highClass = classifierScore >= 67;
  const useType = sourceUseType(source, caseData.aiExplanation);
  const tone = resolved && highClass ? 'good' : resolved ? 'warn' : 'bad';
  const reasons = [];

  if (resolved) {
    reasons.push(`${clean(song.title)} by ${(song.artists || []).join(', ') || 'unknown artist'} has an ISRC/UPC identity.`);
  } else {
    reasons.push('Track identity is unresolved or lacks a usable ISRC/UPC.');
  }
  reasons.push(`Source classifier says ${titleCase(source.sourceClass || summary.sourceClass || 'unknown')} at ${score(classifierScore)} with ${pct(source.confidence ?? summary.sourceConfidence)} confidence.`);
  reasons.push(`Use type: ${useType}.`);
  reasons.push(`Demucs: ${titleCase(caseData.audioDeconstruction?.status || 'not available')} - ${clean(caseData.audioDeconstruction?.summary, 'No deconstruction summary.')}`);

  return {
    question: 'Is the song confirmed?',
    verdict: resolved ? 'Yes, song identified' : 'No, song unresolved',
    tone,
    badge: highClass ? 'High classifier' : 'Classifier review',
    copy: resolved
      ? `Rights stakeholder: ${clean(song.labelOwner)}; association: ${clean(song.rightsAssociation)}.`
      : 'Keep the case in monitor/enrich until identification returns a protected track.',
    reasons,
  };
};

const buildTrustAnswer = (caseData) => {
  const gates = caseData.trustGates || {};
  const validity = getValidity(caseData) || 0;
  const missing = Object.entries(gates).filter(([, value]) => !value).map(([key]) => titleCase(key));
  const verifiedCustody = (caseData.chainOfCustody || []).filter((entry) => clean(entry.status, '').toLowerCase() === 'verified').length;
  const coreIntegrityPassed = gates.mediaHashKey && gates.clockSkewDetection && gates.geofencingContinuity && gates.deviceTrustBand;
  const trustable = validity >= 67 && coreIntegrityPassed;
  const tone = trustable && !missing.length ? 'good' : trustable ? 'warn' : 'bad';
  const reasons = [
    `Evidence validity is ${score(validity)} (${titleCase(caseData.evidenceValidityBand)}).`,
    `${verifiedCustody}/${(caseData.chainOfCustody || []).length} custody events are verified.`,
    ...trustGateRows(gates),
  ];
  if (missing.length) reasons.push(`Missing or weak trust gate: ${missing.join(', ')}.`);

  return {
    question: 'Is the submitted evidence trustable?',
    verdict: trustable ? (missing.length ? 'Trustable, with gaps' : 'Trustable') : 'Not trustable yet',
    tone,
    badge: titleCase(caseData.evidenceValidityBand || 'unknown validity'),
    copy: trustable
      ? 'The capture passes core integrity checks, but unresolved signature gates stay visible.'
      : 'Do not rely on this evidence until core integrity gates are repaired.',
    reasons,
  };
};

const renderAnswerCard = (answer) => `
  <div class="answer-top">
    <h3>${escapeHtml(answer.question)}</h3>
    <span class="pill ${answer.tone}">${escapeHtml(answer.badge)}</span>
  </div>
  <div>
    <p class="verdict">${escapeHtml(answer.verdict)}</p>
    <p class="verdict-copy">${escapeHtml(answer.copy)}</p>
  </div>
  <ul class="reason-list">
    ${answer.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join('')}
  </ul>
`;

const kv = (label, value) => `
  <div class="signal-kv">
    <span>${escapeHtml(label)}</span>
    <span>${escapeHtml(clean(value))}</span>
  </div>
`;

const renderOverview = (caseData) => {
  const readiness = getReadiness(caseData);
  const validity = getValidity(caseData);
  const metrics = [
    {
      label: 'Readiness',
      value: score(readiness),
      detail: titleCase(caseData.enforcementReadinessBand || 'pending'),
      tone: toneFromScore(readiness),
    },
    {
      label: 'Evidence validity',
      value: score(validity),
      detail: titleCase(caseData.evidenceValidityBand || 'pending'),
      tone: toneFromScore(validity),
    },
    {
      label: 'Recoverable value',
      value: formatCurrency(caseData.recoverableValue),
      detail: titleCase(caseData.valuationStatus || 'valuation pending'),
      tone: 'info',
    },
    {
      label: 'Past offences',
      value: clean(caseData.pastOffences ?? 0),
      detail: clean(caseData.location?.city, 'City pending'),
      tone: Number(caseData.pastOffences || 0) > 0 ? 'warn' : 'info',
    },
  ];

  el('caseOverview').innerHTML = metrics.map((metric) => `
    <article class="metric-card">
      <span class="metric-label">${escapeHtml(metric.label)}</span>
      <strong>${escapeHtml(metric.value)}</strong>
      <span class="metric-detail ${metric.tone}">${escapeHtml(metric.detail)}</span>
    </article>
  `).join('');
};

const bindFrameButtons = () => {
  document.querySelectorAll('[data-frame-src]').forEach((button) => {
    button.addEventListener('click', () => {
      const image = document.querySelector('.hero-frame');
      if (!image) return;
      image.setAttribute('src', button.dataset.frameSrc);
      document.querySelectorAll('[data-frame-src]').forEach((item) => item.classList.remove('active'));
      button.classList.add('active');
    });
  });
};

const bindMediaFallbacks = () => {
  document.querySelectorAll('.hero-frame').forEach((media) => {
    const showFallback = () => {
      const stage = media.closest('.media-stage');
      if (!stage) return;
      stage.innerHTML = '<div class="media-placeholder">Media preview unavailable</div>';
    };
    media.addEventListener('error', showFallback);
    if (media.tagName === 'IMG' && media.complete && media.naturalWidth === 0) {
      showFallback();
    }
  });

  document.querySelectorAll('.frame-thumb img').forEach((image) => {
    const removeThumb = () => {
      const button = image.closest('.frame-thumb');
      if (button) button.remove();
    };
    image.addEventListener('error', removeThumb);
    if (image.complete && image.naturalWidth === 0) {
      removeThumb();
    }
  });
};

const renderVisualEvidence = (caseData) => {
  const images = getCaseImages(caseData).map(resolveAssetUrl);
  const videoUrl = resolveAssetUrl(getCaseVideo(caseData));
  const primaryImage = images[0] || '';
  const proofLabel = primaryImage ? 'Frame evidence' : videoUrl ? 'Video evidence' : 'Evidence pending';

  const mediaMarkup = primaryImage
    ? `<img class="hero-frame" src="${escapeHtml(primaryImage)}" alt="Evidence frame for ${escapeHtml(clean(caseData.id))}" />`
    : videoUrl
      ? `<video class="hero-frame" src="${escapeHtml(videoUrl)}" controls muted playsinline></video>`
      : '<div class="media-placeholder">No media preview</div>';

  const frameStrip = images.length > 1
    ? `<div class="frame-strip">${images.slice(0, 5).map((src, index) => `
        <button class="frame-thumb ${index === 0 ? 'active' : ''}" type="button" data-frame-src="${escapeHtml(src)}" aria-label="Evidence frame ${index + 1}">
          <img src="${escapeHtml(src)}" alt="" />
        </button>
      `).join('')}</div>`
    : '';

  el('visualEvidence').innerHTML = `
    <div class="panel-heading-row">
      <div>
        <p class="eyebrow">Evidence media</p>
        <h3>${escapeHtml(proofLabel)}</h3>
      </div>
      <span class="pill ${bandTone(caseData.evidenceValidityBand)}">${escapeHtml(score(getValidity(caseData)))}</span>
    </div>
    <div class="media-stage">${mediaMarkup}</div>
    ${frameStrip}
    <p class="media-caption">${escapeHtml(clean(caseData.absoluteProof?.performanceContext || caseData.aiExplanation, 'Evidence context pending.'))}</p>
  `;
  bindFrameButtons();
  bindMediaFallbacks();
};

const renderReadinessPanel = (caseData) => {
  const stage = getStage(caseData);
  const readiness = getReadiness(caseData);
  const license = caseData.licenseResolution || {};
  const blockReason = caseData.enforcementBlockReason
    || (caseData.badCaseReasons || []).join(', ')
    || (readiness >= 80 ? 'Ready for legal review once license status is validated.' : 'Keep collecting venue, song, and trust signals before escalation.');
  const audit = (caseData.auditTrail || []).slice(-3).reverse();
  const knownStages = ['New', 'Monitor / Enrich', 'Agent Assignment', 'Ready For Legal'];
  const stageList = knownStages.includes(stage) ? knownStages : [...knownStages, stage];
  const activeIndex = stageList.indexOf(stage);

  el('readinessPanel').innerHTML = `
    <div class="panel-heading-row">
      <div>
        <p class="eyebrow">Readiness</p>
        <h3>${escapeHtml(stage)}</h3>
      </div>
      <span class="pill ${toneFromScore(readiness)}">${escapeHtml(score(readiness))}</span>
    </div>
    <div class="stage-track">
      ${stageList.map((item, index) => `
        <span class="stage-step ${index < activeIndex ? 'done' : ''} ${index === activeIndex ? 'active' : ''}">${escapeHtml(item)}</span>
      `).join('')}
    </div>
    <div class="readiness-note">
      <span>${escapeHtml(titleCase(license.license_status || license.status || 'license unknown'))}</span>
      <p>${escapeHtml(blockReason)}</p>
    </div>
    <div class="audit-list">
      ${audit.length ? audit.map((entry) => `
        <div class="audit-item">
          <span>${escapeHtml(dateTime(entry.timestamp))}</span>
          <strong>${escapeHtml(clean(entry.action || entry.newStage, 'Audit event'))}</strong>
          <p>${escapeHtml(clean(entry.details, 'No details provided.'))}</p>
        </div>
      `).join('') : '<div class="audit-item"><strong>No audit events</strong><p>Audit trail pending.</p></div>'}
    </div>
  `;
};

const renderSignalGroups = (caseData) => {
  const delta = caseData.locationDelta || {};
  const venue = caseData.venueAttribution || {};
  const radio = caseData.radioContext || {};
  const source = caseData.sourceAssessment || {};
  const song = caseData.songAssessment || {};
  const demucs = caseData.audioDeconstruction || {};
  const custody = caseData.chainOfCustody || [];
  const namedBleDevices = (radio.bluetooth?.devices || [])
    .filter((device) => device.name || device.localName)
    .slice(0, 4)
    .map((device) => `${device.name || device.localName} (${device.rssi} dBm)`)
    .join(', ');

  const groups = [
    {
      title: 'Location data',
      rows: [
        kv('Target', clean(venue.targetVenue || caseData.location?.name)),
        kv('Captured coordinates', `${clean(caseData.location?.lat)}, ${clean(caseData.location?.lng)}`),
        kv('Venue distance', `${meters(delta.selectedVenueDistanceStartMeters)} start / ${meters(delta.selectedVenueDistanceEndMeters)} end`),
        kv('Capture drift', meters(delta.capturePathDeltaMeters)),
        kv('Anchor drift', meters(delta.venueAnchorDeltaMeters)),
      ],
    },
    {
      title: 'GPS accuracy drift',
      rows: [
        kv('Start accuracy', meters(delta.accuracyStartMeters)),
        kv('End accuracy', meters(delta.accuracyEndMeters)),
        kv('Average accuracy', meters(delta.averageAccuracyMeters)),
        kv('Accuracy envelope', meters(delta.accuracyEnvelopeMeters)),
        kv('Inside envelope', yesNo(delta.withinAccuracyEnvelope)),
      ],
    },
    {
      title: 'Radio signal context',
      rows: [
        kv('Wi-Fi SSID', radio.wifi?.summary || radio.wifi?.ssid),
        kv('Wi-Fi capture mode', titleCase(radio.wifi?.captureMode)),
        kv('BLE count', radio.bluetooth?.deviceCount),
        kv('Named BLE devices', namedBleDevices || 'None named'),
        kv('Radio resolution', clean(caseData.radioVenueResolution?.reason, 'No radio venue resolution.')),
      ],
    },
    {
      title: 'AI evidence analysis',
      rows: [
        kv('Visual/signage cue', getVisualCueText(caseData)),
        kv('Frames extracted', getCaseImages(caseData).length),
        kv('Obstructions', caseData.absoluteProof?.obstructionFlags),
        kv('AV summary', caseData.aiExplanation),
      ],
    },
    {
      title: 'Song and source',
      rows: [
        kv('Song ID', `${clean(song.title)} - ${clean(song.isrc || song.upc)}`),
        kv('Stakeholders', `${clean(song.labelOwner)} / ${clean(song.rightsAssociation)}`),
        kv('Source class', titleCase(source.sourceClass)),
        kv('Source score', `${score(source.score)} / ${pct(source.confidence)} confidence`),
        kv('Use type', sourceUseType(source, caseData.aiExplanation)),
      ],
    },
    {
      title: 'Demucs and integrity',
      rows: [
        kv('Demucs status', titleCase(demucs.status)),
        kv('Demucs usage', `Peaks: ${yesNo(demucs.usedForPeakSelection)} / Fingerprint: ${yesNo(demucs.usedForFingerprinting)}`),
        kv('Custody events', custody.length),
        kv('Hashes', custody.map((entry) => `${entry.event}: ${entry.hash}`).join(' | ')),
        kv('Selected vaults', (caseData.selectedVaultIds || []).join(', ') || 'None'),
      ],
    },
  ];

  el('signalGroups').innerHTML = groups.map((group) => `
    <section class="signal-group">
      <h4>${escapeHtml(group.title)}</h4>
      ${group.rows.join('')}
    </section>
  `).join('');
};

const buildAgentPrompt = (caseData, answers) => {
  const venueConfirmed = venueStatusKind(caseData) === 'confirmed';
  const songConfirmed = isResolvedSong(caseData.songAssessment);
  const source = caseData.sourceAssessment || {};
  const delta = caseData.locationDelta || {};
  const radio = caseData.radioVenueResolution || {};
  const needs = [];

  if (!venueConfirmed) {
    needs.push('Get venue-specific proof: signage frame, receipt/menu/bar interior marker, staff confirmation, or Wi-Fi/radio SSID tied to the claimed venue.');
  }
  if (!songConfirmed) {
    needs.push('Re-run identification on the cleanest audio window and historical stems; return title, artist, ISRC/UPC, label owner, and confidence.');
  }
  if (!caseData.trustGates?.payloadSignature) {
    needs.push('Repair payload signature verification or explain why the finalized payload is unsigned.');
  }
  if (!sourceSupportsVenuePlayback(source)) {
    needs.push('Clarify playback source: venue PA, small speaker, personal device, TV/screen, live performance, or no enforceable music.');
  }

  const actionLines = needs.length ? needs : ['Case is ready for enforcement review; validate legal/license status and preserve the evidence package.'];

  return `SYSTEM PROMPT
You are an evidence review agent. Answer only from provided case signals. Separate venue confirmation, song/use confirmation, and evidence trust. Do not turn scores into enforcement readiness unless the required proof gates are present.

CASE-SPECIFIC PROMPT
Case: ${caseData.id}
Claimed venue: ${clean(caseData.location?.name)}
Venue answer: ${answers.venue.verdict}
Song answer: ${answers.song.verdict}
Evidence answer: ${answers.trust.verdict}

Resolve or confirm:
${actionLines.map((line) => `- ${line}`).join('\n')}

Signals to cite:
- GPS: ${meters(delta.minVenueDistanceMeters)} from venue, ${meters(delta.averageAccuracyMeters)} average accuracy, inside envelope: ${yesNo(delta.withinAccuracyEnvelope)}.
- Radio: ${clean(radio.reason || radio.wifiSummary, 'No resolving radio signal')}.
- Source classifier: ${titleCase(source.sourceClass)} at ${score(source.score)} and ${pct(source.confidence)} confidence.
- Trust gates: ${trustGateRows(caseData.trustGates).join('; ')}.

Return:
1. Final answer for each of the three questions.
2. Supporting signals, with contradictions called out.
3. Required next collection step if any question is not confirmed.`;
};

const renderQueueStats = () => {
  const total = state.cases.length;
  const legal = state.cases.filter((caseData) => getStage(caseData).toLowerCase().includes('legal')).length;
  const high = state.cases.filter((caseData) => (getReadiness(caseData) || 0) >= 80).length;
  const monitor = state.cases.filter((caseData) => getStage(caseData).toLowerCase().includes('monitor')).length;
  const stats = [
    ['Cases', total],
    ['High readiness', high],
    ['Monitor', monitor],
    ['Legal', legal],
  ];

  el('queueStats').innerHTML = stats.map(([label, value]) => `
    <div class="queue-stat">
      <strong>${escapeHtml(value)}</strong>
      <span>${escapeHtml(label)}</span>
    </div>
  `).join('');
};

const renderCaseList = () => {
  const filteredCases = getFilteredCases();

  if (!filteredCases.length) {
    el('caseList').innerHTML = '<div class="empty-state">No matching cases</div>';
    return;
  }

  el('caseList').innerHTML = filteredCases.map((caseData) => {
    const active = caseData.id === state.activeId ? 'active' : '';
    const stage = getStage(caseData);
    const readiness = getReadiness(caseData);
    return `
      <button class="case-tab ${active}" type="button" data-case-id="${escapeHtml(clean(caseData.id, ''))}">
        <span class="case-tab-top">
          <strong>${escapeHtml(clean(caseData.id))}</strong>
          <span class="mini-status ${toneFromScore(readiness)}">${escapeHtml(score(readiness))}</span>
        </span>
        <span class="case-main">${escapeHtml(clean(caseData.location?.name))}</span>
        <span class="case-sub">${escapeHtml(clean(caseData.songAssessment?.title, 'Unknown track'))}</span>
        <span class="case-footer">
          <span class="stage-chip ${stageTone(stage)}">${escapeHtml(stage)}</span>
          <span>${escapeHtml(dateTime(caseData.timestamp))}</span>
        </span>
      </button>
    `;
  }).join('');

  document.querySelectorAll('.case-tab').forEach((button) => {
    button.addEventListener('click', () => selectCase(button.dataset.caseId));
  });
};

const selectCase = (id) => {
  state.activeId = id;
  const caseData = state.cases.find((item) => item.id === id);
  if (!caseData) return;

  renderQueueStats();
  renderCaseList();

  el('caseMeta').textContent = `${caseData.id} / ${dateTime(caseData.timestamp)} / ${titleCase(getStage(caseData))}`;
  el('caseTitle').textContent = clean(caseData.location?.name);
  el('caseSubtitle').textContent = clean(caseData.location?.address);

  const answers = {
    venue: buildVenueAnswer(caseData),
    song: buildSongAnswer(caseData),
    trust: buildTrustAnswer(caseData),
  };

  renderOverview(caseData);
  renderVisualEvidence(caseData);
  renderReadinessPanel(caseData);
  el('venueAnswer').innerHTML = renderAnswerCard(answers.venue);
  el('songAnswer').innerHTML = renderAnswerCard(answers.song);
  el('trustAnswer').innerHTML = renderAnswerCard(answers.trust);
  renderSignalGroups(caseData);

  state.activePrompt = buildAgentPrompt(caseData, answers);
  el('agentPrompt').textContent = state.activePrompt;
  document.title = `${caseData.id} - Snitch Authority Console`;
};

const loadCases = async () => {
  try {
    const apiResponse = await fetch(API_FILE, { cache: 'no-store' });
    if (apiResponse.ok) {
      const payload = await apiResponse.json();
      if (Array.isArray(payload.cases)) {
        return {
          cases: payload.cases,
          sourceLabel: 'Live API',
          generatedAt: payload.generatedAt,
        };
      }
    }
  } catch {
    // Static previews fall back to the exported case file.
  }

  const response = await fetch(CASE_FILE, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Could not load ${CASE_FILE}`);
  const payload = await response.json();
  return {
    cases: payload.cases || [],
    sourceLabel: 'Local export',
    generatedAt: payload.generatedAt,
  };
};

const refreshQueue = ({ autoSelect = false } = {}) => {
  renderQueueStats();
  const filteredCases = getFilteredCases();
  if (autoSelect && filteredCases.length && !filteredCases.some((caseData) => caseData.id === state.activeId)) {
    selectCase(filteredCases[0].id);
    return;
  }
  renderCaseList();
};

const init = async () => {
  try {
    const payload = await loadCases();
    state.cases = payload.cases;
    state.sourceLabel = payload.sourceLabel;
    state.generatedAt = payload.generatedAt;
    state.activeId = state.cases[0]?.id || null;
    el('dataSource').textContent = state.generatedAt
      ? `${state.sourceLabel} / ${dateTime(state.generatedAt)}`
      : state.sourceLabel;
    renderQueueStats();
    renderCaseList();
    if (state.activeId) selectCase(state.activeId);
  } catch (error) {
    el('caseTitle').textContent = 'Could not load cases';
    el('caseSubtitle').textContent = `${error.message}. Serve this folder from the server root so the JSON file can be fetched.`;
    el('dataSource').textContent = 'Unavailable';
  }
};

document.querySelectorAll('.filter-tab').forEach((button) => {
  button.addEventListener('click', () => {
    state.filter = button.dataset.filter;
    document.querySelectorAll('.filter-tab').forEach((item) => item.classList.remove('active'));
    button.classList.add('active');
    refreshQueue({ autoSelect: true });
  });
});

el('caseSearch').addEventListener('input', (event) => {
  state.query = event.target.value;
  refreshQueue({ autoSelect: true });
});

el('copyPromptButton').addEventListener('click', async () => {
  if (!state.activePrompt) return;
  try {
    await navigator.clipboard.writeText(state.activePrompt);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = state.activePrompt;
    textarea.setAttribute('readonly', '');
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }
  el('copyPromptButton').classList.add('copied');
  el('copyPromptButton').textContent = 'Copied';
  window.setTimeout(() => {
    el('copyPromptButton').classList.remove('copied');
    el('copyPromptButton').textContent = 'Copy prompt';
  }, 1200);
});

init();
