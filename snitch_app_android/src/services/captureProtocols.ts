// Venue-based capture protocols — the adaptive layer that maps the snitcher's
// declared event type (the "archetype") onto a capture recipe.
//
// Each enforcement archetype needs different evidence to make a case:
// a café needs repeat background-music captures + the bill; a DJ night needs
// the event poster (featured use ⇒ event license, not background license);
// a hotel needs the zone; an event lawn needs the ticket/organizer because the
// organizer — not the ground — is the licensing target; weddings are
// exemption-risk (§52(1)(za) Copyright Act) and are captured but routed to a
// held state server-side, never auto-enforced.
//
// The protocol key travels with the submission as `capture_protocol` (stored,
// not signed — the signing contract is untouched). Coaching and the bonus ask
// render in the review flow; nothing here ever blocks a submission.

export const CAPTURE_PROTOCOL_VERSION = 'capture-protocol-v1';

export type EvidenceGrade = 'crowd' | 'agent';

export type VenueBindingMode = 'poi' | 'zone' | 'event' | 'vehicle';

export type BonusAskKind =
  | 'bill_or_upi_qr'
  | 'event_poster'
  | 'ticket_or_wristband'
  | 'entrance_signage'
  | 'license_board';

export type CaptureProtocol = {
  key: string;
  archetype:
    | 'fixed_premise'
    | 'nightlife_featured'
    | 'hotel_multizone'
    | 'ticketed_event'
    | 'wedding_exempt_risk'
    | 'community_event'
    | 'private_space'
    | 'unclassified';
  venueBinding: VenueBindingMode;
  /** Seconds of audio that make this archetype's capture worth reviewing. */
  minDurationSeconds: number;
  /** Prefer low-visibility capture posture (dim screen, phone held casually). */
  stealthPreferred: boolean;
  /** One optional identity ask — never blocking, one per capture. */
  bonusAsk: { kind: BonusAskKind; label: string; why: string } | null;
  /** Short coaching lines shown once the event type is picked. */
  coaching: string[];
  /** Marks captures whose claim is exemption-risky (weddings, religious). */
  exemptionRisk: 'none' | 'wedding_52_1_za' | 'religious';
};

const PROTOCOLS: Record<string, CaptureProtocol> = {
  bar_restaurant_cafe: {
    key: 'fixed_premise_background',
    archetype: 'fixed_premise',
    venueBinding: 'poi',
    minDurationSeconds: 15,
    stealthPreferred: false,
    bonusAsk: {
      kind: 'bill_or_upi_qr',
      label: 'Snap your bill or the counter UPI QR',
      why: 'The GSTIN / UPI ID on it identifies the exact business — strongest venue proof there is.',
    },
    coaching: [
      'Stay seated and natural — background music is the evidence, not the speakers.',
      'Repeat visits on different days make the case much stronger.',
    ],
    exemptionRisk: 'none',
  },
  dj_night: {
    key: 'nightlife_featured_use',
    archetype: 'nightlife_featured',
    venueBinding: 'poi',
    minDurationSeconds: 15,
    stealthPreferred: true,
    bonusAsk: {
      kind: 'event_poster',
      label: 'On your way out, snap the event poster',
      why: 'A promoted night with a named DJ or entry fee proves featured use — a different, stronger claim.',
    },
    coaching: [
      'Keep the phone low and casual — never film the DJ or faces directly.',
      'Audio and radio signals are the evidence; the video only corroborates.',
    ],
    exemptionRisk: 'none',
  },
  hotel_resort: {
    key: 'hotel_multizone',
    archetype: 'hotel_multizone',
    venueBinding: 'zone',
    minDurationSeconds: 15,
    stealthPreferred: false,
    bonusAsk: {
      kind: 'entrance_signage',
      label: 'Note which area you are in (lobby / pool / restaurant)',
      why: 'Hotels are licensed per zone — the same property can be licensed at the pool and not the bar.',
    },
    coaching: [
      'Mention the zone (lobby, pool, restaurant, banquet) in the field note.',
      'If you move zones, capture each zone separately.',
    ],
    exemptionRisk: 'none',
  },
  wedding_banquet: {
    key: 'wedding_exemption_risk',
    archetype: 'wedding_exempt_risk',
    venueBinding: 'event',
    minDurationSeconds: 15,
    stealthPreferred: true,
    bonusAsk: null,
    coaching: [
      'Capture normally — your reward does not depend on the legal outcome.',
      'Wedding functions are under legal review (music at weddings may be exempt), so this routes to a held queue.',
    ],
    exemptionRisk: 'wedding_52_1_za',
  },
  housing_society_event: {
    key: 'community_event',
    archetype: 'community_event',
    venueBinding: 'event',
    minDurationSeconds: 15,
    stealthPreferred: false,
    bonusAsk: {
      kind: 'ticket_or_wristband',
      label: 'If entry was paid, snap the ticket / entry pass',
      why: 'Ticketing and sponsorship are what make a community event licensable.',
    },
    coaching: [
      'Sponsor banners and entry passes decide this case — mention them in the note.',
      'Unticketed religious functions are usually exempt; that routing happens server-side.',
    ],
    exemptionRisk: 'religious',
  },
  gym_retail_salon: {
    key: 'small_commercial',
    archetype: 'fixed_premise',
    venueBinding: 'poi',
    minDurationSeconds: 20,
    stealthPreferred: false,
    bonusAsk: {
      kind: 'bill_or_upi_qr',
      label: 'Snap the counter UPI QR or your bill',
      why: 'Small shops are hard to tell apart — the UPI ID pins the exact business.',
    },
    coaching: [
      'Try to keep the speaker visible in frame — in small venues, showing the source matters most.',
    ],
    exemptionRisk: 'none',
  },
  private_home: {
    key: 'private_space',
    archetype: 'private_space',
    venueBinding: 'poi',
    minDurationSeconds: 15,
    stealthPreferred: true,
    bonusAsk: null,
    coaching: [
      'Private homes are generally not enforceable — this is stored as context only.',
    ],
    exemptionRisk: 'none',
  },
  other: {
    key: 'unclassified',
    archetype: 'unclassified',
    venueBinding: 'poi',
    minDurationSeconds: 15,
    stealthPreferred: false,
    bonusAsk: {
      kind: 'entrance_signage',
      label: 'If you can, snap the entrance / signage',
      why: 'Signage text helps reviewers confirm which venue this really was.',
    },
    coaching: [
      'Describe the place in the field note — reviewers route unclassified captures by hand.',
    ],
    exemptionRisk: 'none',
  },
};

export const getCaptureProtocol = (eventType: string | null | undefined): CaptureProtocol =>
  PROTOCOLS[eventType || 'other'] || PROTOCOLS.other;

// ─── Journey presentation ──────────────────────────────────────────────────
// The pre-capture "what are you capturing?" selector and the review-step tiles
// share these definitions so the archetype the snitcher picks up front is the
// SAME key the declared context records — no divergence between the journey and
// the reconciliation layer. `eventType` matches server captureContext.EVENT_TYPES.

export type CaptureJourney = {
  eventType: string;
  label: string;
  icon: string; // Ionicons name
  tagline: string; // what this journey is, in the snitcher's words
  needs: string; // the one thing that makes this capture count
};

export const CAPTURE_JOURNEYS: CaptureJourney[] = [
  {
    eventType: 'bar_restaurant_cafe',
    label: 'Bar / Café',
    icon: 'wine',
    tagline: 'Everyday music in a bar, café or restaurant',
    needs: 'Background music playing + your bill or the counter UPI QR',
  },
  {
    eventType: 'dj_night',
    label: 'DJ Night',
    icon: 'disc',
    tagline: 'A club night, DJ set or promoted party',
    needs: 'The event poster on your way out — proves featured use',
  },
  {
    eventType: 'hotel_resort',
    label: 'Hotel / Resort',
    icon: 'bed',
    tagline: 'Music in a hotel — lobby, pool, restaurant or banquet',
    needs: 'Note which area you are in — hotels are licensed per zone',
  },
  {
    eventType: 'housing_society_event',
    label: 'Community Event',
    icon: 'business',
    tagline: 'A society function, garba, festival or public event',
    needs: 'The entry pass or sponsor banner if there is one',
  },
  {
    eventType: 'wedding_banquet',
    label: 'Wedding',
    icon: 'heart',
    tagline: 'A wedding or wedding-related function',
    needs: 'Capture normally — this routes to a legal-review queue',
  },
  {
    eventType: 'gym_retail_salon',
    label: 'Gym / Retail',
    icon: 'barbell',
    tagline: 'A gym, shop, salon or other small business',
    needs: 'Keep the speaker in frame + the counter UPI QR or bill',
  },
  {
    eventType: 'private_home',
    label: 'Private Home',
    icon: 'home',
    tagline: 'A private residence',
    needs: 'Usually not enforceable — stored as context only',
  },
  {
    eventType: 'other',
    label: 'Something Else',
    icon: 'ellipsis-horizontal',
    tagline: 'Not sure, or none of the above',
    needs: 'Describe the place in your field note',
  },
];

export const getCaptureJourney = (eventType: string | null | undefined): CaptureJourney =>
  CAPTURE_JOURNEYS.find((j) => j.eventType === eventType) || CAPTURE_JOURNEYS[CAPTURE_JOURNEYS.length - 1];

// The pilot ships with every install as a public snitcher; the field-agent
// grade arrives with dispatch mode. Kept as a function so that switch lands in
// one place.
export const getEvidenceGrade = (): EvidenceGrade => 'crowd';
