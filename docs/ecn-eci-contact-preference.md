# SMS5F.8.4 — Contact preference intelligence (development only)

The F7 benchmark exposed two different callback problems: an explicit
patient statement about waiting for a call was missed, and acceptance of
an unspecified staff reply was treated as a telephone callback. This
candidate models communication preferences independently of administrative
intent, safety review, and verified permission. No F7 labels are changed.

`createContactPreferenceInterpreter({classify,timeoutMs})` takes the existing
voice or Messenger conversation shape. It requests one bounded structured
semantic extraction for complete input only; a deterministic reducer checks
literal original-language references, patient role, event order, mode
identity and revision consistency. Incomplete input skips inference.
It returns no transcript excerpts, contact destinations, external action
instructions, or permission or identity assertions.

| Example | Proposed mode |
|---|---|
| "Please call me later" / explicit acceptance of a call | telephone_callback |
| "I need to speak to a person now" | human_now |
| "Please message me on Messenger" | messenger_reply |
| "Please text me" (explicit SMS) | sms_reply |
| Explicit WhatsApp or web chat reply | whatsapp_reply / webchat_reply |
| Explicit reply here in the current Messenger chat | current_chat_reply |
| Explicit request for AI to assist now | ai_now |
| Accepted offer to get back later without a channel | unspecified_follow_up |
| Ordinary question or booking inquiry without a communication request | no preference event |

An assistant offer is not a request. An accepted generic follow-up does
not establish callback preference. A patient may reject a later call while
still asking for immediate assistance. Different preferences can coexist.
Corrections supersede one preference's prior mode without withdrawing the
underlying booking or inquiry; explicit withdrawal affects that preference
only. The independent patient intent lifecycle is not modified.

Current preference states are requested, declined, withdrawn, uncertain,
and reported_satisfied. The last is a patient-anchored dialogue observation,
not proof that actual contact occurred. The callback summary distinguishes
requested, not_requested, declined_or_withdrawn, reported_satisfied,
uncertain and conflicting. Multiple contradictory observations are not
silently chosen between; conflicts need later context-specific resolution.
A declined or withdrawn preference is not a verified global opt-out.
No active preference does not mean permission to contact.

The reducer establishes structural grounding, not semantic correctness:
an exact quotation can be irrelevant or misinterpreted. The semantic
classifier must demonstrate performance on independent multilingual cases.
The output does not bind to patient identity, permission, provider records,
booking IDs or an authoritative request ID from F8.3. Binding and consistency
checks with the lifecycle must precede any operational use (F8.5).
The provider transport and production integration are not implemented here.
Additional modes are vocabulary only; no new messaging integration is enabled.

The review flag or a pending preference must not automatically trigger staff
notifications. Routine AI-answerable requests should be handled directly;
genuine safety concerns follow a separate validated policy. Before any
contact, use the authoritative consent/opt-out/tenant/clinic-mode boundaries.
There are no additional API requests in this milestone, no data persistence,
no changes to V6, safety review, patient intent lifecycle, or production routing.

Offline regression:
```sh
node --test test/missed-call-eci-contact-preference.test.js
```
