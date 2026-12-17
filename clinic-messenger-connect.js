const { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");
const { isUuid } = require("./clinic-tenant");
const { pageNumber } = require("./clinic-messenger");

const pilot = Object.freeze({
  accountId: "76d85891-181d-4b99-a427-dd4dbc680e8a",
  locationId: "b865c71a-e9f1-4b09-acb5-0b5043ab4307",
  pageId: "1020927517779945",
  clinicName: "Glow Aesthetics Manila",
  pageUrl: "https://www.facebook.com/profile.php?id=61590069232706",
  facts: "This is a test clinic in Manila. Use fictional facial consultation requests for the pilot. Staff confirm prices, hours, and appointment availability."
});
const productionRedirectUri = "https://clinicnet.live/clinic/";
const statePrefix = "eden-messenger";
const stateDuration = 10 * 60 * 1000;
const testDuration = 30 * 60 * 1000;
const clinicPriceCurrencies = new Set(["PHP", "THB", "USD", "SGD", "MYR", "EUR", "GBP", "AUD", "CAD", "IDR", "VND"]);
const factsFields = ["services", "hours", "address", "bookingRules"];
const graphBase = "https://graph.facebook.com/v25.0/";
const tokenFormat = /^[a-zA-Z0-9_-]{20,4096}$/;

function connectionError(status, message) {
  return Object.assign(new Error(message), { status, messengerSetupMessage: message });
}

function parseMessengerPilots(raw, reservedPageIds, defaultTargets = [pilot]) {
  const additional = raw ? JSON.parse(raw) : [];
  if (!Array.isArray(additional)) throw Error("Expected a list of Messenger pilot locations");
  const pages = new Set(reservedPageIds);
  const locations = new Map();
  for (const candidate of [...defaultTargets, ...additional]) {
    if (!candidate || !isUuid(candidate.accountId) || !isUuid(candidate.locationId) ||
        typeof candidate.pageId !== "string" || !pageNumber.test(candidate.pageId) ||
        typeof candidate.clinicName !== "string" || !candidate.clinicName.trim() || candidate.clinicName.length > 120 ||
        typeof candidate.facts !== "string" || !candidate.facts.trim() || candidate.facts.length > 6000 ||
        pages.has(candidate.pageId) || locations.has(candidate.locationId)) {
      throw Error("Invalid or duplicate Messenger pilot location");
    }
    const { accountId, locationId, pageId, clinicName, facts } = candidate;
    const pageUrl = candidate.pageUrl ? new URL(candidate.pageUrl) : null;
    if (pageUrl && (pageUrl.origin !== "https://www.facebook.com" || pageUrl.username || pageUrl.password)) {
      throw Error("Expected a public Facebook Page URL");
    }
    pages.add(candidate.pageId);
    locations.set(locationId, { accountId, locationId, pageId, clinicName, facts, pageUrl: pageUrl?.href });
  }
  return locations;
}

function createMessengerConnect({ appId, appSecret, configId, encryptionKey, ledger,
  clinicTenantApi, messenger, pilots = new Map([[pilot.locationId, pilot]]), guidedMessengerSetup = false,
  configuredPilot, calendarTestLocationIds = new Set(), selfService = false, reservedPageIds = [],
  redirectUri = productionRedirectUri,
  fetchImpl = fetch, now = Date.now }) {
  const enabled = Boolean(/^\d{5,30}$/.test(appId || "") && appSecret &&
    /^\d{5,30}$/.test(configId || "") && /^[a-f0-9]{64}$/i.test(encryptionKey || "") &&
    ledger.enabled && clinicTenantApi.enabled);
  const key = enabled ? Buffer.from(encryptionKey, "hex") : null;
  const selfServiceEnabled = enabled && selfService;
  const reservedPages = new Set([...reservedPageIds, ...[...pilots.values()].map(page => page.pageId), configuredPilot?.pageId]);

  async function isAdmin(req, accountId) {
    const filter = new URLSearchParams({
      select: "role", user_id: "eq." + req.clinicUserId, account_id: "eq." + accountId
    });
    const [membership] = await clinicTenantApi.request(req.clinicToken, "clinic_memberships?" + filter);
    return ["owner", "admin"].includes(membership?.role);
  }

  async function setups(req) {
    const accountId = req.query.accountId;
    if (!isUuid(accountId)) throw connectionError(400, "Invalid clinic account");
    const configured = configuredPilot?.accountId === accountId ? [{
      locationId: configuredPilot.locationId, clinicName: configuredPilot.clinicName,
      pageUrl: `https://www.facebook.com/${configuredPilot.pageId}`, preconfigured: true
    }] : [];
    const targets = enabled ? [...pilots.values()].filter(target => target.accountId === accountId &&
      target.locationId !== configuredPilot?.locationId) : [];
    if ((!configured.length && !targets.length && !selfServiceEnabled) || !await isAdmin(req, accountId)) return [];
    const selfServiceLocations = selfServiceEnabled ? await selfServiceSetups(req, accountId) : [];
    if (!guidedMessengerSetup || !targets.length) {
      return [...configured, ...selfServiceLocations, ...targets.map(({ locationId, clinicName, pageUrl }) => ({
        locationId, clinicName, pageUrl, ...(calendarTestLocationIds.has(locationId) && { calendarTest: true })
      }))];
    }
    const filter = new URLSearchParams({ select: "id,messenger_facts", account_id: "eq." + accountId });
    const locations = await clinicTenantApi.request(req.clinicToken, "clinic_locations?" + filter);
    return [...configured, ...selfServiceLocations, ...targets.map(({ locationId, pageId, clinicName, pageUrl }) => ({
      locationId, clinicName, pageUrl: pageUrl || `https://www.facebook.com/${pageId}`,
      facts: locations.find(location => location.id === locationId)?.messenger_facts ?? null
    }))];
  }

  async function selfServiceSetups(req, accountId) {
    const filter = new URLSearchParams({ select: "id,name,messenger_facts", account_id: "eq." + accountId });
    const [locations, routes] = await Promise.all([
      clinicTenantApi.request(req.clinicToken, "clinic_locations?" + filter),
      ledger.messengerSelfServiceRoutes({ account_id: "eq." + accountId })
    ]);
    return locations.filter(location => !pilots.has(location.id) && location.id !== configuredPilot?.locationId)
      .map(location => {
        const route = routes.find(row => row.location_id === location.id);
        const setup = route?.clinic_messenger_self_service;
        return { selfService: true, locationId: location.id, clinicName: location.name, facts: location.messenger_facts,
          ...(route && { pageUrl: `https://www.facebook.com/${route.external_id}`, selfServiceStatus: route.status, updatedAt: route.updated_at }),
          webhookVerified: Boolean(setup?.webhook_verified), testPassed: Boolean(setup?.test_passed) };
      });
  }

  async function requirePilotAdmin(req) {
    if (!enabled) throw connectionError(503, "Messenger browser connection is unavailable");
    const target = pilots.get(req.body?.locationId);
    if (!target || req.body?.accountId !== target.accountId) {
      throw connectionError(403, "Messenger is unavailable for this location");
    }
    if (!await isAdmin(req, target.accountId)) {
      throw connectionError(403, "Messenger connection requires a clinic admin");
    }
    return target;
  }

  async function requireSetupAdmin(req) {
    const { accountId, locationId } = req.body || {};
    if (pilots.has(locationId) || !selfServiceEnabled) return requirePilotAdmin(req);
    if (!isUuid(accountId) || !isUuid(locationId) || !await isAdmin(req, accountId)) {
      throw connectionError(403, "Messenger connection requires a clinic admin");
    }
    const filter = new URLSearchParams({ select: "id", id: "eq." + locationId, account_id: "eq." + accountId });
    const [location] = await clinicTenantApi.request(req.clinicToken, "clinic_locations?" + filter);
    if (!location) throw connectionError(403, "Messenger is unavailable for this location");
    return { accountId, locationId, selfService: true };
  }

  async function selfServiceSetup(target) {
    const [route] = await ledger.messengerSelfServiceRoutes({
      account_id: "eq." + target.accountId, location_id: "eq." + target.locationId
    });
    return route;
  }

  async function resolveSelfServicePage(pageId) {
    if (!selfServiceEnabled || !pageNumber.test(pageId) || reservedPages.has(pageId)) return null;
    const routes = await ledger.messengerSelfServiceRoutes({ external_id: "eq." + pageId, limit: "2" });
    const [route] = routes;
    if (routes.length !== 1 || !route.clinic_messenger_self_service.webhook_verified) return null;
    return { accountId: route.account_id, locationId: route.location_id, pageId, selfService: true,
      setupId: route.clinic_messenger_self_service.setup_id, facts: "" };
  }

  async function markSelfServiceTest(route, page, received = now()) {
    if (!await ledger.updateMessengerSetup(route.id, page.setupId, { test_passed: true })) {
      throw connectionError(409, "Messenger setup changed. Run another test.");
    }
    await ledger.touchMessengerTestConnection(route, new Date(received).toISOString());
  }

  async function activate(req) {
    const target = await requireSetupAdmin(req);
    if (!target.selfService) throw connectionError(403, "Use the existing Messenger connection for this location");
    const setup = await selfServiceSetup(target);
    const route = setup && await ledger.messengerLocation(setup.external_id, target);
    if (!hasApprovedFacts(route?.location.messenger_facts) || !await ledger.activateMessengerSelfService(target)) {
      throw connectionError(409, "Save your clinic facts and finish the private Messenger test first");
    }
    return { status: "connected" };
  }

  const requiredPermissions = ["pages_messaging", "pages_manage_metadata"];

  async function authorizedPages(userToken) {
    const debug = new URL("debug_token", graphBase);
    debug.searchParams.set("input_token", userToken);
    const response = await fetchImpl(debug, {
      headers: { Authorization: "Bearer " + appId + "|" + appSecret },
      redirect: "error", signal: AbortSignal.timeout(8000)
    });
    const { data } = await response.json().catch(() => ({}));
    if (!response.ok || !data?.is_valid || String(data.app_id) !== appId ||
        !requiredPermissions.every(scope => data.scopes?.includes(scope))) {
      throw connectionError(422, "Facebook did not grant Messenger setup permissions. Reconnect and allow access.");
    }
    const permits = pageId => requiredPermissions.every(scope => {
      const entries = (data.granular_scopes || []).filter(entry => entry.scope === scope);
      return !entries.length || entries.some(entry => !entry.target_ids || entry.target_ids.map(String).includes(pageId));
    });
    return (await messenger.listManagedPages(userToken))
      .filter(page => !reservedPages.has(page.id) && permits(page.id));
  }

  async function finishSelfService(req, target, userToken) {
    const pages = await authorizedPages(userToken);
    if (!pages.length) throw connectionError(422, "Facebook did not grant access to an eligible Page. Reconnect and select your clinic’s Page.");
    const choiceId = randomUUID();
    const binding = JSON.stringify([target.accountId, target.locationId, req.clinicUserId, choiceId]);
    await ledger.saveMessengerPageChoice({
      location_id: target.locationId, account_id: target.accountId, owner_id: req.clinicUserId,
      choice_id: choiceId, expires_at: new Date(now() + stateDuration).toISOString(),
      ciphertext: seal(JSON.stringify({ userToken, ids: pages.map(page => page.id) }), binding)
    });
    return { status: "choose_page", choiceId, pages };
  }

  async function choosePage(req) {
    const target = await requireSetupAdmin(req);
    const { choiceId, pageId } = req.body;
    if (!target.selfService || !isUuid(choiceId) || typeof pageId !== "string" || !pageNumber.test(pageId)
        || reservedPages.has(pageId)) throw connectionError(400, "Select a Page returned by Facebook");
    const choice = await ledger.messengerPageChoice(target, req.clinicUserId, choiceId);
    if (!choice || Date.parse(choice.expires_at) <= now()) {
      throw connectionError(409, "Your Page selection expired. Connect Facebook again.");
    }
    const binding = JSON.stringify([target.accountId, target.locationId, req.clinicUserId, choiceId]);
    const { userToken, ids } = JSON.parse(unseal(choice.ciphertext, binding));
    if (!ids.includes(pageId)) throw connectionError(403, "Facebook did not authorize that Page for this connection");
    const pageToken = await messenger.getPageToken(pageId, userToken).catch(() => null);
    if (!tokenFormat.test(pageToken || "")) throw connectionError(422, "Facebook did not issue access to this Page");
    if (!await messenger.verifyPageIdentity(pageId, { pageToken }).catch(() => false)) {
      throw connectionError(422, "Facebook could not verify the selected Page");
    }
    const setupId = randomUUID();
    const connectionId = await ledger.reserveMessengerPage({ ...target, pageId },
      seal(pageToken, target.locationId + ":" + pageId), setupId);
    if (!connectionId) throw connectionError(409, "This Page or location already has a Messenger connection. Contact Eden for help moving it.");
    if (!await messenger.verifyPage(pageId, { pageToken }, { subscribe: true }).catch(() => false)) {
      throw connectionError(422, "Facebook could not finish connecting Messenger. Try again with the same Page.");
    }
    if (!await ledger.updateMessengerSetup(connectionId, setupId, { webhook_verified: true })) {
      throw connectionError(409, "Messenger setup changed. Check the connection and try again.");
    }
    await ledger.messengerPageChoice(target, req.clinicUserId, choiceId, true);
    return { status: "verifying" };
  }

  async function saveFacts(req) {
    const target = await requireSetupAdmin(req);
    if (!target.selfService && !guidedMessengerSetup) throw connectionError(503, "Guided Messenger setup is unavailable");
    const facts = {};
    for (const field of factsFields) {
      const value = req.body.facts?.[field];
      if (typeof value !== "string" || !value.trim() || value.length > 900) {
        throw connectionError(400, "Each clinic fact must contain 1 to 900 characters");
      }
      facts[field] = value.trim();
    }
    const { language, bookingMode, currency, additionalDetails } = req.body.facts;
    if (currency !== undefined && currency !== "" && !clinicPriceCurrencies.has(currency)) {
      throw connectionError(400, "Choose a supported price currency");
    }
    if (additionalDetails !== undefined && (typeof additionalDetails !== "string" || additionalDetails.length > 3000)) {
      throw connectionError(400, "Additional clinic details must contain at most 3000 characters");
    }
    if (currency !== undefined) facts.currency = currency;
    if (additionalDetails?.trim()) facts.additionalDetails = additionalDetails.trim();
    if (language !== undefined && (typeof language !== "string" || language.length > 120)) {
      throw connectionError(400, "Invalid preferred language");
    }
    if (bookingMode !== undefined && !["request", "information"].includes(bookingMode)) {
      throw connectionError(400, "Invalid appointment handling");
    }
    if (language?.trim()) facts.language = language.trim();
    if (bookingMode) facts.bookingMode = bookingMode;
    const saved = await ledger.saveMessengerFacts(target, {
      ...facts, profileApprovedAt: new Date(now()).toISOString()
    });
    if (!saved) throw connectionError(404, "Clinic location not found");
    return { facts: saved };
  }

  function testSignature(value, target) {
    return createHmac("sha256", key)
      .update(JSON.stringify(["messenger-setup-test", value, target.accountId, target.locationId, target.pageId, ...(target.selfService ? [target.setupId] : [])]))
      .digest("base64url");
  }

  function hasApprovedFacts(facts) {
    return factsFields.every(field => typeof facts?.[field] === "string" && facts[field].trim());
  }

  async function startTest(req) {
    const target = await requireSetupAdmin(req);
    if (!target.selfService && !guidedMessengerSetup) throw connectionError(503, "Guided Messenger setup is unavailable");
    if (target.selfService) {
      const setup = await selfServiceSetup(target);
      if (!setup?.clinic_messenger_self_service.webhook_verified) {
        throw connectionError(409, "Connect the Facebook Page before sending a test");
      }
      target.pageId = setup.external_id;
      target.setupId = setup.clinic_messenger_self_service.setup_id;
    }
    const route = await ledger.messengerLocation(target.pageId, target);
    if (!route || !hasApprovedFacts(route.location.messenger_facts)) {
      throw connectionError(409, "Save your clinic details and connect the Facebook Page before sending a test");
    }
    const expiresAt = now() + testDuration;
    const testId = randomBytes(12).toString("base64url");
    const value = `${expiresAt}.${testId}`;
    return { testId, expiresAt, message: `EDEN SETUP TEST ${value}.${testSignature(value, target)}` };
  }

  function readSetupTest(text, pageId, page, received) {
    const target = page.selfService ? page : pilots.get(page.locationId);
    const match = /^EDEN SETUP TEST ((\d{13})\.([a-zA-Z0-9_-]{16}))\.([a-zA-Z0-9_-]{43})$/.exec(text || "");
    if (!enabled || !(page.selfService ? selfServiceEnabled : guidedMessengerSetup) || !target || target.pageId !== pageId || target.accountId !== page.accountId || !match) return null;
    const expiry = Number(match[2]);
    if (received < expiry - testDuration - 60000 || received > expiry) return null;
    return timingSafeEqual(Buffer.from(match[4]), Buffer.from(testSignature(match[1], target))) ? match[3] : null;
  }

  function signature(value, userId, locationId) {
    return createHmac("sha256", key).update(JSON.stringify(["messenger-state", value, userId, locationId]))
      .digest("base64url");
  }

  async function start(req) {
    if (configuredPilot && req.body?.locationId === configuredPilot.locationId) {
      const { accountId, pageId } = configuredPilot;
      if (req.body.accountId !== accountId || !await isAdmin(req, accountId)) {
        throw connectionError(403, "Messenger connection requires a clinic admin");
      }
      if (!await messenger.verifyPage(pageId, configuredPilot).catch(error => {
        throw connectionError(422, error.message);
      })) {
        throw connectionError(409, "Meta did not verify the configured Page and its messages subscription");
      }
      const connection = await ledger.provisionMessengerConnection(pageId, configuredPilot);
      if (!connection) throw connectionError(409, "Messenger setup is unavailable for this location");
      return { status: connection.status };
    }
    const target = await requireSetupAdmin(req);
    const value = [statePrefix, now() + stateDuration, randomBytes(18).toString("base64url")].join(".");
    const state = value + "." + signature(value, req.clinicUserId, target.locationId);
    const url = new URL("https://www.facebook.com/v25.0/dialog/oauth");
    url.search = new URLSearchParams({
      client_id: appId, config_id: configId, redirect_uri: redirectUri, response_type: "code",
      state, auth_type: "rerequest"
    });
    return { url: url.toString(), state };
  }

  async function exchange(fields) {
    const url = new URL("oauth/access_token", graphBase);
    url.search = new URLSearchParams({ client_id: appId, client_secret: appSecret, ...fields });
    const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(8000) });
    const data = await response.json().catch(() => null);
    if (!response.ok || !tokenFormat.test(data?.access_token || "")) {
      throw connectionError(422, "Meta did not issue a usable user token");
    }
    return data.access_token;
  }

  function seal(token, binding) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(binding));
    const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
  }

  async function finish(req) {
    const target = await requireSetupAdmin(req);
    const { state, code } = req.body;
    const match = typeof state === "string" &&
      /^(eden-messenger\.\d{13}\.[a-zA-Z0-9_-]{24})\.([a-zA-Z0-9_-]{43})$/.exec(state);
    const expires = match ? Number(match[1].split(".")[1]) : 0;
    if (!match || expires <= now() || expires > now() + stateDuration ||
        !timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature(match[1], req.clinicUserId, target.locationId))) ||
        typeof code !== "string" || !code || code.length > 8192) {
      throw connectionError(400, "Messenger authorization expired or is invalid");
    }
    const userToken = await exchange({ code, redirect_uri: redirectUri });
    const longLived = await exchange({ grant_type: "fb_exchange_token", fb_exchange_token: userToken });
    if (target.selfService) return finishSelfService(req, target, longLived);
    const pageToken = await messenger.getPageToken(target.pageId, longLived).catch(() => null);
    if (!tokenFormat.test(pageToken || "")) {
      throw connectionError(422, "Meta did not grant access to the selected location's Page");
    }
    const verified = await messenger.verifyPage(target.pageId, { pageToken }, { subscribe: true })
      .catch(error => {
        // verifyPage reports only fixed labels and numeric provider codes.
        throw connectionError(422, error.message);
      });
    if (!verified) throw connectionError(422, "Meta did not confirm the Page's messages webhook");
    const status = await ledger.saveMessengerCredential(target, seal(pageToken, target.locationId + ":" + target.pageId));
    if (!["verifying", "connected"].includes(status)) {
      throw connectionError(409, "This location already has a different Messenger Page");
    }
    return { status };
  }

  async function pageToken(pageId, route) {
    const target = pilots.get(route.location_id);
    if (!enabled || (route.selfService ? !selfServiceEnabled :
      !target || pageId !== target.pageId || route.account_id !== target.accountId)) return null;
    const stored = await ledger.messengerCredential(route.id);
    if (!stored) return null;
    return unseal(stored, route.location_id + ":" + pageId);
  }

  function unseal(stored, binding) {
    const [iv, tag, encrypted] = stored.split(".").map(part => Buffer.from(part, "base64url"));
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(binding));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  }

  return { enabled, selfServiceEnabled, setups, start, finish, choosePage, activate, resolveSelfServicePage,
    markSelfServiceTest, pageToken, isAdmin, saveFacts, startTest, readSetupTest };
}

module.exports = { createMessengerConnect, parseMessengerPilots, messengerConnectPilot: pilot };
