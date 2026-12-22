const {staffEmail} = require("./transactional-email");
const { createHash, timingSafeEqual } = require("node:crypto");

function outcomeKey(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function hasOpsAccess(header, key) {
  if (!key || typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const received = Buffer.from(header.slice(7));
  const expected = Buffer.from(key);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function parseAlertEmails(raw) {
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new Error("CLINIC_ALERT_EMAILS must be a JSON object");
  }
  for (const [clinicId, email] of Object.entries(parsed)) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error(`Invalid alert email for clinic ${clinicId}`);
    }
  }
  return parsed;
}

function createOutcomeLedger({ url, key, resendKey, fromEmail, guidedMessengerSetup = false, fetchImpl = fetch }) {
  const enabled = Boolean(url && key);
  const base = enabled ? `${url.replace(/\/$/, "")}/rest/v1` : "";
  const islaStaging = process.env.RENDER_SERVICE_NAME === "eden-webhook-staging";

  async function database(path, options = {}, calendarConflicts = false) {
    const response = await fetchImpl(`${base}/${path}`, {
      ...options,
      headers: {
        apikey: key,
        "Content-Type": "application/json",
        ...options.headers
      }
    });
    if (!response.ok) {
      if (calendarConflicts) {
        const failure = await response.json().catch(() => ({}));
        if (["23P01", "40001"].includes(failure.code)) {
          throw Object.assign(new Error("Calendar entry overlaps or changed"), { status: 409 });
        }
        if (["22007", "22008", "22023", "23502", "23514"].includes(failure.code)) {
          throw Object.assign(new Error("Invalid booking or time block"), { status: 400 });
        }
      }
      throw new Error(`Outcome database HTTP ${response.status}`);
    }
    if (response.status === 204) return null;
    return response.json();
  }

  async function record(event) {
    if (!enabled) return { stored: false, reason: "ledger_not_configured" };
    const required = ["event_key", "clinic_id", "channel", "kind", "status", "summary"];
    if (required.some(field => !event[field])) throw new Error("Incomplete clinic outcome");
    const rows = await database("clinic_outcomes?on_conflict=event_key", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify({
        event_key: event.event_key,
        clinic_id: event.clinic_id,
        ...(event.account_id ? { account_id: event.account_id } : {}),
        ...(event.location_id ? { location_id: event.location_id } : {}),
        channel: event.channel,
        kind: event.kind,
        status: event.status,
        summary: event.summary.slice(0, 500),
        details: event.details || {},
        notify_to: event.notify_to || null,
        notification_state: event.notify_to ? "pending" : "not_configured"
      })
    });
    return { stored: rows.length > 0, event: rows[0] || null };
  }

  async function list({ clinicId, limit = 50 } = {}) {
    if (!enabled) throw new Error("Outcome ledger is not configured");
    const params = new URLSearchParams({
      select: "event_key,clinic_id,channel,kind,status,summary,details,occurred_at,notification_state,notified_at",
      order: "occurred_at.desc",
      limit: String(Math.min(Math.max(Number(limit) || 50, 1), 100))
    });
    if (clinicId) params.set("clinic_id", `eq.${clinicId}`);
    return database(`clinic_outcomes?${params}`);
  }

  async function listBookings({ clinicId, limit = 50 } = {}) {
    if (!enabled) throw new Error("Outcome ledger is not configured");
    const params = new URLSearchParams({
      select: "event_key,clinic_id,channel,kind,status,summary,details,occurred_at,notification_state",
      order: "occurred_at.desc",
      limit: String(Math.min(Math.max(Number(limit) || 50, 1), 100))
    });
    if (clinicId) params.set("clinic_id", `eq.${clinicId}`);
    return database(`clinic_booking_cases?${params}`);
  }

  async function tenantLocation(accountId, locationId) {
    if (!enabled) throw new Error("Outcome ledger is not configured");
    const locationParams = new URLSearchParams({
      select: "id,account_id,name,alert_email,timezone",
      id: `eq.${locationId}`, account_id: `eq.${accountId}`, limit: "1"
    });
    const locations = await database(`clinic_locations?${locationParams}`);
    return locations[0] || null;
  }

  async function connectedLocation(accountId, locationId, channel) {
    const location = await tenantLocation(accountId, locationId);
    if (!location) return null;
    const connectionParams = new URLSearchParams({
      select: "id", account_id: `eq.${accountId}`,
      location_id: `eq.${locationId}`, channel: `eq.${channel}`,
      status: "eq.connected", limit: "1"
    });
    const connections = await database(`clinic_channel_connections?${connectionParams}`);
    return connections.length ? location : null;
  }

  async function activateWebsiteConnection(accountId, locationId) {
    const channel = "website_chat";
    await database("clinic_channel_connections?on_conflict=location_id,channel", {
      method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify({ account_id: accountId, location_id: locationId, channel, status: "connected" })
    });
    const params = new URLSearchParams({
      account_id: `eq.${accountId}`, location_id: `eq.${locationId}`, channel: `eq.${channel}`,
      status: "in.(requested,verifying)"
    });
    await database(`clinic_channel_connections?${params}`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status: "connected", updated_at: new Date().toISOString() })
    });
  }

  async function clinicGoogleCalendar(locationId) {
    const params = new URLSearchParams({
      location_id: `eq.${locationId}`, select: "calendar_name,time_zone"
    });
    const [calendar] = await database("clinic_google_calendars?" + params);
    return calendar;
  }

  async function saveClinicGoogleCalendar(locationId, connection) {
    await database("clinic_google_calendars?on_conflict=location_id", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ location_id: locationId, ...connection })
    });
  }

  async function edenScheduleActive(locationId) {
    const params = new URLSearchParams({ select: "location_id", location_id: `eq.${locationId}` });
    return (await database("clinic_eden_schedule?" + params)).length > 0;
  }

  function activateEdenSchedule(locationId) {
    return database("rpc/activate_clinic_eden_schedule", {
      method: "POST", body: JSON.stringify({ p_location: locationId })
    }, true);
  }

  async function edenBusy(locationId, start, end) {
    const params = new URLSearchParams({
      select: "starts_at,ends_at", location_id: `eq.${locationId}`,
      cancelled: "is.false", starts_at: `lt.${end}`, ends_at: `gt.${start}`
    });
    // The API row limit must never turn a truncated calendar into false availability.
    const intervals = [];
    for (;;) {
      params.set("order", "starts_at.asc,id.asc");
      params.set("limit", "100");
      params.set("offset", String(intervals.length));
      const page = await database("clinic_native_calendar_entries?" + params);
      intervals.push(...page.map(row => ({ start: row.starts_at, end: row.ends_at })));
      if (page.length < 100) return intervals;
    }
  }

  async function edenAppointment(locationId, requestId) {
    const params = new URLSearchParams({
      select: "id,starts_at,ends_at,service,cancelled,revision", location_id: `eq.${locationId}`, id: `eq.${requestId}`
    });
    return (await database("clinic_native_calendar_entries?" + params))[0];
  }

  function bookEdenSchedule(fields) {
    return database("rpc/book_clinic_eden_schedule", {
      method: "POST", body: JSON.stringify(fields)
    }, true);
  }

  function nativeCalendar(action, fields) {
    return database("rpc/" + action + "_clinic_native_calendar", {
      method: "POST", body: JSON.stringify(fields)
    }, true);
  }

  async function calendarBookingRules(locationId) {
    const params = new URLSearchParams({
      select: "rules", location_id: `eq.${locationId}`, limit: "1"
    });
    const [row] = await database(`clinic_calendar_booking_rules?${params}`);
    return row?.rules;
  }

  async function saveCalendarBookingRules(locationId, rules) {
    await database("clinic_calendar_booking_rules", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=representation" },
      body: JSON.stringify({ location_id: locationId, rules })
    });
  }

  async function calendarPilotReservedSlots(locationId, first, last) {
    const params = new URLSearchParams({
      select: "slot_at,ends_at", location_id: `eq.${locationId}`,
      ends_at: `gt.${first}`, slot_at: `lt.${last}`
    });
    const rows = await database(`pearlsmile_calendar_claims?${params}`);
    return rows.map(row => ({ start: row.slot_at, end: row.ends_at }));
  }

  async function calendarPilotClaim(locationId, start) {
    const params = new URLSearchParams({
      select: "request_id,ends_at,service", location_id: `eq.${locationId}`, slot_at: `eq.${start}`, limit: "1"
    });
    const rows = await database(`pearlsmile_calendar_claims?${params}`);
    const [row] = rows;
    return row ? { requestId: row.request_id, end: new Date(row.ends_at).toISOString(), service: row.service } : null;
  }

  async function claimCalendarPilotSlot(locationId, start, requestId, end, service) {
    return database("rpc/claim_clinic_calendar_slot", {
      method: "POST", body: JSON.stringify({ target_location: locationId, starts_at: start,
        ends_at: end, booking_request: requestId, booking_service: service })
    }, true);
  }

  async function renewCalendarPilotAttempt(locationId, start, requestId) {
    const now = Date.now();
    const params = new URLSearchParams({
      location_id: `eq.${locationId}`, slot_at: `eq.${start}`, request_id: `eq.${requestId}`,
      attempt_until: `lte.${new Date(now).toISOString()}`
    });
    const rows = await database(`pearlsmile_calendar_claims?${params}`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ attempt_until: new Date(now + 90_000).toISOString() })
    }, true);
    return rows[0]?.attempt_until;
  }

  async function releaseCalendarPilotAttempt(locationId, start, requestId, attemptUntil) {
    const params = new URLSearchParams({ location_id: `eq.${locationId}`, slot_at: `eq.${start}`,
      request_id: `eq.${requestId}`, attempt_until: `eq.${attemptUntil}` });
    await database(`pearlsmile_calendar_claims?${params}`, { method: "DELETE" });
  }

  async function recordDemoInquiry(accountId, locationId) {
    const params = new URLSearchParams({
      select: "id", id: `eq.${locationId}`, account_id: `eq.${accountId}`,
      name: "eq.Test Location", limit: "1"
    });
    if (!(await database(`clinic_locations?${params}`)).length) return null;
    const eventKey = outcomeKey("demo_braces_callback_v1", accountId, locationId);
    const { stored } = await record({
      event_key: eventKey, clinic_id: locationId, account_id: accountId, location_id: locationId,
      channel: "ai_phone", kind: "call.followup_needed", status: "NEEDS_CALLBACK",
      summary: "Sample inquiry · Braces consultation in Cebu",
      details: { demo: true, service: "Braces consultation",
        requestedTime: "Asked about Saturday availability" }
    });
    return { eventKey, stored };
  }

  async function provisionVoiceConnection(accountId, locationId, agentId, number) {
    if (!enabled) throw new Error("Outcome ledger is not configured");
    const locationParams = new URLSearchParams({
      select: "id", id: `eq.${locationId}`, account_id: `eq.${accountId}`, limit: "1"
    });
    if (!(await database(`clinic_locations?${locationParams}`)).length) return null;
    const params = new URLSearchParams({
      select: "id,account_id,location_id,status,external_id,forwarding_number",
      account_id: `eq.${accountId}`, location_id: `eq.${locationId}`,
      channel: "eq.ai_phone", status: "in.(requested,action_required)", limit: "1"
    });
    const rows = await database(`clinic_channel_connections?${params}`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status: "verifying", external_id: agentId,
        forwarding_number: number, updated_at: new Date().toISOString() })
    });
    return rows[0] || null;
  }

  async function voiceLocation(agentId, number) {
    if (!enabled) throw new Error("Outcome ledger is not configured");
    const params = new URLSearchParams({
      select: "id,account_id,location_id,status", channel: "eq.ai_phone",
      status: "in.(verifying,connected)", external_id: `eq.${agentId}`,
      forwarding_number: `eq.${number}`, limit: "2"
    });
    const routes = await database(`clinic_channel_connections?${params}`);
    if (routes.length !== 1) return null;
    const route = routes[0];
    const locationParams = new URLSearchParams({
      select: "id,account_id,name,alert_email", id: `eq.${route.location_id}`,
      account_id: `eq.${route.account_id}`, limit: "1"
    });
    const locations = await database(`clinic_locations?${locationParams}`);
    return locations.length ? { ...route, location: locations[0] } : null;
  }

  async function activateVoiceConnection(route) {
    const params = new URLSearchParams({
      select: "id", id: `eq.${route.id}`, account_id: `eq.${route.account_id}`,
      location_id: `eq.${route.location_id}`, status: "eq.verifying", limit: "1"
    });
    const rows = await database(`clinic_channel_connections?${params}`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status: "connected", updated_at: new Date().toISOString() })
    });
    return rows.length > 0;
  }

  async function provisionMessengerConnection(pageId, { accountId, locationId }) {
    const params = new URLSearchParams({
      select: "id,status", account_id: `eq.${accountId}`, location_id: `eq.${locationId}`,
      channel: "eq.facebook_messenger", status: "in.(requested,action_required)"
    });
    const rows = await database(`clinic_channel_connections?${params}`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status: "verifying", external_id: pageId, updated_at: new Date().toISOString() })
    });
    return rows[0] || await messengerLocation(pageId, { accountId, locationId });
  }

  async function messengerPaused(accountId, locationId) {
    if (!accountId) {
      const location = new URLSearchParams({ select: "account_id", id: `eq.${locationId}`, limit: "1" });
      const [row] = await database(`clinic_locations?${location}`);
      if (!row) return true;
      accountId = row.account_id;
    }
    const account = new URLSearchParams({ select: "messenger_paused", id: `eq.${accountId}`, limit: "1" });
    const [row] = await database(`clinic_accounts?${account}`);
    return row?.messenger_paused !== false;
  }

  async function messengerLocation(pageId, { accountId, locationId }) {
    const params = new URLSearchParams({
      select: "id,account_id,location_id,status", external_id: `eq.${pageId}`,
      account_id: `eq.${accountId}`, location_id: `eq.${locationId}`,
      channel: "eq.facebook_messenger", status: "in.(verifying,connected)", limit: "1"
    });
    const [route] = await database(`clinic_channel_connections?${params}`);
    if (!route) return null;
    const location = new URLSearchParams({
      select: guidedMessengerSetup ? "alert_email,timezone,messenger_facts" : "alert_email,timezone",
      id: `eq.${locationId}`, account_id: `eq.${accountId}`, limit: "1"
    });
    const [row] = await database(`clinic_locations?${location}`);
    return row ? { ...route, location: row } : null;
  }

  async function saveMessengerFacts({ accountId, locationId }, facts) {
    const params = new URLSearchParams({
      select: "messenger_facts", id: `eq.${locationId}`, account_id: `eq.${accountId}`
    });
    const [row] = await database(`clinic_locations?${params}`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ messenger_facts: facts })
    });
    return row?.messenger_facts ?? null;
  }

  async function messengerSelfServiceRoutes(filters) {
    const params = new URLSearchParams({
      select: "id,account_id,location_id,external_id,status,updated_at,clinic_messenger_self_service!inner(setup_id,webhook_verified,test_passed)",
      channel: "eq.facebook_messenger", status: "in.(verifying,connected)", ...filters
    });
    return database("clinic_channel_connections?" + params);
  }

  async function reserveMessengerPage(target, ciphertext, setupId) {
    return database("rpc/reserve_clinic_messenger_page", {
      method: "POST", body: JSON.stringify({
        target_account: target.accountId, target_location: target.locationId,
        target_page: target.pageId, encrypted_token: ciphertext, target_setup: setupId
      })
    });
  }

  async function updateMessengerSetup(connectionId, setupId, changes) {
    const params = new URLSearchParams({ connection_id: "eq." + connectionId, setup_id: "eq." + setupId });
    const rows = await database("clinic_messenger_self_service?" + params, {
      method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(changes)
    });
    return rows.length === 1;
  }

  async function touchMessengerTestConnection(route, receivedAt) {
    const params = new URLSearchParams({ id: "eq." + route.id, account_id: "eq." + route.account_id,
      location_id: "eq." + route.location_id, channel: "eq.facebook_messenger", updated_at: "lt." + receivedAt });
    await database("clinic_channel_connections?" + params, {
      method: "PATCH", body: JSON.stringify({ updated_at: receivedAt })
    });
  }

  async function activateMessengerSelfService({ accountId, locationId }) {
    return database("rpc/activate_clinic_messenger_page", {
      method: "POST", body: JSON.stringify({ target_account: accountId, target_location: locationId })
    });
  }

  async function saveMessengerPageChoice(choice) {
    const expired = new URLSearchParams({ expires_at: "lte." + new Date().toISOString() });
    await database("clinic_messenger_page_choices?" + expired, { method: "DELETE" });
    await database("clinic_messenger_page_choices?on_conflict=location_id", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=representation" }, body: JSON.stringify(choice)
    });
  }

  async function messengerPageChoice({ accountId, locationId }, ownerId, choiceId, remove = false) {
    const params = new URLSearchParams({
      account_id: "eq." + accountId, location_id: "eq." + locationId,
      owner_id: "eq." + ownerId, choice_id: "eq." + choiceId
    });
    if (remove) return database("clinic_messenger_page_choices?" + params, { method: "DELETE" });
    const [choice] = await database("clinic_messenger_page_choices?" + params);
    return choice;
  }

  async function saveMessengerCredential(pilot, ciphertext) {
    return database("rpc/save_clinic_messenger_credential", {
      method: "POST", body: JSON.stringify({
        target_account: pilot.accountId, target_location: pilot.locationId,
        target_page: pilot.pageId, encrypted_token: ciphertext
      })
    });
  }

  async function messengerCredential(connectionId) {
    const params = new URLSearchParams({
      select: "token_ciphertext", connection_id: "eq." + connectionId
    });
    const [row] = await database("clinic_messenger_credentials?" + params);
    return row?.token_ciphertext ?? null;
  }

  async function messengerCase(route, eventKey, pageId, senderId, { byReference = false } = {}) {
    if (byReference && !/^[0-9a-f]{12}$/.test(eventKey)) return null;
    const params = new URLSearchParams({
      select: "event_key,kind,details,occurred_at", event_key: byReference ? `like.${eventKey}*` : `eq.${eventKey}`, account_id: `eq.${route.account_id}`,
      location_id: `eq.${route.location_id}`, channel: "eq.facebook_messenger",
      "details->>pageId": `eq.${pageId}`, "details->>senderId": `eq.${senderId}`, limit: byReference ? "2" : "1"
    });
    const [row, ambiguous] = await database(`clinic_outcomes?${params}`);
    if (!row || ambiguous) return null;
    const scoped = new URLSearchParams({
      select: "action,recorded_action,appointment_at,created_at",
      event_key: `eq.${row.event_key}`,
      account_id: `eq.${route.account_id}`, location_id: `eq.${route.location_id}`, limit: "1"
    });
    const [staffAction] = await database(`clinic_followup_states?${scoped}`);
    return { ...row, staffAction };
  }

  async function messengerCancellationBookings(route, pageId, senderId, since) {
    const scope = { account_id: `eq.${route.account_id}`, location_id: `eq.${route.location_id}` };
    const params = new URLSearchParams({
      ...scope, select: "event_key,kind,details,occurred_at", channel: "eq.facebook_messenger",
      kind: "eq.booking.requested", occurred_at: `gte.${since}`,
      "details->>pageId": `eq.${pageId}`, "details->>senderId": `eq.${senderId}`,
      order: "occurred_at.desc,event_key", limit: "51"
    });
    const bookings = await database(`clinic_outcomes?${params}`);
    if (bookings.length > 50) return null;
    if (!bookings.length) return [];
    const followups = new URLSearchParams({
      ...scope, select: "event_key,action,recorded_action,appointment_at",
      event_key: `in.(${bookings.map(booking => booking.event_key).join(",")})`
    });
    const states = await database(`clinic_followup_states?${followups}`);
    const stateByBooking = new Map(states.map(state => [state.event_key, state]));
    return bookings.filter(booking => booking.details?.demo !== true)
      .map(booking => ({ ...booking, staffAction: stateByBooking.get(booking.event_key) }));
  }

  function recordMessengerVisitResponse(route, pageId, senderId, response) {
    return database("rpc/record_messenger_visit_response", {
      method: "POST", body: JSON.stringify({
        p_account: route.account_id, p_location: route.location_id, p_page: pageId, p_sender: senderId,
        p_reference: response.reference, p_version: response.version,
        p_response: response.type, p_score: response.score
      })
    });
  }

  function messengerAutoBookingAvailable(locationId, service) {
    return database("rpc/messenger_auto_booking_available", {
      method: "POST", body: JSON.stringify({ p_location: locationId, p_service: service })
    });
  }

  async function messengerAutoBookingDuration(locationId, service) {
    const normalized = String(service || "").trim().toLowerCase().replace(/\s+/g," ");
    const canonical = ["teeth cleaning","dental cleaning","standard cleaning"].includes(normalized) ? "cleaning" : normalized;
    if (!canonical) return null;
    const params = new URLSearchParams({select:"duration_minutes",location_id:"eq."+locationId,service:"eq."+canonical,limit:"1"});
    const [row] = await database("clinic_messenger_auto_booking_rules?"+params);
    const duration = row?.duration_minutes;
    return Number.isInteger(duration) && duration >= 5 && duration <= 180 ? duration : null;
  }

  function reserveMessengerAutoBooking(route, caseKey, turnKey, details, primary, backup) {
    return database("rpc/reserve_messenger_auto_booking", {
      method: "POST", body: JSON.stringify({
        p_account: route.account_id, p_location: route.location_id, p_event: caseKey, p_turn: turnKey,
        p_details: details, p_primary: primary, p_backup: backup
      })
    });
  }

  function finishMessengerAutoBookingConfirmation(route, caseKey, turnKey, sent, rejected = false) {
    return database("rpc/finish_messenger_auto_booking_confirmation", {
      method: "POST", body: JSON.stringify({
        p_account: route.account_id, p_location: route.location_id, p_event: caseKey, p_turn: turnKey, p_sent: sent,
        ...(rejected && { p_rejected: true })
      })
    });
  }

  function messengerPatientReschedule(route, pageId, senderId, input) {
    return database("rpc/messenger_patient_reschedule", {
      method: "POST", body: JSON.stringify({
        p_account: route.account_id, p_location: route.location_id, p_page: pageId, p_sender: senderId,
        p_reference: input.reference ?? null, p_version: input.version ?? null, p_service: input.service ?? null,
        p_event: input.eventKey ?? null, p_slot: input.slot ?? null,
        p_other_days: Boolean(input.otherDays),
        ...(Number.isInteger(input.laterOn) && { p_later_on: input.laterOn })
      })
    });
  }

  async function claimMessengerDelivery(locationId, enabledSince, contactChannels) {
    const [job] = await database("rpc/claim_clinic_messenger_delivery", {
      method: "POST", body: JSON.stringify({
        p_location: locationId, p_enabled_since: enabledSince, p_include_feedback: true, p_include_checkin: true,
        p_include_reminder_2h: true,
        ...(contactChannels?.length ? { p_contact_channels: contactChannels } : {})
      })
    });
    return job;
  }

  function setAppointmentReminder(route, pageId, senderId, eventKey, channel, contact, received) {
    return database("rpc/set_clinic_appointment_reminder", {
      method: "POST", body: JSON.stringify({
        p_account: route.account_id, p_location: route.location_id, p_page: pageId, p_sender: senderId,
        p_event: eventKey, p_channel: channel, p_contact: contact, p_received: new Date(received).toISOString()
      })
    });
  }

  function stopAppointmentReminders(route, pageId, senderId) {
    return database("rpc/stop_clinic_appointment_reminders", {
      method: "POST",
      body: JSON.stringify({ p_account: route.account_id, p_location: route.location_id, p_page: pageId, p_sender: senderId })
    });
  }

  async function staffMessengerConfirmation({ accountId, locationId, eventKey, revision }, initialBooking = false) {
    const filters = new URLSearchParams({
      select: "created_at", event_key: `eq.${eventKey}`, account_id: `eq.${accountId}`, location_id: `eq.${locationId}`,
      action: "eq.booked", recorded_action: initialBooking ? "eq.booked" : "eq.rescheduled", created_at: `eq.${revision}`
    });
    if (!initialBooking) filters.set("actor_user_id", "not.is.null");
    const [current] = await database("clinic_followup_states?" + filters);
    if (!current) return { status: "changed" };
    const key = { event_key: eventKey, revision: current.created_at, kind: "confirmation" };
    const status = await messengerConfirmationStatus(key);
    if (status && !(initialBooking && status === "rejected")) return { status };
    const rows = await database("rpc/clinic_messenger_due_deliveries", {
      method: "POST", body: JSON.stringify({
        p_location: locationId, p_enabled_since: current.created_at, p_event: eventKey
      })
    });
    const job = rows.find(row => row.kind === key.kind && row.revision === key.revision && row.account_id === accountId);
    return job ? { status: status || "ready", job } : { status: status ? "needs_review" : "unavailable" };
  }

  async function messengerConfirmationStatus(key) {
    const filters = new URLSearchParams({
      select: "state", event_key: `eq.${key.event_key}`, revision: `eq.${key.revision}`, kind: `eq.${key.kind}`
    });
    const [row] = await database("clinic_messenger_deliveries?" + filters);
    return row?.state;
  }

  async function claimStaffMessengerConfirmation(job, retryRejected = false) {
    const key = { event_key: job.event_key, revision: job.revision, kind: job.kind };
    if (retryRejected) {
      const filters = new URLSearchParams({ event_key: `eq.${key.event_key}`, revision: `eq.${key.revision}`,
        kind: `eq.${key.kind}`, state: "eq.rejected" });
      const rows = await database("clinic_messenger_deliveries?" + filters, {
        method: "PATCH", headers: { Prefer: "return=representation" },
        body: JSON.stringify({ state: "claimed", claimed_at: new Date().toISOString(), resolved_at: null })
      });
      return rows.length ? null : await messengerConfirmationStatus(key) || "claimed";
    }
    const rows = await database("clinic_messenger_deliveries?on_conflict=event_key,revision,kind", {
      method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(key)
    });
    return rows.length ? null : await messengerConfirmationStatus(key) || "claimed";
  }

  async function messengerDeliveryStillDue(job, enabledSince) {
    const due = await database("rpc/clinic_messenger_due_deliveries", {
      method: "POST", body: JSON.stringify({
        p_location: job.location_id, p_enabled_since: enabledSince, p_event: job.event_key
      })
    });
    return due.some(current => current.revision === job.revision && current.kind === job.kind &&
      current.page_id === job.page_id && current.sender_id === job.sender_id);
  }

  function resolveMessengerDelivery(job, state) {
    const filters = new URLSearchParams({
      event_key: "eq." + job.event_key, revision: "eq." + job.revision, kind: "eq." + job.kind, state: "eq.claimed"
    });
    return database("clinic_messenger_deliveries?" + filters, {
      method: "PATCH", body: JSON.stringify({ state, resolved_at: new Date().toISOString() })
    });
  }

  async function amendMessengerRequest(route, pageId, senderId, targetKey, changeKey, draft) {
    return database("rpc/amend_untouched_messenger_request", {
      method: "POST", body: JSON.stringify({
        target_account: route.account_id, target_location: route.location_id,
        target_page: pageId, target_sender: senderId, target_event: targetKey, change_event: changeKey,
        change_kind: draft.requestAction, new_service: draft.service || null, new_time: draft.requestedTime || null
      })
    });
  }

  function commentDraftPath(route, postId, filters) {
    const params = new URLSearchParams({
      account_id: `eq.${route.account_id}`, location_id: `eq.${route.location_id}`,
      channel: "eq.facebook_comment", kind: "eq.comment.draft",
      "details->>commentPilotPostId": `eq.${postId}`, ...filters
    });
    return `clinic_outcomes?${params}`;
  }

  async function commentDraft(route, postId, code, since) {
    const [row] = await database(commentDraftPath(route, postId, {
      select: "event_key", occurred_at: `gte.${since}`, "details->>commentPilotCode": `eq.${code}`, limit: "1"
    }));
    return Boolean(row);
  }

  async function commentDraftForReview(route, postId, eventKey) {
    const [row] = await database(commentDraftPath(route, postId, {
      select: "event_key,status,details", event_key: `eq.${eventKey}`, limit: "1"
    }));
    return row;
  }

  async function transitionCommentDraft(route, postId, eventKey, expected, status, details) {
    const path = commentDraftPath(route, postId, { select: "event_key", event_key: `eq.${eventKey}`, status: `eq.${expected}` });
    const [row] = await database(path, { method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status, details }) });
    return Boolean(row);
  }

  async function messengerTurn(key) {
    const [row] = await database(`clinic_messenger_turns?event_key=eq.${key}&limit=1`);
    return row;
  }

  async function recentMessengerTurn(conversationKey, { caseSince, withPreference = false,
    freshTestOnly = false, receivedAfter, skipTestControls = false } = {}) {
    const params = new URLSearchParams({
      conversation_key: `eq.${conversationKey}`,
      order: "received_at.desc,updated_at.desc,event_key", limit: "1",
      ...(caseSince ? { case_key: "not.is.null", received_at: `gte.${caseSince}` } : {}),
      ...(withPreference ? { "draft->>requestedTime": "neq." } : {}),
      ...(freshTestOnly ? { "draft->>freshTestControl": "eq.reset" } : {}),
      ...(receivedAfter ? { received_at: `gt.${receivedAfter}` } : {}),
      ...(skipTestControls ? { "draft->>freshTestControl": "is.null" } : {})
    });
    const [row] = await database(`clinic_messenger_turns?${params}`);
    return row;
  }

  async function messengerPageSendRestricted(route, pageId, since) {
    const params = new URLSearchParams({
      select: "event_key", account_id: `eq.${route.account_id}`, location_id: `eq.${route.location_id}`,
      channel: "eq.facebook_messenger", kind: "eq.inquiry.followup_needed",
      "details->>pageId": `eq.${pageId}`, "details->>messengerRestriction": "eq.true",
      occurred_at: `gte.${since}`, limit: "1"
    });
    const [row] = await database(`clinic_outcomes?${params}`);
    return Boolean(row);
  }

  async function recentMessengerReplies(conversationKey, after, before) {
    const params = new URLSearchParams({
      conversation_key: `eq.${conversationKey}`, state: "eq.sent",
      select: "reply:draft->>reply", "draft->>freshTestControl": "is.null",
      and: `(received_at.gt.${after},received_at.lt.${before})`,
      order: "received_at.desc,updated_at.desc,event_key", limit: "100"
    });
    const rows = await database(`clinic_messenger_turns?${params}`);
    return rows.map(row => row.reply).filter(reply => typeof reply === "string" && reply);
  }

  async function prepareMessengerTurn(turn) {
    const [row] = await database("clinic_messenger_turns?on_conflict=event_key", {
      method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(turn)
    });
    return row || await messengerTurn(turn.event_key);
  }

  async function updateMessengerTurn(key, expected, state, caseKey) {
    const rows = await database(`clinic_messenger_turns?event_key=eq.${key}&state=eq.${expected}`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ state, updated_at: new Date().toISOString(),
        ...(caseKey ? { case_key: caseKey } : {}) })
    });
    return rows.length > 0;
  }

  async function dispatchUrgentOperatorAlerts(send,batchSize=10) {
    const claims=await database("rpc/claim_urgent_ops_escalations",{method:"POST",body:JSON.stringify({batch_size:batchSize})});
    let accepted=0,failed=0;
    for(const row of claims){
      let ok=false;
      try {ok=await send(row.incident_key)===true;} catch {}
      const recorded=await database("rpc/finish_urgent_ops_escalation",{method:"POST",body:JSON.stringify({target_event:row.incident_key,target_claim:row.claim_token,accepted:ok})});
      if(!recorded) throw Error("Operator escalation claim no longer current");
      if(ok) accepted++; else failed++;
    }
    return {claimed:claims.length,accepted,failed};
  }

  async function recoverUrgentHandoffs(batchSize=20) {
    return database("rpc/recover_urgent_messenger_handoffs", {
      method:"POST",body:JSON.stringify({batch_size:Math.min(Math.max(batchSize,1),100)})
    });
  }

  async function dispatch(batchSize = 10) {
    if (!enabled || !resendKey || !fromEmail) {
      return { claimed: 0, sent: 0, failed: 0, reason: "email_not_configured" };
    }
    const rows = await database("rpc/claim_clinic_notifications", {
      method: "POST",
      body: JSON.stringify({ batch_size: Math.min(Math.max(batchSize, 1), 20) })
    });
    let sent = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        const workspaceUrl = new URL(islaStaging
          ? "https://codex-harborlight-visit-foll.clinicnet-web.pages.dev/clinic/"
          : "https://clinicnet.live/clinic/");
        if (islaStaging && row.account_id && row.location_id) {
          workspaceUrl.search = new URLSearchParams({
            view: "daily", account: row.account_id, location: row.location_id
          }).toString();
        }
        // The body is stable across retries, as required by Resend's idempotency key.
        const urgent = row.kind === "inquiry.followup_needed" && row.details?.urgentSafetyAlert === true;
        const email = {
          from: fromEmail,
          to: [row.notify_to],
          subject: urgent ? "Urgent: review Eden Clinic Workspace now" : row.account_id ? "New activity in your Eden Clinic Workspace" :
            `Eden: ${row.kind.replaceAll(".", " ")} - ${row.clinic_id}`,
          ...(row.account_id && {html:staffEmail({urgent,workspaceUrl:workspaceUrl.href})}),
          text: urgent ? `An urgent patient safety concern needs staff review. Sign in promptly to review the Messenger conversation: ${workspaceUrl.href}` : row.account_id
            ? `There is new activity for your clinic. Sign in to view it: ${workspaceUrl.href}`
            : [
            row.summary,
            `Clinic: ${row.clinic_id}`,
            `Channel: ${row.channel}`,
            `Status: ${row.status}`,
            `Patient: ${row.details?.patientName || "Not captured"}`,
            `Contact: ${row.details?.contact || "Not captured"}`,
            `Service: ${row.details?.service || "Not captured"}`,
            `Requested time: ${row.details?.requestedTime || "Not captured"}`,
            `Event: ${row.event_key}`
          ].join("\n")
        };
        const response = await fetchImpl("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${resendKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": row.event_key
          },
          body: JSON.stringify(email)
        });
        if (!response.ok) throw new Error(`Email HTTP ${response.status}`);
        await database(`clinic_outcomes?event_key=eq.${row.event_key}&notification_state=eq.sending`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            notification_state: "sent",
            notified_at: new Date().toISOString(),
            notification_error: null
          })
        });
        sent++;
      } catch (error) {
        failed++;
        await database(`clinic_outcomes?event_key=eq.${row.event_key}&notification_state=eq.sending`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            notification_state: "retry",
            notification_error: (row.notification_attempts >= 10 ? "Retry limit reached; needs operator review: " : "") + String(error.message).slice(0, 65)
          })
        });
      }
    }
    return { claimed: rows.length, sent, failed };
  }

  return { enabled, record, list, listBookings, tenantLocation, connectedLocation, activateWebsiteConnection, recordDemoInquiry,
    clinicGoogleCalendar, saveClinicGoogleCalendar,
    nativeCalendar, edenScheduleActive, activateEdenSchedule, edenBusy, edenAppointment, bookEdenSchedule,
    calendarBookingRules, saveCalendarBookingRules, calendarPilotReservedSlots, calendarPilotClaim,
    claimCalendarPilotSlot, renewCalendarPilotAttempt, releaseCalendarPilotAttempt,
    provisionVoiceConnection, voiceLocation, activateVoiceConnection, dispatch, recoverUrgentHandoffs, dispatchUrgentOperatorAlerts,
    provisionMessengerConnection, messengerLocation, messengerPaused, activateMessengerConnection: activateVoiceConnection, commentDraft,
    commentDraftForReview, transitionCommentDraft,
    saveMessengerCredential, messengerCredential, saveMessengerFacts, messengerSelfServiceRoutes, reserveMessengerPage,
    updateMessengerSetup, touchMessengerTestConnection, activateMessengerSelfService, saveMessengerPageChoice, messengerPageChoice,
    messengerPatientReschedule, messengerAutoBookingAvailable, messengerAutoBookingDuration, reserveMessengerAutoBooking, finishMessengerAutoBookingConfirmation, claimMessengerDelivery, staffMessengerConfirmation, claimStaffMessengerConfirmation, messengerDeliveryStillDue, resolveMessengerDelivery, setAppointmentReminder, stopAppointmentReminders,
    messengerCase, messengerCancellationBookings, recordMessengerVisitResponse, amendMessengerRequest, messengerTurn, recentMessengerTurn, messengerPageSendRestricted, recentMessengerReplies, prepareMessengerTurn, updateMessengerTurn };
}

module.exports = { outcomeKey, hasOpsAccess, parseAlertEmails, createOutcomeLedger };
