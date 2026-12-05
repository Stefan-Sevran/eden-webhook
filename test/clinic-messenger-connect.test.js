const test = require("node:test");
const assert = require("node:assert/strict");
const { createMessengerConnect, parseMessengerPilots, messengerConnectPilot: pilot } = require("../clinic-messenger-connect");

function fixture(target = pilot, pilots, guidedMessengerSetup = false, options = {}) {
  let clock = Date.parse("2026-11-07T07:00:00Z");
  let role = "admin";
  let stored;
  let facts;
  const exchanges = [];
  const pageToken = "meta_page_credential_for_testing";
  const app = createMessengerConnect({
    appId: "980837197825196", appSecret: "test-secret", configId: "1234567", encryptionKey: "ab".repeat(32),
    now: () => clock, pilots, guidedMessengerSetup, ...options,
    clinicTenantApi: { enabled: true, request: async (_, path) => path.startsWith("clinic_locations?")
      ? [{ id: target.locationId, messenger_facts: facts }] : [{ role }] },
    ledger: {
      enabled: true,
      async saveMessengerFacts(savedTarget, value) {
        assert.equal(savedTarget.locationId, target.locationId);
        facts = value;
        return facts;
      },
      async messengerLocation() { return { location: { messenger_facts: facts } }; },
      async saveMessengerCredential(savedTarget, encrypted) {
        assert.equal(savedTarget.locationId, target.locationId);
        assert.ok(!encrypted.includes(pageToken));
        stored = encrypted;
        return "verifying";
      },
      messengerCredential: async () => stored
    },
    messenger: {
      async getPageToken(page, token) {
        assert.equal(page, target.pageId);
        assert.equal(token, "long_lived_user_token_for_testing");
        return pageToken;
      },
      async verifyPage(page, credentials, options) {
        assert.equal(page, target.pageId);
        assert.equal(credentials.pageToken, pageToken);
        assert.equal(options.subscribe, true);
        return true;
      }
    },
    async fetchImpl(url) {
      assert.equal(url.origin, "https://graph.facebook.com");
      exchanges.push(url);
      return Response.json({ access_token: exchanges.length === 1
        ? "short_lived_user_token_for_testing" : "long_lived_user_token_for_testing" });
    }
  });
  return { app, exchanges, pageToken, setRole: value => { role = value; }, expire: () => { clock += 600001; } };
}

const req = { clinicUserId: "test-admin", clinicToken: "session", body: {
  accountId: pilot.accountId, locationId: pilot.locationId
} };

test("a configured Page requires the matching clinic administrator and successful Meta verification", async () => {
  const configuredPilot = { ...pilot, pageToken: "server-only-page-token" };
  let role = "staff";
  let verified = false;
  let graphCalls = 0;
  let provisionCalls = 0;
  const app = createMessengerConnect({
    configuredPilot,
    clinicTenantApi: { enabled: true, request: async () => [{ role }] },
    messenger: { async verifyPage(pageId, page) {
      assert.equal(pageId, pilot.pageId);
      assert.equal(page, configuredPilot);
      graphCalls += 1;
      return verified;
    } },
    ledger: { enabled: true, async provisionMessengerConnection(pageId, page) {
      assert.equal(pageId, pilot.pageId);
      assert.equal(page, configuredPilot);
      provisionCalls += 1;
      return { status: "verifying" };
    } }
  });
  const setupRequest = { ...req, query: { accountId: pilot.accountId } };
  assert.equal(app.enabled, false);
  assert.deepEqual(await app.setups(setupRequest), []);
  await assert.rejects(app.start(req), { status: 403 });
  role = "owner";
  await assert.rejects(app.start({ ...req, body: { ...req.body, accountId: pilot.locationId } }), { status: 403 });
  assert.equal(graphCalls, 0);
  assert.deepEqual(await app.setups(setupRequest), [{
    locationId: pilot.locationId, clinicName: pilot.clinicName,
    pageUrl: `https://www.facebook.com/${pilot.pageId}`, preconfigured: true
  }]);
  await assert.rejects(app.start(req), { status: 409 });
  assert.equal(provisionCalls, 0);
  verified = true;
  assert.deepEqual(await app.start(req), { status: "verifying" });
  assert.equal(provisionCalls, 1);
});

test("connects Glow with a server-side code exchange and stores a scoped encrypted token", async () => {
  const { app, exchanges, pageToken } = fixture();
  const { url, state } = await app.start(req);
  const params = new URL(url).searchParams;
  assert.equal(params.get("config_id"), "1234567");
  assert.equal(params.get("response_type"), "code");
  assert.equal(params.get("redirect_uri"), "https://clinicnet.live/clinic/");
  assert.equal(params.has("client_secret"), false);
  const result = await app.finish({ ...req, body: { ...req.body, state, code: "one-time-code" } });
  assert.deepEqual(result, { status: "verifying" });
  assert.equal(exchanges[0].searchParams.get("code"), "one-time-code");
  assert.equal(exchanges[1].searchParams.get("grant_type"), "fb_exchange_token");
  const route = { id: "test-route", account_id: pilot.accountId, location_id: pilot.locationId };
  assert.equal(await app.pageToken(pilot.pageId, route), pageToken);
  assert.equal(await app.pageToken(pilot.pageId, { ...route, location_id: "other" }), null);
});

test("the calendar test Page uses browser authorization and returns to the preview workspace", async () => {
  const redirectUri = "https://codex-ask-eden-preview.clinicnet-web.pages.dev/clinic/";
  const { app, exchanges } = fixture(pilot, undefined, false, {
    redirectUri, calendarTestLocationIds: new Set([pilot.locationId])
  });
  const setups = await app.setups({ ...req, query: { accountId: pilot.accountId } });
  assert.equal(setups[0].calendarTest, true);
  assert.equal(setups[0].preconfigured, undefined);
  const { url, state } = await app.start(req);
  assert.equal(new URL(url).searchParams.get("redirect_uri"), redirectUri);
  await app.finish({ ...req, body: { ...req.body, state, code: "one-time-code" } });
  assert.equal(exchanges[0].searchParams.get("redirect_uri"), redirectUri);
});

test("only pilot administrators can confirm facts and issue a Page-bound setup test", async () => {
  const { app, setRole } = fixture(pilot, undefined, true);
  const facts = { services: " Cleanings ", hours: "Weekdays", address: "Main Street", bookingRules: "Staff confirm times" };
  const save = { ...req, body: { ...req.body, facts } };
  await assert.rejects(app.startTest(req), { status: 409 });
  await assert.rejects(app.saveFacts({ ...save, body: { ...save.body, facts: { ...facts, hours: " " } } }), { status: 400 });
  setRole("staff");
  await assert.rejects(app.saveFacts(save), { status: 403 });
  await assert.rejects(app.startTest(req), { status: 403 });
  setRole("admin");
  const richerFacts = { ...facts, currency: "PHP", additionalDetails: " Exams from 500. Check insurance eligibility with staff. " };
  const expected = { ...richerFacts, services: "Cleanings", additionalDetails: richerFacts.additionalDetails.trim() };
  await assert.rejects(app.saveFacts({ ...save, body: { ...save.body, facts: { ...richerFacts, currency: "unknown" } } }), { status: 400 });
  assert.deepEqual(await app.saveFacts({ ...save, body: { ...save.body, facts: richerFacts } }), { facts: expected });
  assert.deepEqual((await app.setups({ ...req, query: { accountId: pilot.accountId } }))[0].facts, expected);
  const { message, testId, expiresAt } = await app.startTest(req);
  assert.equal(app.readSetupTest(message, pilot.pageId, pilot, expiresAt - 1000), testId);
  assert.equal(app.readSetupTest(message, pilot.pageId, pilot, expiresAt + 1), null);
  assert.equal(app.readSetupTest(message, "1234567890", pilot, expiresAt - 1000), null);
  assert.equal(app.readSetupTest(message.replace(/.$/, message.endsWith("A") ? "Q" : "A"), pilot.pageId, pilot, expiresAt - 1000), null);
  await assert.rejects(fixture().app.saveFacts(save), { status: 503 });
});

test("the second workspace gets its own Page, and an OAuth return cannot switch clinics", async () => {
  const second = {
    accountId: "4aed5565-40a1-4b31-8d86-0c6c28f108d4",
    locationId: "296b09f3-5828-48df-9809-3263ac3f6de3",
    pageId: "1234567890", clinicName: "Second test Page", facts: "Staff confirm appointments."
  };
  const pilots = parseMessengerPilots(JSON.stringify([second]), ["1086617101195136"]);
  assert.throws(() => parseMessengerPilots(JSON.stringify([{ ...second, pageId: pilot.pageId }]), []), /duplicate/);
  assert.throws(() => parseMessengerPilots(JSON.stringify([second]), [second.pageId], []), /duplicate/);
  const stagingPilots = parseMessengerPilots(JSON.stringify([second]), [], [pilot]);
  assert.deepEqual([...stagingPilots.keys()], [...pilots.keys()]);
  const { app, exchanges, pageToken, setRole } = fixture(second, stagingPilots, false, {
    calendarTestLocationIds: new Set(stagingPilots.keys())
  });
  const secondReq = { ...req, body: { accountId: second.accountId, locationId: second.locationId } };
  const setups = await app.setups({ ...req, query: { accountId: second.accountId } });
  assert.deepEqual(setups.map(({ locationId, calendarTest }) => ({ locationId, calendarTest })),
    [{ locationId: second.locationId, calendarTest: true }]);
  const secondRoute = { id: "second-route", account_id: second.accountId, location_id: second.locationId };
  assert.equal(await app.pageToken(second.pageId, secondRoute), null);
  setRole("staff");
  assert.deepEqual(await app.setups({ ...req, query: { accountId: second.accountId } }), []);
  setRole("admin");
  const { state } = await app.start(secondReq);
  await assert.rejects(app.finish({ ...req, body: { ...req.body, state, code: "test-code" } }), { status: 400 });
  assert.equal(exchanges.length, 0);
  await app.finish({ ...secondReq, body: { ...secondReq.body, state, code: "test-code" } });
  const route = secondRoute;
  assert.equal(await app.pageToken(second.pageId, route), pageToken);
  assert.equal(await app.pageToken(pilot.pageId, route), null);
  await assert.rejects(app.pageToken(pilot.pageId, { ...route, account_id: pilot.accountId, location_id: pilot.locationId }),
    /authenticate/i);
});

test("rejects a foreign location, ordinary staff, and invalid or expired authorization before exchanging a code", async () => {
  const f = fixture();
  const { app, exchanges } = f;
  await assert.rejects(app.start({ ...req, body: { ...req.body, locationId: "other" } }), { status: 403 });
  f.setRole("staff");
  await assert.rejects(app.start(req), { status: 403 });
  f.setRole("owner");
  const { state } = await app.start(req);
  const callback = { ...req, body: { ...req.body, state, code: "test-code" } };
  await assert.rejects(app.finish({ ...callback, clinicUserId: "another-admin" }), { status: 400 });
  f.expire();
  await assert.rejects(app.finish(callback), { status: 400 });
  assert.equal(exchanges.length, 0);
});

test("a new clinic can reserve an authorized Page, pass a private test, and explicitly turn on replies", async () => {
  const userToken = "verified_meta_user_token_test_only";
  const pageToken = "verified_meta_page_token_test_only";
  const appId = "980837197825196";
  const pageId = "92744512311", deniedPage = "92744512312", reservedPage = "92744512313";
  const accountId = "4355cc9d-4146-4e8b-9af2-080d4a790fb1";
  const locationId = "895b236c-b35a-458b-a7ee-12895d95c92f";
  const ownerId = "ddbcdb78-223b-4eca-a514-8787638db337";
  const req = { clinicUserId: ownerId, clinicToken: "session", body: { accountId, locationId },
    query: { accountId } };
  const facts = { services: "Exams", hours: "Weekdays", address: "Main Street", bookingRules: "Staff confirm availability" };
  const clock = Date.parse("2026-11-20T08:00:00Z");
  let role = "owner", choice, route, savedFacts, credential, conflict = true, subscriptions = 0;
  const api = createMessengerConnect({
    appId, appSecret: "mock-secret", configId: "1234567", encryptionKey: "17".repeat(32),
    selfService: true, reservedPageIds: [reservedPage], pilots: new Map(), now: () => clock,
    clinicTenantApi: { enabled: true, async request(_, path) {
      if (path.startsWith("clinic_locations?")) {
        const filters = new URLSearchParams(path.split("?")[1]);
        return filters.get("account_id") === "eq." + accountId &&
          (!filters.has("id") || filters.get("id") === "eq." + locationId)
          ? [{ id: locationId, name: "Test Clinic", messenger_facts: savedFacts }] : [];
      }
      return [{ role }];
    } },
    ledger: {
      enabled: true,
      async saveMessengerPageChoice(value) {
        assert.doesNotMatch(value.ciphertext, new RegExp(userToken));
        choice = value;
      },
      async messengerPageChoice(target, owner, id, remove) {
        if (choice?.choice_id !== id || choice.owner_id !== owner || choice.location_id !== target.locationId) return;
        if (remove) choice = null;
        else return choice;
      },
      async reserveMessengerPage(target, encrypted, setupId) {
        if (conflict) return null;
        assert.deepEqual(target, { accountId, locationId, selfService: true, pageId });
        assert.doesNotMatch(encrypted, new RegExp(pageToken));
        credential = encrypted;
        route = { id: "route", external_id: pageId, account_id: accountId, location_id: locationId, status: "verifying",
          clinic_messenger_self_service: { setup_id: setupId, webhook_verified: false, test_passed: false } };
        return route.id;
      },
      async updateMessengerSetup(id, setup, changes) {
        assert.equal(id, route.id);
        if (setup !== route.clinic_messenger_self_service.setup_id) return false;
        Object.assign(route.clinic_messenger_self_service, changes);
        return true;
      },
      async messengerSelfServiceRoutes() { return route ? [route] : []; },
      async touchMessengerTestConnection(_, updatedAt) { route.updated_at = updatedAt; },
      async messengerLocation() { return route && { ...route, location: { messenger_facts: savedFacts } }; },
      async messengerCredential() { return credential; },
      async saveMessengerFacts(_, value) { return savedFacts = value; },
      async activateMessengerSelfService() {
        if (!route.clinic_messenger_self_service.test_passed) return false;
        route.status = "connected";
        return true;
      }
    },
    messenger: {
      async listManagedPages(token) {
        assert.equal(token, userToken);
        return [pageId, deniedPage, reservedPage].map(id => ({ id, name: "Test " + id }));
      },
      async getPageToken(id) { assert.equal(id, pageId); return pageToken; },
      async verifyPageIdentity(id, value) { return id === pageId && value.pageToken === pageToken; },
      async verifyPage(id, value, opts) {
        assert.equal(id, route.external_id);
        assert.equal(value.pageToken, pageToken);
        assert.equal(opts.subscribe, true);
        subscriptions++;
        return true;
      }
    },
    async fetchImpl(url) {
      if (url.pathname.endsWith("debug_token")) return Response.json({ data: {
        app_id: appId, is_valid: true, scopes: ["pages_messaging", "pages_manage_metadata"],
        granular_scopes: [{ scope: "pages_messaging", target_ids: [pageId, reservedPage] }]
      } });
      return Response.json({ access_token: userToken });
    }
  });
  role = "staff";
  await assert.rejects(api.start(req), { status: 403 });
  role = "owner";
  const { state } = await api.start(req);
  await assert.rejects(api.finish({ ...req, body: { ...req.body, state, code: "code", locationId: accountId } }),
    { status: 403 });
  const choices = await api.finish({ ...req, body: { ...req.body, state, code: "code" } });
  assert.deepEqual(choices.pages, [{ id: pageId, name: "Test " + pageId }]);
  const pick = { ...req, body: { ...req.body, choiceId: choices.choiceId, pageId } };
  await assert.rejects(api.choosePage({ ...pick, clinicUserId: accountId }), { status: 409 });
  await assert.rejects(api.choosePage({ ...pick, body: { ...pick.body, pageId: deniedPage } }), { status: 403 });
  await assert.rejects(api.choosePage(pick), { status: 409 });
  assert.equal(subscriptions, 0);
  conflict = false;
  assert.deepEqual(await api.choosePage(pick), { status: "verifying" });
  assert.equal(subscriptions, 1);
  assert.equal(choice, null);
  const page = await api.resolveSelfServicePage(pageId);
  assert.equal(await api.pageToken(pageId, { ...route, selfService: true }), pageToken);
  await assert.rejects(api.startTest(req), { status: 409 });
  await api.saveFacts({ ...req, body: { ...req.body, facts } });
  await assert.rejects(api.activate(req), { status: 409 });
  const setup = await api.startTest(req);
  assert.equal(api.readSetupTest(setup.message, pageId, page, clock), setup.testId);
  assert.equal(api.readSetupTest(setup.message, pageId, { ...page, setupId: ownerId }, clock), null);
  await api.markSelfServiceTest(route, page);
  assert.equal(route.status, "verifying");
  assert.equal(route.updated_at, new Date(clock).toISOString());
  assert.deepEqual(await api.activate(req), { status: "connected" });
});
