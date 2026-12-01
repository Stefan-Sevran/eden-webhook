const { outcomeKey } = require("./outcome-ledger");
const { createHmac, randomUUID, timingSafeEqual } = require("node:crypto");
const { defaultBookingRules, validateBookingRules, toMinutes } = require("./calendar-booking-rules");

const SERVICE = "Initial consultation";
const TIME_ZONE = "Asia/Manila";
const DAY_MS = 24 * 60 * 60_000;
const MANILA_OFFSET = 8 * 60 * 60_000;

function pilotSlots(now, rules) {
  const local = new Date(now + MANILA_OFFSET);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const slots = [];
  for (let day = 0; day < 7; day++) {
    const date = new Date(midnight + day * DAY_MS);
    if (!rules.weekdays.includes(date.getUTCDay())) continue;
    const windows = rules.breakStartsAt
      ? [[rules.opensAt, rules.breakStartsAt], [rules.breakEndsAt, rules.closesAt]]
      : [[rules.opensAt, rules.closesAt]];
    for (const [opens, closes] of windows) {
      for (let minute = toMinutes(opens); minute + rules.durationMinutes <= toMinutes(closes); minute += rules.durationMinutes) {
        const start = date.getTime() + minute * 60_000 - MANILA_OFFSET;
        if (start > now && start >= now + rules.minimumNoticeMinutes * 60_000) slots.push(new Date(start).toISOString());
      }
    }
  }
  return slots;
}

function endOf(start, durationMinutes) {
  return new Date(Date.parse(start) + durationMinutes * 60_000).toISOString();
}

function isBusy(start, end, intervals) {
  return intervals.some(interval => Date.parse(interval.start) < Date.parse(end) &&
    Date.parse(interval.end) > Date.parse(start));
}

function bookingError(status, message) {
  return Object.assign(new Error(message), { status });
}

function createPearlSmilePatientLinks({ secret, target, now = Date.now }) {
  const enabled = typeof secret === "string" && secret.length >= 32;
  const lifetime = 60 * 60_000;
  const sign = payload => createHmac("sha256", secret)
    .update(`pearlsmile-patient-v1:${target.accountId}:${target.locationId}:${payload}`)
    .digest();

  function create() {
    const payload = `${randomUUID()}.${now() + lifetime}`;
    return `${payload}.${sign(payload).toString("base64url")}`;
  }

  function read(token) {
    if (!enabled || typeof token !== "string") return null;
    const match = /^([a-f0-9-]{36})\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!match) return null;
    const [, requestId, expiry, signature] = match;
    if (Number(expiry) <= now() ||
        !timingSafeEqual(sign(`${requestId}.${expiry}`), Buffer.from(signature, "base64url"))) return null;
    return requestId;
  }

  return { enabled, create, read };
}

function createGooglePilotCalendar({ calendarId, clientId, clientSecret, refreshToken,
  summary = "PearlSmile test · Initial consultation", fetchImpl = fetch }) {
  const enabled = [calendarId, clientId, clientSecret, refreshToken].every(Boolean);
  const path = "/calendars/" + encodeURIComponent(calendarId) + "/events";
  let token;
  let expiresAt = 0;

  async function accessToken() {
    if (token && Date.now() < expiresAt) return token;
    const response = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret,
        refresh_token: refreshToken, grant_type: "refresh_token" }),
      signal: AbortSignal.timeout(6000)
    });
    if (!response.ok) throw new Error(`Google Calendar token HTTP ${response.status}`);
    const data = await response.json();
    if (!data.access_token) throw new Error("Google Calendar token missing");
    token = data.access_token;
    expiresAt = Date.now() + Math.max(0, Number(data.expires_in) - 60) * 1000;
    return token;
  }

  async function request(route, body) {
    return fetchImpl("https://www.googleapis.com/calendar/v3" + route, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + (await accessToken()), "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(6000)
    });
  }

  async function busy(timeMin, timeMax) {
    const response = await request("/freeBusy", { timeMin, timeMax, items: [{ id: calendarId }] });
    if (!response.ok) throw new Error(`Google Calendar availability HTTP ${response.status}`);
    const result = (await response.json()).calendars?.[calendarId];
    if (result?.errors?.length || !Array.isArray(result?.busy) ||
        result.busy.some(interval => !Number.isFinite(Date.parse(interval.start)) ||
          !Number.isFinite(Date.parse(interval.end)))) {
      throw new Error("Google Calendar did not return usable availability");
    }
    return result.busy;
  }

  async function read(id) {
    const response = await request(path + "/" + id);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Google Calendar read HTTP ${response.status}`);
    return response.json();
  }

  async function insert(id, requestId, startsAt, endsAt, service = SERVICE) {
    const response = await request(path + "?sendUpdates=none", {
      id, summary: summary.replace(/Initial consultation$/, () => service),
      start: { dateTime: startsAt, timeZone: TIME_ZONE },
      end: { dateTime: endsAt, timeZone: TIME_ZONE },
      extendedProperties: { private: { edenPilotRequest: requestId } }
    });
    if (response.status === 409) return read(id);
    if (!response.ok) throw new Error(`Google Calendar write HTTP ${response.status}`);
    return response.json();
  }

  return { enabled, busy, read, insert };
}

function createPearlSmileCalendarPilot({ calendar, ledger, target,
  summary = "PearlSmile Cebu test · Initial consultation", now = Date.now }) {
  const enabled = Boolean(calendar.enabled && ledger.enabled);
  const readRules = async () => validateBookingRules(await ledger.calendarBookingRules(target.locationId) ?? defaultBookingRules);

  async function availability(date) {
    if (date !== undefined && (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
      throw bookingError(400, "Choose a valid consultation date.");
    }
    const rules = await readRules();
    const { service, durationMinutes } = rules;
    const slots = pilotSlots(now(), rules).filter(start => !date ||
      new Date(Date.parse(start) + MANILA_OFFSET).toISOString().startsWith(date));
    if (!slots.length) return { service, durationMinutes, timeZone: TIME_ZONE, slots: [] };
    const end = endOf(slots.at(-1), durationMinutes);
    const [busy, reserved] = await Promise.all([
      calendar.busy(slots[0], end),
      ledger.calendarPilotReservedSlots(target.locationId, slots[0], end)
    ]);
    const blocked = [...busy, ...reserved];
    return { service, durationMinutes, timeZone: TIME_ZONE,
      slots: slots.filter(slot => !isBusy(slot, endOf(slot, durationMinutes), blocked)) };
  }

  async function book(start, requestId, channel = "website_chat", expected, patientName) {
    const timestamp = Date.parse(start);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== start) {
      throw bookingError(409, "Choose a fresh consultation time.");
    }
    const rules = await readRules();
    const eligible = current => pilotSlots(now(), current).includes(start) &&
      (!expected || (expected.service === current.service && expected.durationMinutes === current.durationMinutes));
    const bookable = eligible(rules);
    const proposedEnd = endOf(start, rules.durationMinutes);
    const id = outcomeKey("pearlsmile-calendar-v1", target.locationId, start);

    // Preserve the same claim and event identity through retries, including an
    // ambiguous Calendar response or a failure writing to the activity ledger.
    const existing = await ledger.calendarPilotClaim(target.locationId, start);
    if (!existing && !bookable) throw bookingError(409, "Choose a fresh consultation time.");
    if (!existing && isBusy(start, proposedEnd, await calendar.busy(start, proposedEnd))) {
      throw bookingError(409, "That time is taken. Choose another slot.");
    }
    const newAttempt = !existing && await ledger.claimCalendarPilotSlot(target.locationId, start, requestId, proposedEnd, rules.service);
    const claim = newAttempt ? { requestId, end: proposedEnd, service: rules.service }
      : existing || await ledger.calendarPilotClaim(target.locationId, start);
    if (claim?.requestId !== requestId) throw bookingError(409, "That time is taken. Choose another slot.");
    const { end, service } = claim;

    let event = await calendar.read(id);
    if (!event) {
      const attempt = newAttempt || await ledger.renewCalendarPilotAttempt(target.locationId, start, requestId);
      if (!attempt) {
        throw bookingError(503, "Still checking that reservation. Try the same time again shortly.");
      }
      if (isBusy(start, end, await calendar.busy(start, end))) {
        // Another attempt with this same request may have just completed.
        event = await calendar.read(id);
        if (!event) {
          await ledger.releaseCalendarPilotAttempt(target.locationId, start, requestId, attempt);
          throw bookingError(409, "That time is taken. Choose another slot.");
        }
      } else {
        const latest = await readRules();
        if (!eligible(latest) || end !== endOf(start, latest.durationMinutes) || service !== latest.service) {
          await ledger.releaseCalendarPilotAttempt(target.locationId, start, requestId, attempt);
          throw bookingError(409, "Choose a fresh consultation time.");
        }
        event = await calendar.insert(id, requestId, start, end, service);
      }
    }
    if (event?.id !== id || event.status !== "confirmed" ||
        event.extendedProperties?.private?.edenPilotRequest !== requestId ||
        Date.parse(event.start?.dateTime) !== Date.parse(start) ||
        Date.parse(event.end?.dateTime) !== Date.parse(end)) {
      throw new Error("Google Calendar did not acknowledge the expected booking");
    }

    await ledger.record({
      event_key: id, account_id: target.accountId, location_id: target.locationId, clinic_id: target.locationId,
      channel, kind: "booking.updated", status: "CONFIRMED",
      summary: summary.replace(/Initial consultation$/, () => service),
      details: { bookingId: id, demo: true, service,
        ...(channel === "staff_booking" && patientName && { patientName }),
        appointmentAt: start, appointmentEndsAt: end, calendarEventId: id }
    });
    return { status: "CONFIRMED", service, start, end, timeZone: TIME_ZONE,
      accountId: target.accountId, locationId: target.locationId };
  }

  return { enabled, availability, book, readRules };
}

function createSwitchableCalendar({ google, ledger, target, now = Date.now }) {
  const { accountId, locationId } = target;
  const isEden = () => ledger.edenScheduleActive(locationId);

  async function availability(date) {
    if (!await isEden()) return { ...await google.availability(date), source: "google" };
    if (date !== undefined && (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
      throw bookingError(400, "Choose a valid appointment date.");
    }
    const rules = await google.readRules();
    const { service, durationMinutes } = rules;
    const candidates = pilotSlots(now(), rules).filter(start => !date ||
      new Date(Date.parse(start) + MANILA_OFFSET).toISOString().startsWith(date));
    const busy = candidates.length
      ? await ledger.edenBusy(locationId, candidates[0], endOf(candidates.at(-1), durationMinutes))
      : [];
    return { source: "eden", service, durationMinutes, timeZone: TIME_ZONE,
      slots: candidates.filter(start => !isBusy(start, endOf(start, durationMinutes), busy)) };
  }

  async function book(start, requestId, channel = "website_chat", expected, patientName) {
    const source = await isEden() ? "eden" : "google";
    if ((expected?.source ?? "google") !== source) throw bookingError(409, "Check availability again for the current calendar.");
    if (source === "google") return google.book(start, requestId, channel, expected, patientName);
    const { service, durationMinutes } = expected;
    if (!Number.isInteger(durationMinutes) || typeof service !== "string" || !Number.isFinite(Date.parse(start)) ||
        new Date(start).toISOString() !== start) throw bookingError(409, "Choose a fresh appointment time.");
    const previous = await ledger.edenAppointment(locationId, requestId);
    if (!previous) {
      const rules = await google.readRules();
      if (rules.service !== service || rules.durationMinutes !== durationMinutes || !pilotSlots(now(), rules).includes(start)) {
        throw bookingError(409, "Choose a fresh appointment time.");
      }
    }
    const entry = await ledger.bookEdenSchedule({
      p_location: locationId, p_id: requestId, p_channel: channel,
      p_title: patientName || "Test Patient", p_service: service, p_start: start, p_minutes: durationMinutes
    });
    return { status: "CONFIRMED", start: new Date(entry.starts_at).toISOString(),
      end: new Date(entry.ends_at).toISOString(), service: entry.service, timeZone: TIME_ZONE, accountId, locationId };
  }

  return { enabled: google.enabled, availability, book, readRules: google.readRules, isEden };
}

module.exports = { createGooglePilotCalendar, createPearlSmileCalendarPilot, createPearlSmilePatientLinks, createSwitchableCalendar };
