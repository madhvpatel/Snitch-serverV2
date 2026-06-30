const API_BASE_URL = "https://saige-unemotive-su.ngrok-free.dev";
const CASES_ENDPOINT = `${API_BASE_URL}/api/authority-prototype/cases`;

const fallbackCases = [
  {
    id: "5c5fe232-6167-488b-b0af-3cc8a3c7c544",
    quickId: "SN-B7037C",
    reference: "REP-B7037C",
    captureTime: "2026-06-16 13:25",
    venueClaim: "Bean Theory Coffee",
    songState: "Identified",
    integrity: "Passed",
    venueConfidence: "Partial",
    sourceRisk: "Venue PA likely",
    reviewStatus: "Reviewable",
    exportReadiness: "Blocked",
    blocker: "Ownership, Merchant, License",
    priority: "Medium",
    filterTags: ["reviewable", "blocked"],
    title: "Case SN-B7037C",
    status: "Reviewable, Not Export-Ready",
    captureType: "Native Build",
    processingStage: "Full",
    oneLine: "This capture passed integrity checks, identified a song, and supports the declared coffee shop setting; export is blocked by unresolved ownership, merchant, and license checks.",
    findings: [
      "This capture passed integrity checks.",
      "The song was identified.",
      "Advanced AI found signs of venue PA playback.",
      "Visual evidence supports a coffee shop setting.",
      "The declared venue is supported, but there is nearby-venue ambiguity.",
      "The case is reviewable.",
      "It is not export-ready because ownership, merchant, and license checks are unresolved."
    ],
    decision: {
      title: "Reviewable, not export-ready",
      copy: "Treat this as a reviewable venue playback case. The custodian can inspect the evidence, but enforcement export must wait for ownership, merchant, and license resolution.",
      current: "Reviewable",
      export: "Blocked"
    },
    trustBadges: [
      ["pass", "Capture passed integrity checks"],
      ["pass", "Song identified"],
      ["pass", "Visual evidence supports coffee shop setting"],
      ["pass", "Advanced AI found signs of venue PA playback"],
      ["warn", "Declared venue supported with nearby-venue ambiguity"],
      ["warn", "Ownership unresolved"],
      ["warn", "Merchant unresolved"],
      ["warn", "License unresolved"]
    ],
    observed: [
      "Captured media and peak frames are available.",
      "Coffee shop interior and mounted speaker are visible.",
      "Recognition audio is available.",
      "Capture completed full processing."
    ],
    declared: [
      "Declared venue: Bean Theory Coffee.",
      "Declared context: public cafe / restaurant.",
      "Declared music control: venue-controlled music."
    ],
    machine: [
      "Song identified: Signed Sealed Delivered I'm Yours by Stevie Wonder.",
      "Source classification: signs of venue PA playback.",
      "Visual classification: coffee shop setting supported.",
      "Venue resolution: declared venue supported with nearby-venue ambiguity."
    ],
    gaps: [
      "Ownership check unresolved.",
      "Merchant mapping unresolved.",
      "License check unresolved."
    ],
    timeline: [
      ["13:25:30", "Capture submitted from native flow"],
      ["13:25:39", "Song identified"],
      ["16:35:10", "Evidence frames extracted"],
      ["16:35:21", "Venue review confirmed selected venue with nearby ambiguity"],
      ["16:35:27", "Phase 2 AI analysis complete"],
      ["16:35:28", "Case marked reviewable, not export-ready"]
    ],
    layers: [
      {
        title: "Layer 1 · Integrity",
        status: "Passed",
        rows: [
          ["Device signature", "Verified"],
          ["Session nonce", "Verified"],
          ["Media hash", "Verified"],
          ["GPS track hash", "Verified"],
          ["Execution environment", "Native build"],
          ["Replay risk", "None detected"]
        ]
      },
      {
        title: "Layer 2 · Media",
        status: "Song identified",
        rows: [
          ["Song identified", "Yes"],
          ["Track", "Signed Sealed Delivered I'm Yours"],
          ["Artist", "Stevie Wonder"],
          ["Recognition source", "ACRCloud"],
          ["Audio quality", "Usable"],
          ["Demucs used", "Yes"]
        ],
        note: "Song identified ≠ venue infringement proven."
      },
      {
        title: "Layer 3 · Venue claim",
        status: "Supported with ambiguity",
        rows: [
          ["Selected venue", "Bean Theory Coffee"],
          ["Venue committed", "true"],
          ["Venue source", "Google Places"],
          ["Nearby-venue ambiguity", "Present"],
          ["Analyst meaning", "Declared venue is supported, but surrounding venues remain close enough to review."]
        ]
      },
      {
        title: "Layer 4 · Location + network",
        status: "Captured",
        rows: [
          ["GPS", "Signed"],
          ["WiFi", "Captured"],
          ["BLE", "Captured where available"],
          ["Corroboration result", "Supports review, not final export"]
        ]
      },
      {
        title: "Layer 5 · Visual evidence",
        status: "Supports setting",
        rows: [
          ["Frames available", "Yes"],
          ["Venue interior detected", "Yes"],
          ["Speaker visible", "Yes"],
          ["Private/home cues", "No"],
          ["OCR/signage", "Coffee shop context"]
        ]
      },
      {
        title: "Layer 6 · Source classification",
        status: "Venue PA likely",
        rows: [
          ["Venue PA likelihood", "Medium / High"],
          ["Personal device risk", "Low / Medium"],
          ["Room signal", "Available"],
          ["Close-source artifact", "Not dominant"],
          ["Model status", "Completed"]
        ]
      }
    ],
    blockers: [
      ["Ownership unresolved", "Rights database", "Match track to rights owner"],
      ["Merchant unresolved", "Merchant mapping system", "Link venue to legal merchant"],
      ["License unresolved", "Licensing authority", "Check license status on capture date"]
    ],
    actions: [
      ["Approve as Reviewable", true, "Evidence is sufficient for custodian review."],
      ["Resolve Merchant", true, "Needed before export."],
      ["Run License Check", true, "Needed before export."],
      ["Export Case", false, "Disabled: ownership, merchant, and license unresolved."],
      ["Reject Case", true, "Available if the custodian finds evidence insufficient."]
    ],
    visual: {
      title: "Coffee shop setting supported",
      state: "Frames available",
      frames: [
        {
          src: "../data/assets/video-frame/7529d87d-6583-4fd1-8935-823fd3de633e.jpg",
          label: "2.92s",
          detail: "Mounted speaker"
        },
        {
          src: "../data/assets/video-frame/aa2ac424-7635-44dc-86bd-6d4e74e571cf.jpg",
          label: "5.32s",
          detail: "Speaker and seating"
        },
        {
          src: "../data/assets/video-frame/813781bd-bd74-492a-a850-1d8a84a41f04.jpg",
          label: "10.00s",
          detail: "Cafe context"
        }
      ]
    },
    audio: {
      src: "../data/assets/derived-audio/2b089f4d-c76d-45e9-8997-e0bbb88f86f6.wav",
      summary: "Recognition audio is available. The song was identified, but the portal keeps song recognition separate from venue infringement proof."
    }
  },
  {
    id: "c50ab95b-7b9f-4761-a94c-e57e5ba3ee1a",
    quickId: "SN-2DEB9F",
    reference: "REP-2DEB9F",
    captureTime: "2026-06-16 11:04",
    venueClaim: "Third Place Brew",
    songState: "Identified",
    integrity: "Passed",
    venueConfidence: "Weak",
    sourceRisk: "Personal device risk",
    reviewStatus: "Needs Review",
    exportReadiness: "Blocked",
    blocker: "Venue, Ownership, Merchant, License",
    priority: "High",
    filterTags: ["needs-review", "blocked"],
    title: "Case SN-2DEB9F",
    status: "Needs Review, Not Export-Ready",
    captureType: "Native Build",
    processingStage: "Full",
    oneLine: "This capture identified a song and collected evidence, but venue attribution is weak because signage points toward a nearby venue.",
    findings: [
      "This capture passed integrity checks.",
      "The song was identified.",
      "Advanced AI found personal-device risk.",
      "Visual evidence supports a cafe-like setting but not installed playback.",
      "The declared venue is weak because nearby-venue ambiguity remains unresolved.",
      "The case needs review.",
      "It is not export-ready because venue, ownership, merchant, and license checks are unresolved."
    ],
    decision: {
      title: "Needs venue adjudication",
      copy: "Treat this as reviewable evidence with venue ambiguity. Do not export until venue, ownership, merchant, and license blockers are resolved.",
      current: "Needs Review",
      export: "Blocked"
    },
    trustBadges: [
      ["pass", "Capture passed integrity checks"],
      ["pass", "Song identified"],
      ["warn", "Venue claim weak"],
      ["warn", "No installed playback source visible"],
      ["warn", "Nearby venue ambiguity"],
      ["warn", "Ownership unresolved"],
      ["warn", "Merchant unresolved"],
      ["warn", "License unresolved"]
    ],
    observed: [
      "Cafe-like frames are available.",
      "People, laptop, table, and drinks are visible.",
      "Recognition audio is available.",
      "No clear installed PA speaker is visible."
    ],
    declared: [
      "Declared venue: Third Place Brew.",
      "Declared context: public cafe / restaurant.",
      "Declared music control: venue-controlled music."
    ],
    machine: [
      "Song identified: Wish You Were Here by Pink Floyd.",
      "Source classification: small venue speaker with personal-device risk.",
      "Visual classification: inconclusive playback cues.",
      "Venue resolution: system recommends Bean Theory Coffee."
    ],
    gaps: [
      "Venue adjudication unresolved.",
      "Ownership check unresolved.",
      "Merchant mapping unresolved.",
      "License check unresolved."
    ],
    timeline: [
      ["11:03:45", "Capture submitted"],
      ["11:04:10", "Song identified"],
      ["12:17:18", "Evidence frames extracted"],
      ["12:17:27", "Venue resolution review found mismatch"],
      ["12:17:30", "Case marked needs review, not export-ready"]
    ],
    layers: [
      {
        title: "Layer 1 · Integrity",
        status: "Passed",
        rows: [
          ["Device signature", "Verified"],
          ["Session nonce", "Verified"],
          ["Media hash", "Verified"],
          ["Execution environment", "Native build"],
          ["Replay risk", "No strong signal"]
        ]
      },
      {
        title: "Layer 2 · Media",
        status: "Song identified",
        rows: [
          ["Song identified", "Yes"],
          ["Track", "Wish You Were Here (2011 Remaster)"],
          ["Artist", "Pink Floyd"],
          ["Recognition source", "ACRCloud"],
          ["Audio quality", "Usable"],
          ["Demucs used", "Final run unavailable"]
        ],
        note: "Song identified ≠ venue infringement proven."
      },
      {
        title: "Layer 3 · Venue claim",
        status: "Weak",
        rows: [
          ["Selected venue", "Third Place Brew"],
          ["Venue committed", "true"],
          ["System recommendation", "Bean Theory Coffee"],
          ["Analyst meaning", "Selected venue needs confirmation or correction."]
        ]
      },
      {
        title: "Layer 4 · Location + network",
        status: "Captured, not decisive",
        rows: [
          ["GPS", "Captured"],
          ["WiFi", "Connected"],
          ["Corroboration result", "Not enough to resolve nearby venue ambiguity"]
        ]
      },
      {
        title: "Layer 5 · Visual evidence",
        status: "Inconclusive playback",
        rows: [
          ["Frames available", "Yes"],
          ["Venue interior detected", "Yes"],
          ["Speaker visible", "No"],
          ["OCR/signage", "Supports nearby venue ambiguity"]
        ]
      },
      {
        title: "Layer 6 · Source classification",
        status: "Personal device risk",
        rows: [
          ["Venue PA likelihood", "Medium"],
          ["Personal device risk", "Medium"],
          ["Close-source artifact", "Possible"],
          ["Model status", "Completed"]
        ]
      }
    ],
    blockers: [
      ["Venue unresolved", "Analyst", "Confirm venue, change venue, or reject claim"],
      ["Ownership unresolved", "Rights database", "Match track to rights owner"],
      ["Merchant unresolved", "Merchant mapping system", "Link venue to legal merchant"],
      ["License unresolved", "Licensing authority", "Check license status on capture date"]
    ],
    actions: [
      ["Resolve Venue", true, "Required before export."],
      ["Mark as Personal Device Risk", true, "Available based on source ambiguity."],
      ["Request More Evidence", true, "Ask for new capture with stronger venue context."],
      ["Export Case", false, "Disabled: venue, ownership, merchant, and license unresolved."],
      ["Reject Case", true, "Available if venue evidence is insufficient."]
    ],
    visual: {
      title: "Cafe setting, playback inconclusive",
      state: "Venue ambiguity",
      frames: [
        {
          src: "../data/assets/video-frame/4c026265-e5f4-4167-a7ab-74a3f6a319a8.jpg",
          label: "0.88s",
          detail: "Table scene"
        },
        {
          src: "../data/assets/video-frame/14e52852-3735-46b4-ad5e-a74888cb0cff.jpg",
          label: "3.28s",
          detail: "People and laptop"
        },
        {
          src: "../data/assets/video-frame/a8adbf0c-3679-4cdf-a274-12d363cac294.jpg",
          label: "14.68s",
          detail: "Cafe interior"
        }
      ]
    },
    audio: {
      src: "../data/assets/derived-audio/28a4bc75-13f0-41c9-9b91-dd2ebccfcb3a.wav",
      summary: "Recognition audio is available. The source analysis supports review, but venue proof remains unresolved."
    }
  }
];

const fallbackById = new Map(fallbackCases.map((item) => [item.id, item]));
let cases = fallbackCases.map((item) => JSON.parse(JSON.stringify(item)));

const state = {
  activeId: cases[0].id,
  activeFrame: 0,
  filter: "all",
  query: ""
};

const $ = (selector) => document.querySelector(selector);
const els = {
  dataSource: $("#data-source-status"),
  search: $("#case-search"),
  filters: [...document.querySelectorAll(".filter-button")],
  triageBody: $("#triage-body"),
  title: $("#case-title"),
  status: $("#case-status"),
  exportStatus: $("#case-export"),
  captureType: $("#capture-type"),
  processingStage: $("#processing-stage"),
  integrityState: $("#integrity-state"),
  oneLine: $("#one-line-narrative"),
  findingList: $("#finding-list"),
  trustBadges: $("#trust-badges"),
  observedList: $("#observed-list"),
  declaredList: $("#declared-list"),
  machineList: $("#machine-list"),
  gapsList: $("#gaps-list"),
  timeline: $("#timeline"),
  layerStack: $("#layer-stack"),
  visualTitle: $("#visual-title"),
  visualState: $("#visual-state"),
  heroFrame: $("#hero-frame"),
  heroCaption: $("#hero-caption"),
  frameRail: $("#frame-rail"),
  decisionTitle: $("#decision-title"),
  decisionCopy: $("#decision-copy"),
  currentDecision: $("#current-decision"),
  exportDecision: $("#export-decision"),
  blockerBody: $("#blocker-body"),
  actionList: $("#action-list"),
  audioSummary: $("#audio-summary"),
  audio: $("#case-audio"),
  toast: $("#toast")
};

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
}[char]));

const compact = (items) => items.filter((item) => item !== undefined && item !== null && String(item).trim() !== "");
const uniq = (items) => [...new Set(compact(items))];
const titleCase = (value) => String(value || "")
  .split(/[_\s-]+/)
  .filter(Boolean)
  .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
  .join(" ");

function setDataSourceStatus(text, state = "loading") {
  els.dataSource.textContent = text;
  els.dataSource.dataset.state = state;
}

function absoluteMediaUrl(url) {
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("/media/")) return `/data/assets/${url.slice("/media/".length)}`;
  if (url.startsWith("/")) return `${API_BASE_URL}${url}`;
  return url;
}

function formatTimestamp(value) {
  if (!value) return "Unknown";
  const normalized = String(value);
  if (/^\d{4}-\d{2}-\d{2}T/.test(normalized)) {
    return `${normalized.slice(0, 10)} ${normalized.slice(11, 16)} UTC`;
  }
  return normalized;
}

function quickIdFor(item) {
  return fallbackById.get(item.id)?.quickId || `SN-${String(item.id || "CASE").slice(0, 6).toUpperCase()}`;
}

function fieldStatus(resolution) {
  if (!resolution) return "Missing";
  return titleCase(resolution.status || "missing");
}

function sourceRiskFor(liveCase) {
  const sourceClass = liveCase.analysis?.source_analysis?.sourceClass || "";
  const sourceLabel = liveCase.analysis?.source_analysis?.operationalLabel || "";
  if (/pa_system|venue pa/i.test(`${sourceClass} ${sourceLabel}`)) return "Venue PA likely";
  if (/small|personal|close|device/i.test(`${sourceClass} ${sourceLabel}`)) return "Personal device risk";
  if (/inconclusive|unknown/i.test(`${sourceClass} ${sourceLabel}`)) return "Source Unknown";
  return sourceLabel || "Source Unknown";
}

function venueConfidenceFor(liveCase) {
  const venueNarrative = (liveCase.contract?.narrative || []).find((entry) => entry.id === "venue");
  if (liveCase.contract?.venue_delta?.flagged || venueNarrative?.tone === "red") return "Weak";
  if (/ambiguity|nearby/i.test(venueNarrative?.text || "")) return "Partial";
  if (liveCase.contract?.resolutions?.venue?.status === "resolved") return "Strong";
  return "Missing";
}

function exportReadinessFor(liveCase) {
  const missing = liveCase.contract?.crm_readiness?.missing_resolution_fields || [];
  const license = liveCase.contract?.license_verdict?.status || "not_assessed";
  return missing.length || license !== "licensed" ? "Blocked" : "Ready";
}

function reviewStatusFor(liveCase, venueConfidence, sourceRisk) {
  if (liveCase.contract?.venue_delta?.flagged || venueConfidence === "Weak" || /personal|unknown/i.test(sourceRisk)) {
    return "Needs Review";
  }
  return "Reviewable";
}

function blockerRowsFor(liveCase, exportReadiness) {
  const rows = [];
  const resolutions = liveCase.contract?.resolutions || {};
  if (liveCase.contract?.venue_delta?.flagged || venueConfidenceFor(liveCase) === "Weak") {
    rows.push(["Venue unresolved", "Analyst", "Confirm venue, change venue, or reject claim"]);
  }
  if (resolutions.matched_track?.status !== "resolved" || resolutions.rights_owner?.status !== "resolved") {
    rows.push(["Ownership unresolved", "Rights database", "Match track to rights owner"]);
  }
  if (resolutions.merchant?.status !== "resolved") {
    rows.push(["Merchant unresolved", "Merchant mapping system", "Link venue to legal merchant"]);
  }
  if (liveCase.contract?.license_verdict?.status !== "licensed") {
    rows.push(["License unresolved", "Licensing authority", "Check license status on capture date"]);
  }
  return rows.length ? rows : [[exportReadiness === "Ready" ? "None" : "Review required", "Custodian", "Confirm export readiness"]];
}

function blockerSummary(rows) {
  const labels = rows
    .map(([label]) => label.replace(/\s+unresolved$/i, "").replace(/^None$/i, ""))
    .filter(Boolean);
  return labels.length ? labels.join(", ") : "None";
}

function findingTextFor(liveCase) {
  if (liveCase.id === "5c5fe232-6167-488b-b0af-3cc8a3c7c544") {
    return [
      "This capture passed integrity checks.",
      "The song was identified.",
      "Advanced AI found signs of venue PA playback.",
      "Visual evidence supports a coffee shop setting.",
      "The declared venue is supported, but there is nearby-venue ambiguity.",
      "The case is reviewable.",
      "It is not export-ready because ownership, merchant, and license checks are unresolved."
    ];
  }
  const narrative = (liveCase.contract?.narrative || [])
    .filter((entry) => entry.id !== "network")
    .map((entry) => entry.text);
  return narrative.length ? narrative : (fallbackById.get(liveCase.id)?.findings || ["This case is reviewable, but export readiness is unresolved."]);
}

function frameListFor(liveCase, fallback) {
  const urls = liveCase.absoluteProof?.venueImages || [];
  const sourceFrames = urls.length ? urls.map((src, index) => ({
    src: absoluteMediaUrl(src),
    label: `Frame ${index + 1}`,
    detail: liveCase.analysis?.visual_analysis?.frameObservations?.[index]?.observation || fallback?.visual?.frames?.[index]?.detail || "Evidence frame"
  })) : fallback?.visual?.frames || [];
  return sourceFrames.length ? sourceFrames : [{
    src: "",
    label: "No frame",
    detail: "No visual evidence available"
  }];
}

function audioFor(liveCase, fallback) {
  const artifacts = liveCase.audioDeconstruction?.artifacts || liveCase.analysis?.audio_deconstruction?.artifacts || [];
  const raw = artifacts.find((asset) => asset.stem === "raw") || artifacts[0];
  return absoluteMediaUrl(raw?.url) || fallback?.audio?.src || "";
}

function timelineFor(liveCase, fallback) {
  const custody = liveCase.chainOfCustody || [];
  if (custody.length) {
    return custody.map((entry) => [
      formatTimestamp(entry.timestamp).replace(/^(\d{4}-\d{2}-\d{2}) /, ""),
      entry.event || entry.action || "Evidence event"
    ]);
  }
  return fallback?.timeline || [];
}

function listFromNarrative(liveCase, ids) {
  const wanted = new Set(ids);
  return (liveCase.contract?.narrative || [])
    .filter((entry) => wanted.has(entry.id))
    .map((entry) => entry.text);
}

function adaptLiveCase(liveCase) {
  const fallback = fallbackById.get(liveCase.id) || {};
  const cloned = JSON.parse(JSON.stringify(fallback));
  const song = liveCase.songAssessment || {};
  const artist = (song.artists || []).join(", ") || "Unknown Artist";
  const sourceRisk = sourceRiskFor(liveCase);
  const venueConfidence = venueConfidenceFor(liveCase);
  const reviewStatus = reviewStatusFor(liveCase, venueConfidence, sourceRisk);
  const exportReadiness = exportReadinessFor(liveCase);
  const blockers = blockerRowsFor(liveCase, exportReadiness);
  const findings = findingTextFor(liveCase);
  const frameObservations = liveCase.analysis?.visual_analysis?.frameObservations || [];
  const radio = liveCase.analysis?.radio_context || {};
  const wifi = radio.end?.wifi || radio.start?.wifi || {};
  const bluetooth = radio.end?.bluetooth || radio.start?.bluetooth || {};
  const sourceAnalysis = liveCase.analysis?.source_analysis || {};
  const visualAnalysis = liveCase.analysis?.visual_analysis || {};
  const resolutions = liveCase.contract?.resolutions || {};
  const licenseStatus = liveCase.contract?.license_verdict?.status || "not_assessed";
  const captureType = titleCase(wifi.executionEnvironment || bluetooth.executionEnvironment || "verified capture");
  const quickId = quickIdFor(liveCase);

  return {
    ...cloned,
    id: liveCase.id,
    quickId,
    reference: cloned.reference || liveCase.id,
    captureTime: formatTimestamp(liveCase.timestamp),
    venueClaim: liveCase.location?.name || "Unverified location",
    songState: song.title && song.title !== "Unknown Track" ? "Identified" : "No match",
    integrity: liveCase.trustGates?.mediaHashKey && liveCase.trustGates?.payloadSignature ? "Passed" : "Partial",
    venueConfidence,
    sourceRisk,
    reviewStatus,
    exportReadiness,
    blocker: blockerSummary(blockers),
    priority: reviewStatus === "Needs Review" ? "High" : "Medium",
    filterTags: uniq([reviewStatus === "Needs Review" ? "needs-review" : "reviewable", exportReadiness === "Blocked" ? "blocked" : "ready"]),
    title: `Case ${quickId}`,
    status: `${reviewStatus}, ${exportReadiness === "Blocked" ? "Not Export-Ready" : "Export-Ready"}`,
    captureType,
    processingStage: titleCase(liveCase.contract?.processing_stage || liveCase.analysis?.processing_stage || "quick_id"),
    oneLine: findings.join(" "),
    findings,
    decision: {
      title: `${reviewStatus}, ${exportReadiness === "Blocked" ? "not export-ready" : "export-ready"}`,
      copy: exportReadiness === "Blocked"
        ? `Custodians can review this case, but export must wait for ${blockerSummary(blockers).toLowerCase()} resolution.`
        : "Custodians can export this case once final review is recorded.",
      current: reviewStatus,
      export: exportReadiness
    },
    trustBadges: [
      ...findings.slice(0, 6).map((text) => [/(not export|ambiguity|disputed|could not|risk|weak)/i.test(text) ? "warn" : "pass", text]),
      ...blockers.map(([label]) => ["warn", label])
    ],
    observed: uniq([
      liveCase.videoProofUrl ? "Captured media is available." : "Captured media URL is not available.",
      frameListFor(liveCase, cloned).some((frame) => frame.src) ? "Visual evidence frames are available." : "No visual evidence frames are available.",
      wifi.status ? `WiFi evidence: ${titleCase(wifi.status)}.` : "WiFi evidence status is not available.",
      bluetooth.status ? `BLE evidence: ${titleCase(bluetooth.status)}${Number.isFinite(bluetooth.deviceCount) ? ` (${bluetooth.deviceCount} devices)` : ""}.` : "BLE evidence status is not available."
    ]),
    declared: uniq([
      `Declared venue: ${liveCase.location?.name || "Unverified location"}.`,
      liveCase.contract?.space_class ? `Declared space class: ${titleCase(liveCase.contract.space_class)}.` : "",
      liveCase.evidenceVaults?.[0]?.notes ? `Custodian note: ${liveCase.evidenceVaults[0].notes}` : ""
    ]),
    machine: uniq([
      song.title ? `Song identified: ${song.title} by ${artist}.` : "Song was not identified.",
      sourceAnalysis.operationalLabel ? `Source classification: ${sourceAnalysis.operationalLabel}.` : "",
      visualAnalysis.summary ? `Visual classification: ${visualAnalysis.summary}` : "",
      liveCase.contract?.venue_delta?.note ? `Venue resolution: ${liveCase.contract.venue_delta.note}` : listFromNarrative(liveCase, ["venue"])[0]
    ]),
    gaps: uniq(blockers.map(([label, owner, action]) => `${label}. Owner: ${owner}. Next action: ${action}.`)),
    timeline: timelineFor(liveCase, cloned),
    layers: [
      {
        title: "Layer 1 · Integrity",
        status: liveCase.trustGates?.mediaHashKey && liveCase.trustGates?.payloadSignature ? "Passed" : "Partial",
        rows: [
          ["Device signature", liveCase.trustGates?.payloadSignature ? "Verified" : "Missing"],
          ["Media hash", liveCase.trustGates?.mediaHashKey ? "Verified" : "Missing"],
          ["GPS track hash", liveCase.trustGates?.gpsTrackSigned ? "Verified" : "Not signed"],
          ["Venue committed", liveCase.trustGates?.venueCommitted ? "true" : "false"],
          ["Execution environment", captureType],
          ["Replay risk", liveCase.analysis?.application_assessment?.replayRisk ?? "Not scored"]
        ]
      },
      {
        title: "Layer 2 · Media",
        status: song.title ? "Song identified" : "No match",
        rows: [
          ["Song identified", song.title ? "Yes" : "No"],
          ["Track", song.title || "Unknown Track"],
          ["Artist", artist],
          ["Recognition source", "ACRCloud"],
          ["Rights association", song.rightsAssociation || "Pending analyst review"],
          ["Matched-track resolution", fieldStatus(resolutions.matched_track)]
        ],
        note: "Song identified ≠ venue infringement proven."
      },
      {
        title: "Layer 3 · Venue claim",
        status: venueConfidence,
        rows: [
          ["Selected venue", liveCase.location?.name || "Unverified location"],
          ["Venue resolution", fieldStatus(resolutions.venue)],
          ["Nearby-venue ambiguity", liveCase.contract?.venue_delta?.flagged ? "Present" : /ambiguity/i.test(listFromNarrative(liveCase, ["venue"])[0] || "") ? "Present" : "Not flagged"],
          ["System recommendation", liveCase.contract?.venue_delta?.systemRecommendedVenue || "No alternate recommendation"],
          ["Analyst meaning", listFromNarrative(liveCase, ["venue"])[0] || "Venue requires review."]
        ]
      },
      {
        title: "Layer 4 · Location + network",
        status: wifi.status || bluetooth.status ? "Captured" : "Not available",
        rows: [
          ["GPS", liveCase.trustGates?.geofencingContinuity ? "Captured" : "Not continuous"],
          ["WiFi", wifi.status ? titleCase(wifi.status) : "Missing"],
          ["WiFi SSID", wifi.ssid || "Not available"],
          ["BLE", bluetooth.status ? titleCase(bluetooth.status) : "Missing"],
          ["BLE devices", Number.isFinite(bluetooth.deviceCount) ? String(bluetooth.deviceCount) : "Not available"],
          ["Corroboration result", listFromNarrative(liveCase, ["network"])[0] || "Not decisive"]
        ]
      },
      {
        title: "Layer 5 · Visual evidence",
        status: visualAnalysis.playbackContext ? titleCase(visualAnalysis.playbackContext) : cloned.visual?.state || "Frames available",
        rows: [
          ["Frames available", frameListFor(liveCase, cloned).some((frame) => frame.src) ? "Yes" : "No"],
          ["Playback context", visualAnalysis.playbackContext ? titleCase(visualAnalysis.playbackContext) : "Not assessed"],
          ["Visible equipment", visualAnalysis.visibleEquipment?.length ? visualAnalysis.visibleEquipment.join(", ") : "None listed"],
          ["OCR/signage", visualAnalysis.signageOcr?.detectedSignageText || "No text detected"],
          ["Summary", visualAnalysis.summary || "No visual summary available"]
        ]
      },
      {
        title: "Layer 6 · Source classification",
        status: sourceRisk,
        rows: [
          ["Operational label", sourceAnalysis.operationalLabel || "Unknown"],
          ["Source class", titleCase(sourceAnalysis.sourceClass || "unknown")],
          ["Venue playback supported", sourceAnalysis.supportsVenuePlayback ? "Yes" : "No"],
          ["Model confidence", sourceAnalysis.confidence ?? "Not available"],
          ["Model status", liveCase.contract?.processing_stage === "full" ? "Completed" : "Pending"]
        ]
      }
    ],
    blockers,
    actions: [
      [reviewStatus === "Needs Review" ? "Approve as Reviewable" : "Keep as Reviewable", true, "Records custodian review state."],
      ...(liveCase.contract?.venue_delta?.flagged ? [["Resolve Venue", true, "Required before export."]] : []),
      ["Resolve Merchant", true, "Needed before export."],
      ["Run License Check", true, "Needed before export."],
      ["Export Case", exportReadiness === "Ready", exportReadiness === "Ready" ? "Ready after final custodian sign-off." : `Disabled: ${blockerSummary(blockers).toLowerCase()} unresolved.`],
      ["Reject Case", true, "Available if custodian finds evidence insufficient."]
    ],
    visual: {
      title: visualAnalysis.playbackContext ? titleCase(visualAnalysis.playbackContext) : cloned.visual?.title || "Visual evidence",
      state: frameListFor(liveCase, cloned).some((frame) => frame.src) ? "Frames available" : "No frames",
      frames: frameListFor(liveCase, cloned)
    },
    audio: {
      src: audioFor(liveCase, cloned),
      summary: liveCase.audioDeconstruction?.summary || liveCase.analysis?.audio_deconstruction?.summary || cloned.audio?.summary || "Recognition audio status is unavailable."
    }
  };
}

async function loadLiveCases() {
  setDataSourceStatus("Connecting to live server", "loading");
  try {
    const response = await fetch(CASES_ENDPOINT, {
      cache: "no-store",
      headers: { "ngrok-skip-browser-warning": "true" }
    });
    if (!response.ok) {
      throw new Error(`Live server returned ${response.status}`);
    }
    const payload = await response.json();
    const liveCases = (payload.cases || [])
      .map(adaptLiveCase);
    if (!liveCases.length) {
      throw new Error("Live server did not return any cases");
    }
    cases = liveCases;
    if (!cases.some((item) => item.id === state.activeId)) {
      state.activeId = cases[0].id;
      state.activeFrame = 0;
    }
    render();
    setDataSourceStatus(`Live server · ${liveCases.length} cases · ${formatTimestamp(payload.generatedAt)}`, "live");
  } catch (error) {
    cases = fallbackCases.map((item) => JSON.parse(JSON.stringify(item)));
    render();
    setDataSourceStatus("Live server unavailable · showing local fallback", "fallback");
    showToast(error.message || "Live server unavailable");
  }
}

function activeCase() {
  return cases.find((item) => item.id === state.activeId) || cases[0];
}

function matchesFilter(item) {
  return state.filter === "all" || item.filterTags.includes(state.filter);
}

function matchesQuery(item) {
  if (!state.query.trim()) return true;
  const haystack = [
    item.id,
    item.quickId,
    item.reference,
    item.venueClaim,
    item.songState,
    item.blocker,
    item.priority,
    item.reviewStatus,
    item.exportReadiness,
    item.observed,
    item.declared,
    item.machine,
    item.gaps,
    item.findings
  ].join(" ").toLowerCase();
  return haystack.includes(state.query.trim().toLowerCase());
}

function visibleCases() {
  return cases.filter((item) => matchesFilter(item) && matchesQuery(item));
}

function fillList(node, items) {
  node.replaceChildren(...items.map((text) => {
    const li = document.createElement("li");
    li.textContent = text;
    return li;
  }));
}

function pill(text, variant) {
  return `<span class="pill pill--${variant}">${escapeHtml(text)}</span>`;
}

function statusVariant(value) {
  if (/blocked|not export|weak|risk|missing|unresolved|needs|partial/i.test(value)) return "warn";
  if (/passed|ready|reviewable|identified|strong|venue pa/i.test(value)) return "pass";
  return "neutral";
}

function renderQueue() {
  const rows = visibleCases();
  els.triageBody.replaceChildren(...rows.map((item) => {
    const tr = document.createElement("tr");
    tr.className = item.id === state.activeId ? "is-active" : "";
    tr.tabIndex = 0;
    tr.innerHTML = `
      <td><strong>${escapeHtml(item.quickId)}</strong><span>${escapeHtml(item.reference)}</span></td>
      <td>${escapeHtml(item.captureTime)}</td>
      <td>${escapeHtml(item.venueClaim)}</td>
      <td>${escapeHtml(item.songState)}</td>
      <td>${pill(item.integrity, statusVariant(item.integrity))}</td>
      <td>${pill(item.venueConfidence, statusVariant(item.venueConfidence))}</td>
      <td>${pill(item.sourceRisk, statusVariant(item.sourceRisk))}</td>
      <td>${pill(item.reviewStatus, statusVariant(item.reviewStatus))}</td>
      <td>${pill(item.exportReadiness, "warn")}</td>
      <td>${escapeHtml(item.blocker)}</td>
      <td>${pill(item.priority, item.priority === "High" ? "warn" : "neutral")}</td>
    `;
    tr.addEventListener("click", () => {
      state.activeId = item.id;
      state.activeFrame = 0;
      render();
    });
    tr.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        state.activeId = item.id;
        state.activeFrame = 0;
        render();
      }
    });
    return tr;
  }));

  if (!rows.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="11" class="empty-state">No cases match this triage view.</td>`;
    els.triageBody.append(tr);
  }
}

function renderTrustBadges(item) {
  els.trustBadges.replaceChildren(...item.trustBadges.map(([type, label]) => {
    const badge = document.createElement("span");
    badge.className = `trust-badge trust-badge--${type}`;
    badge.textContent = label;
    return badge;
  }));
}

function renderTimeline(item) {
  els.timeline.replaceChildren(...item.timeline.map(([time, text]) => {
    const li = document.createElement("li");
    li.innerHTML = `<span></span><div><strong></strong><p></p></div>`;
    li.querySelector("strong").textContent = time;
    li.querySelector("p").textContent = text;
    return li;
  }));
}

function renderLayers(item) {
  els.layerStack.replaceChildren(...item.layers.map((layer) => {
    const section = document.createElement("article");
    section.className = "evidence-layer";
    section.innerHTML = `
      <header>
        <h3></h3>
        <span class="soft-label"></span>
      </header>
      <dl></dl>
    `;
    section.querySelector("h3").textContent = layer.title;
    section.querySelector(".soft-label").textContent = layer.status;
    const dl = section.querySelector("dl");
    dl.replaceChildren(...layer.rows.flatMap(([key, value]) => {
      const dt = document.createElement("dt");
      dt.textContent = key;
      const dd = document.createElement("dd");
      dd.textContent = value;
      return [dt, dd];
    }));
    if (layer.note) {
      const note = document.createElement("p");
      note.className = "rule-copy";
      note.textContent = layer.note;
      section.append(note);
    }
    return section;
  }));
}

function renderFrames(item) {
  const frames = item.visual.frames;
  const frame = frames[state.activeFrame] || frames[0];
  const hasFrame = Boolean(frame?.src);
  const heroFigure = els.heroFrame.closest(".hero-frame");
  heroFigure.classList.toggle("is-empty", !hasFrame);
  els.visualTitle.textContent = item.visual.title;
  els.visualState.textContent = item.visual.state;
  if (hasFrame) {
    els.heroFrame.onerror = () => {
      heroFigure.classList.add("is-empty");
      els.heroFrame.removeAttribute("src");
      els.heroFrame.alt = "";
      els.heroCaption.textContent = "No visual frame is available for this case.";
    };
    els.heroFrame.src = frame.src;
    els.heroFrame.alt = `${item.quickId} evidence frame showing ${frame.detail}`;
  } else {
    els.heroFrame.onerror = null;
    els.heroFrame.removeAttribute("src");
    els.heroFrame.alt = "";
  }
  els.heroCaption.textContent = hasFrame ? `${frame.label} · ${frame.detail}` : "No visual frame is available for this case.";
  els.frameRail.replaceChildren(...frames.map((thumb, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `frame-thumb${index === state.activeFrame ? " is-active" : ""}`;
    button.innerHTML = `<img alt=""><span></span>`;
    const thumbImage = button.querySelector("img");
    if (thumb.src) {
      thumbImage.onerror = () => {
        button.classList.add("is-empty");
        thumbImage.removeAttribute("src");
      };
      thumbImage.src = thumb.src;
    } else {
      thumbImage.removeAttribute("src");
      button.classList.add("is-empty");
    }
    thumbImage.alt = `${item.quickId} ${thumb.detail}`;
    button.querySelector("span").textContent = `${thumb.label} · ${thumb.detail}`;
    button.addEventListener("click", () => {
      state.activeFrame = index;
      renderSelectedCase();
    });
    return button;
  }));
}

function renderBlockers(item) {
  els.blockerBody.replaceChildren(...item.blockers.map(([blocker, owner, action]) => {
    const tr = document.createElement("tr");
    [blocker, owner, action].forEach((text) => {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    });
    return tr;
  }));
}

function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.add("is-visible");
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => els.toast.classList.remove("is-visible"), 2600);
}

function renderActions(item) {
  els.actionList.replaceChildren(...item.actions.map(([label, enabled, reason]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.disabled = !enabled;
    button.innerHTML = `<span>${label}</span><small>${reason}</small>`;
    button.addEventListener("click", () => showToast(`${label} selected for ${item.quickId}`));
    return button;
  }));
}

function renderSelectedCase() {
  const item = activeCase();
  els.title.textContent = item.title;
  els.status.textContent = item.status;
  els.status.className = `status-badge status-badge--${statusVariant(item.status)}`;
  els.exportStatus.textContent = `Export ${item.exportReadiness}`;
  els.captureType.textContent = item.captureType;
  els.processingStage.textContent = item.processingStage;
  els.integrityState.textContent = item.integrity;
  els.oneLine.textContent = item.oneLine;
  fillList(els.findingList, item.findings);

  renderTrustBadges(item);
  fillList(els.observedList, item.observed);
  fillList(els.declaredList, item.declared);
  fillList(els.machineList, item.machine);
  fillList(els.gapsList, item.gaps);
  renderTimeline(item);
  renderLayers(item);
  renderFrames(item);

  els.decisionTitle.textContent = item.decision.title;
  els.decisionCopy.textContent = item.decision.copy;
  els.currentDecision.textContent = item.decision.current;
  els.exportDecision.textContent = item.decision.export;
  renderBlockers(item);
  renderActions(item);
  els.audioSummary.textContent = item.audio.summary;
  if (item.audio.src) {
    els.audio.src = item.audio.src;
  } else {
    els.audio.removeAttribute("src");
  }
  els.audio.setAttribute("aria-label", `${item.quickId} recognition audio`);
}

function renderFilters() {
  els.filters.forEach((button) => {
    button.classList.toggle("is-active", button.dataset.filter === state.filter);
  });
}

function render() {
  renderQueue();
  renderSelectedCase();
  renderFilters();
}

els.search.addEventListener("input", (event) => {
  state.query = event.target.value;
  const rows = visibleCases();
  if (rows[0] && !rows.some((item) => item.id === state.activeId)) {
    state.activeId = rows[0].id;
    state.activeFrame = 0;
  }
  render();
});

els.filters.forEach((button) => {
  button.addEventListener("click", () => {
    state.filter = button.dataset.filter;
    const rows = visibleCases();
    if (rows[0] && !rows.some((item) => item.id === state.activeId)) {
      state.activeId = rows[0].id;
      state.activeFrame = 0;
    }
    render();
  });
});

render();
loadLiveCases();
