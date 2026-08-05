# Fixture ground-truth corrections

Identity GT policy: `music_status=identified` only when ACR on the **fixture MP4** scores **≥ 55**.
Weaker ACR hits are stored as `identity_assist` (assist only), not as ground-truth track.

## Changes in this pass

| fixture_id | before | after | ACR score |
|---|---|---|---|
| asilo-001 | `identified` (Shakedown vs Notre Dame - Yumi x At Night) | `human_unknown` (-) | None |
| sol-bar-002 | `identified` (Ek Main Aur Ekk Tu) | `human_unknown` (-) | 37 |
| twister-khar-001 | `identified` (9XM House of Dance : New Year Special : Set 8 (DJ Shilpi Sharma)) | `human_unknown` (-) | 43 |

## Still needs human input if wrong

Venue names and source labels were **not** auto-changed in this pass.
If a venue or emitter is wrong, tell us which `fixture_id` and the correct value.

