const { createCipheriv, createDecipheriv, createHash, randomBytes } = require("node:crypto");

const redirectUri = "https://codex-ask-eden-preview.clinicnet-web.pages.dev/clinic/";
const scopes = ["calendar.calendarlist.readonly", "calendar.events", "calendar.events.freebusy"]
  .map(scope => "https://www.googleapis.com/auth/" + scope);

function googleError(status) {
  return Object.assign(new Error("Google Calendar connection could not be verified"), { status });
}

function createClinicGoogleCalendar({ clientId, clientSecret, encryptionKey, ledger, fetchImpl = fetch, now = Date.now }) {
  const enabled = Boolean(clientId && clientSecret && /^[a-f0-9]{64}$/i.test(encryptionKey || ""));
  if (!enabled) return { enabled };
  const key = Buffer.from(encryptionKey, "hex");

  function seal(data, context) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
    return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
  }

  function open(token, context) {
    try {
      if (typeof token !== "string" || token.length > 12000) throw googleError(400);
      const parts = token.split(".");
      if (parts.length !== 3) throw googleError(400);
      const [iv, tag, bytes] = parts.map(part => Buffer.from(part, "base64url"));
      if (iv.length !== 12 || tag.length !== 16) throw googleError(400);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(tag);
      const data = JSON.parse(Buffer.concat([decipher.update(bytes), decipher.final()]).toString("utf8"));
      if (!Number.isFinite(data.exp) || data.exp <= now()) throw googleError(400);
      return data;
    } catch { throw googleError(400); }
  }

  const context = (kind, owner, location) => `google-calendar:${kind}:${owner}:${location}`;

  function start(owner, location) {
    const verifier = randomBytes(32).toString("base64url");
    const state = "eden-google." + seal({ verifier, exp: now() + 10 * 60_000 }, context("oauth", owner, location));
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: clientId, response_type: "code", redirect_uri: redirectUri,
      scope: scopes.join(" "), access_type: "offline", prompt: "consent", state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"
    });
    return { url: url.href, state };
  }

  async function token(parameters) {
    const response = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST", body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...parameters }),
      signal: AbortSignal.timeout(6000)
    });
    if (!response.ok) throw googleError(response.status === 400 || response.status === 401 ? 422 : 503);
    const data = await response.json();
    if (!data.access_token) throw googleError(503);
    return data;
  }

  async function google(access, path, body) {
    const response = await fetchImpl("https://www.googleapis.com/calendar/v3" + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + access, "Content-Type": "application/json" },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(6000)
    });
    if (!response.ok) throw googleError([401, 403, 404].includes(response.status) ? 422 : 503);
    return response.json();
  }

  function writable(entry) {
    return entry?.id && (entry.accessRole === "owner" || entry.accessRole === "writer") && !entry.deleted;
  }

  function describe(entry) {
    return { id: entry.id, name: entry.summaryOverride || entry.summary || "Google Calendar", timeZone: entry.timeZone };
  }

  async function finish(owner, location, state, code) {
    if (typeof state !== "string" || !state.startsWith("eden-google.") ||
        typeof code !== "string" || !code || code.length > 8192) throw googleError(400);
    const { verifier } = open(state.slice("eden-google.".length), context("oauth", owner, location));
    const data = await token({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
    if (!data.refresh_token || !scopes.every(scope => data.scope?.split(" ").includes(scope))) throw googleError(422);
    const calendars = [];
    let pageToken = "";
    do {
      const params = new URLSearchParams({ minAccessRole: "writer", maxResults: "250", showHidden: "true" });
      if (pageToken) params.set("pageToken", pageToken);
      const page = await google(data.access_token, "/users/me/calendarList?" + params);
      calendars.push(...(page.items || []).filter(writable).map(describe));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return { calendars, selection: seal({ refreshToken: data.refresh_token, exp: now() + 10 * 60_000 },
      context("select", owner, location)) };
  }

  async function select(owner, location, selection, calendarId) {
    if (typeof calendarId !== "string" || !calendarId || calendarId.length > 1024) throw googleError(400);
    const { refreshToken } = open(selection, context("select", owner, location));
    const { access_token: access } = await token({ grant_type: "refresh_token", refresh_token: refreshToken });
    const entry = await google(access, "/users/me/calendarList/" + encodeURIComponent(calendarId));
    if (!writable(entry) || entry.id !== calendarId) throw googleError(422);
    const probe = await google(access, "/freeBusy", {
      timeMin: new Date(now()).toISOString(), timeMax: new Date(now() + 60_000).toISOString(), items: [{ id: calendarId }]
    });
    const availability = probe.calendars?.[calendarId];
    if (!Array.isArray(availability?.busy) || availability.errors?.length) throw googleError(422);
    const calendar = describe(entry);
    await ledger.saveClinicGoogleCalendar(location, {
      calendar_id: calendar.id, calendar_name: calendar.name, time_zone: calendar.timeZone ?? null,
      credential: seal({ refreshToken }, context("credential", "", location))
    });
    return { name: calendar.name, timeZone: calendar.timeZone };
  }

  return { enabled, start, finish, select };
}

module.exports = { createClinicGoogleCalendar };
