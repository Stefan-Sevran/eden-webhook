# Clinic self-serve: working product contract

This is the next build target after the Eden Page and two demo clinics. It is
intentionally a staged contract, not a claim that public onboarding is live.

## One account, many locations

A business account owns locations. A location has its own hours, services,
assistant instructions, staff alert destination, and channel connections.
Owners and admins can configure locations; staff can see the inbox and booking
queue for locations they are assigned to. An account may begin with one dental
clinic and later contain multiple branches or hospital departments. The first
API slice currently grants members account-wide reads; location-specific staff
assignments are a later access-control gate.

## Clinic setup in the product

1. Sign in, create the business account and first location.
2. Enter clinic facts: service names, hours, location, contact rules, language,
   emergency handoff instruction, and who receives staff alerts.
3. Test the receptionist in a private sandbox with sample patient questions.
4. Activate the website channel with a short embed snippet or hosted booking
   link. Connection status becomes `connected` only after a verified event.
5. Authorize the Facebook Page through the provider flow and set phone
   forwarding separately. Show `requested`, `verifying`, `connected`, or
   `action_required` per channel. Never present a request as a live connection.
6. Show all incoming inquiries, booking requests, cancellations, and human
   handoffs in one account-scoped inbox. Staff confirmation can change booking
   state; an AI promise alone cannot.

No clinic should copy data into a Sheet or install a binary. The website option
can be an embed or a link; Page permission and phone forwarding still require
an authorized action by the business.

## Outcome and billing definitions

| Event | Source of truth | Billing use |
| --- | --- | --- |
| Inquiry received | Signed channel webhook or hosted chat | Operational count. Exclude spam, tests, echoes, and duplicate deliveries. |
| Conversation processed | One deduplicated patient conversation in a defined inactivity window | Candidate usage unit, after a predictable monthly allowance. |
| Booking requested | Patient details and preferred time captured | Show in inbox; pending clinic confirmation. |
| Booking confirmed | Connected calendar or authorized staff action | Outcome measure; not inferred from assistant wording. |
| Attended or paid visit | Connected clinic system or payment confirmation | Outcome measure only when verified. |

Start with a predictable monthly plan and an included conversation allowance;
measure actual costs and disputes in pilots before setting a price or overage.
Voice minutes and outbound SMS need separate allowances. Revenue share remains
possible for bespoke pilots where attribution is agreed, not the default
self-serve contract. This is a product proposal, not a published price list.

## Release gates

- The tenant API and database policies are tested against a real Supabase
  project with two unrelated accounts: one must never read the other's data.
- A durable conversation inbox replaces process-memory Messenger deduplication
  and patient booking sessions before multi-instance operation.
- Website, Page, and phone connection flows verify ownership and store/rotate
  channel credentials outside user-visible records.
- Staff notification delivery is retried by a scheduled worker and visible as
  sent, pending, or failed; an owner can change a verified alert destination.
- Patient data retention and access controls are decided for each market before
  real clinics are invited.
- A clinic-facing inbox UI and a safe staff confirmation action are tested with
  one location, then multiple locations and staff roles.

The current tenant API and schema implement only the account/location skeleton,
connection requests, scoped reads, and server-to-server form events from a
previously connected website channel. Other channels remain on Eden's pilot
path until their tenant routing is built and authorized.
### Harborlight Messenger delivery on staging

Messenger **1.2.5-beta.1** allows enrolled staging locations to select Eden
Calendar and opt in by service. During this test, automatic reservations run
only in the designated private Messenger thread. The patient approves the first choice and
optional backup before Eden reserves anything. Eden tries the backup only
if the first choice cannot be reserved. If both are unavailable, the request
goes to staff. The reservation and Daily Action state are written together.
Existing appointments continue to use the Messenger rescheduling flow.

Messenger **1.2.4-rc.1** is a replay candidate. It treats short thank-yous as
acknowledgments, retains the current question, and interprets informal time
answers and refusals in context. Complete informational replies can end
without a booking nudge.

Messenger **1.2.3** keeps treatment questions separate from booking, recognizes
short confirmations of a suggested time, and gives urgent dental follow-ups
a direct next step. The booking review still requires separate consent.

Messenger **1.2.2** answers name clarifications directly, keeps an agreed
time while collecting the service, and uses shorter, less scripted replies.

Messenger **1.2.1** adds a private staging control for the single configured
test thread. Send `Eden test controls` and tap **Start fresh test**. Eden starts
with fresh conversation context on the next message. Bookings, reminders,
and the visible Messenger transcript remain available.

Messenger **1.2.0** offers an opt-in during booking review for one optional
reminder channel. The visitor can send `Email reminders: [email]` or
`SMS reminders: [+country code and number]` when that provider is available.
The separate booking confirmation is still required. Sending
`STOP REMINDERS` in the clinic’s Messenger thread revokes the extra-channel
consent. Only appointment reminders at 48 hours and two hours use the extra
channel. Confirmation and private follow-up stay on Messenger.

Email uses the existing Resend sender. SMS uses a dedicated registered Twilio
Messaging Service configured with `TWILIO_REMINDER_ACCOUNT_SID`,
`TWILIO_REMINDER_AUTH_TOKEN`, and `TWILIO_REMINDER_MESSAGING_SERVICE_SID`.
Apply the opt-in migration before deploying this build. Verify a provider
delivery with a controlled test recipient before enabling SMS for the pilot.

Messenger **1.1.0** keeps low-intent conversations in chat, asks for an exact
slot and full patient name before sending a request, and accepts a separate
optional contact during review. A contact is visible with the staff request.
Staff confirmation, 48-hour and two-hour reminders, and after-visit messages
use the Messenger delivery ledger. The 24-hour reply window still applies.
The contact field does not trigger automated email or SMS reminders.

Messenger **1.0.3** answers insurance questions before returning to a booking
and follows an English question at the end of a bilingual message. **1.0.2**
uses a family member’s name when the visitor supplies it
with a booking request. It explains who checks the requested time and asks
for consent before sending the request. It builds on **1.0.1** (`ca72ef6`),
which separates new requests from past appointments. Standard chat turns
record `messengerRelease` so replies can be traced to their deployed commit.

Use the deployed commit as the starting point for each environment. Record the
Messenger release, commit, target environment, and database migration status
when deploying. Run the Messenger tests, including the Cebuano and Tagalog
booking cases, and verify the staging conversation before promoting the same
build to live. Use the commit from a verified deployment when rolling back
and check database compatibility first.

The in-process delivery worker can only run while the Render service is awake.
Supabase Cron can wake it when an unclaimed delivery is due. Use only the
Harborlight staging Supabase project and staging Render service for this check.

1. Set `CLINIC_MESSENGER_SCHEDULER_TOKEN` on the staging Render service to a
   separate random 64-character hex secret. Save the same value as
   `harborlight_messenger_scheduler_token` in the staging database Vault.
2. Enable Supabase Cron and `pg_net` in staging. Save the full HTTPS URL of
   the staging service ending in `/internal/clinic/messenger-delivery` as
   `harborlight_messenger_scheduler_url` in Vault.
3. Set the timestamp below to the staging service's existing
   `CLINIC_MESSENGER_DELIVERY_START_AT`. Leave that server setting unchanged.
   Deploy the scheduler endpoint before registering this job.

```sql
select cron.schedule('harborlight-messenger-delivery', '* * * * *', $job$
  select net.http_post(
    url := endpoint.decrypted_secret,
    headers := jsonb_build_object('Authorization', 'Bearer ' || token.decrypted_secret),
    timeout_milliseconds := 90000
  )
  from vault.decrypted_secrets endpoint, vault.decrypted_secrets token
  where endpoint.name = 'harborlight_messenger_scheduler_url'
    and token.name = 'harborlight_messenger_scheduler_token'
    and exists (
      select 1
      from public.clinic_messenger_due_deliveries(
        '98db12cc-4f63-4118-83a4-105432924282'::uuid,
        '<CLINIC_MESSENGER_DELIVERY_START_AT>'::timestamptz
      ) due
      where not exists (
        select 1 from public.clinic_messenger_deliveries sent
        where sent.event_key = due.event_key and sent.revision = due.revision
          and sent.kind = due.kind
      )
    );
$job$);
```

Use a new booking in a controlled Messenger thread with a recent inbound
reply. Record the completed visit and let the service idle. Verify one
private rating request in Messenger at two hours after completion and one
`feedback` row in `sent` state for that booking revision. For the backup
check, use a separate booked visit without a completion and verify a single
`checkin` at two hours after the scheduled end. Check the HTTP result as
well as Cron history because Cron only enqueues the request. To pause the
external scheduler, run `select cron.unschedule('harborlight-messenger-delivery');`.
