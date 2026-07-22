// Verifies the venue-classification routing (captureContext.reconcileContext):
// declared event_type × detected evidence → spaceClass + disposition path.
// This is a pure function, so we exercise EVERY route directly instead of
// pushing five slow captures through the pipeline. Covers all 5 space classes,
// the agreement ladder, both fraud contradictions, and the residential-liable
// "private visuals are expected" path.
//
//   node server/scripts/verify-context-routing.mjs

import { reconcileContext } from '../captureContext.js';

const VENUE_AUDIO = 'likely_pa_system';          // sourceClassSupportsVenuePlayback
const PERSONAL_AUDIO = 'likely_personal_device'; // personal/non-venue

const checks = [];
const expect = (name, actual, wanted) => checks.push({ name, ok: JSON.stringify(actual) === JSON.stringify(wanted), actual, wanted });

// 1–5: each declared event_type routes to its space class -------------------
const r1 = reconcileContext({ declared: { event_type: 'bar_restaurant_cafe', music_control: 'venue' }, detected: { sourceClass: VENUE_AUDIO } });
expect('bar → COMMERCIAL_PUBLIC', r1.spaceClass, 'COMMERCIAL_PUBLIC');
expect('bar + venue audio → aligned', r1.agreement, 'aligned');
expect('bar → no manual-review override', r1.dispositionOverride, null);

const r2 = reconcileContext({ declared: { event_type: 'wedding_banquet' }, detected: {} });
expect('wedding → PRIVATE_EVENT_LIABLE', r2.spaceClass, 'PRIVATE_EVENT_LIABLE');
expect('wedding → manual_review (residential-liable)', r2.dispositionOverride, 'manual_review');

const r3 = reconcileContext({ declared: { event_type: 'housing_society_event' }, detected: {} });
expect('society → RESIDENTIAL_EVENT', r3.spaceClass, 'RESIDENTIAL_EVENT');
expect('society → manual_review', r3.dispositionOverride, 'manual_review');

const r4 = reconcileContext({ declared: { event_type: 'private_home' }, detected: {} });
expect('private_home → PRIVATE_NON_LIABLE', r4.spaceClass, 'PRIVATE_NON_LIABLE');
expect('private_home → no override', r4.dispositionOverride, null);

const r5 = reconcileContext({ declared: { event_type: 'other' }, detected: {} });
expect('other → NEEDS_REVIEW', r5.spaceClass, 'NEEDS_REVIEW');

// 6: ticketed residential-liable + venue-scale audio → priority jump --------
const r6 = reconcileContext({ declared: { event_type: 'wedding_banquet', ticketed: 'yes' }, detected: { sourceClass: VENUE_AUDIO } });
expect('ticketed wedding + venue audio → priorityEscalated', r6.priorityEscalated, true);

// 7: FRAUD contradiction 1 — declares organised event, audio is a phone -----
const r7 = reconcileContext({ declared: { event_type: 'dj_night', music_control: 'dj' }, detected: { sourceClass: PERSONAL_AUDIO } });
expect('dj_night + personal audio → mismatch flag', r7.mismatchFlags, ['declared_event_audio_personal_device']);
expect('mismatch demotes spaceClass → NEEDS_REVIEW', r7.spaceClass, 'NEEDS_REVIEW');
expect('mismatch → manual_review', r7.dispositionOverride, 'manual_review');
expect('mismatch → agreement=mismatch', r7.agreement, 'mismatch');

// 8: FRAUD contradiction 2 — declares bar, looks like a living room + phone --
const r8 = reconcileContext({ declared: { event_type: 'bar_restaurant_cafe' }, detected: { sourceClass: VENUE_AUDIO, visualPlaybackContext: 'likely_personal_device', locationContext: 'private_home' } });
expect('commercial + private-home visual → mismatch flag', r8.mismatchFlags, ['declared_commercial_visual_private_home']);
expect('commercial mismatch → NEEDS_REVIEW', r8.spaceClass, 'NEEDS_REVIEW');

// 9: residential-liable + private visuals is NOT a mismatch (the whole point) -
const r9 = reconcileContext({ declared: { event_type: 'housing_society_event' }, detected: { visualPlaybackContext: 'likely_personal_device', locationContext: 'private_home' } });
expect('society + private visuals → NOT flagged', r9.mismatchFlags, []);
expect('society + private visuals → stays RESIDENTIAL_EVENT', r9.spaceClass, 'RESIDENTIAL_EVENT');

let failed = false;
for (const c of checks) {
    console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}`);
    if (!c.ok) { failed = true; console.log(`      got ${JSON.stringify(c.actual)} want ${JSON.stringify(c.wanted)}`); }
}
console.log(failed ? '\nCONTEXT ROUTING: FAIL' : `\nCONTEXT ROUTING: PASS (${checks.length} checks, all 5 space classes + both fraud paths)`);
process.exit(failed ? 1 : 0);
