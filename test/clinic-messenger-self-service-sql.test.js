const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

test("the database reserves one live location per Page and requires a finished test to activate it", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table public.clinic_locations (id uuid primary key, account_id uuid not null);
      create table public.clinic_channel_connections (
        id uuid default gen_random_uuid() primary key,
        account_id uuid not null, location_id uuid not null references public.clinic_locations(id),
        channel text not null, status text not null, external_id text,
        updated_at timestamptz not null default now(), unique(location_id,channel)
      );
    `);
    const pilotSql = readFileSync(resolve(__dirname, "../sql/clinic-messenger-pilot.sql"), "utf8");
    await db.exec(pilotSql.match(/create unique index clinic_messenger_active_page_idx[\s\S]*?;/)[0]);
    for (const file of ["clinic-messenger-connect.sql", "clinic-messenger-self-service.sql"]) {
      await db.exec(readFileSync(resolve(__dirname, "../sql", file), "utf8"));
    }
    const result = async (sql, params = []) => (await db.query(sql, params)).rows[0]?.result;
    const one = "77156f08-d6ea-417e-90ac-9f52e830ca28", two = "77156f08-d6ea-417e-90ac-9f52e830ca29";
    const accountOne = "15eb601b-014d-4297-b5b0-701039d1ce85", accountTwo = "e4f9f88a-931b-4b04-93cd-29cb0535c1c4";
    const nonce = "d348d805-0253-4ed2-a78a-5b57cc330497";
    await db.query("insert into public.clinic_locations values ($1,$2),($3,$4)", [one, accountOne, two, accountTwo]);
    await db.query(`insert into public.clinic_channel_connections (account_id,location_id,channel,status)
      values ($1,$2,'facebook_messenger','requested')`, [accountOne, one]);
    const reserve = (a, l, p) => result("select public.reserve_clinic_messenger_page($1,$2,$3,'sealed-token',$4) result", [a,l,p,nonce]);
    const activate = (a, l) => result("select public.activate_clinic_messenger_page($1,$2) result", [a,l]);
    assert.equal(await reserve(accountTwo, one, "1234567890"), null);
    const connection = await reserve(accountOne, one, "1234567890");
    assert.ok(connection);
    assert.equal(await reserve(accountTwo, two, "1234567890"), null);
    assert.equal(await reserve(accountOne, one, "1234567891"), null);
    assert.equal(await activate(accountOne, one), false);
    await db.query("update public.clinic_messenger_self_service set webhook_verified = true where connection_id = $1", [connection]);
    assert.equal(await activate(accountOne, one), false);
    await db.query("update public.clinic_messenger_self_service set test_passed = true where connection_id = $1", [connection]);
    assert.equal(await activate(accountTwo, one), false);
    assert.equal(await activate(accountOne, one), true);
    assert.equal(await reserve(accountOne, one, "1234567890"), null);
    assert.equal(await result("select status result from public.clinic_channel_connections where id=$1", [connection]), "connected");
    assert.equal(await result(`select has_function_privilege('authenticated',
      'public.reserve_clinic_messenger_page(uuid,uuid,text,text,uuid)','EXECUTE') result`), false);
    assert.equal(await result(`select has_table_privilege('authenticated',
      'public.clinic_messenger_page_choices','SELECT') result`), false);
  } finally {
    await db.close();
  }
});

test("a Messenger backup updates only the same untouched pending request", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table public.clinic_outcomes (
        event_key text primary key, account_id uuid, location_id uuid,
        channel text, kind text, status text, details jsonb
      );
      create table public.clinic_followup_actions (event_key text, account_id uuid, location_id uuid);
    `);
    for (const migration of ["20261116134500_amend_untouched_messenger_requests.sql",
      "20261211111500_messenger_pending_request_backup.sql"]) {
      await db.exec(readFileSync(resolve(__dirname, "../supabase/migrations", migration), "utf8"));
    }
    const key = "a".repeat(64);
    const account = "15eb601b-014d-4297-b5b0-701039d1ce85";
    const location = "77156f08-d6ea-417e-90ac-9f52e830ca28";
    const primary = "Monday, December 14, 2026 at 2 PM";
    const backup = "Monday, December 14, 2026 at 3 PM";
    await db.query(`insert into public.clinic_outcomes values
      ($1,$2,$3,'facebook_messenger','booking.requested','AWAITING_CLINIC',$4)`,
    [key, account, location, {pageId: "page", senderId: "patient", requestedTime: primary}]);
    const amend = async (sender, change, time) => (await db.query(`select public.amend_untouched_messenger_request(
      $1,$2,'page',$3,$4,$5,'add_backup',null,$6) as saved`, [account, location, sender, key, change.repeat(64), time])).rows[0].saved;
    assert.equal(await amend("other-patient", "b", backup), false);
    assert.equal(await amend("patient", "b", primary), false);
    assert.equal(await amend("patient", "b", backup), true);
    assert.equal(await amend("patient", "b", backup), true);
    await db.query("insert into public.clinic_followup_actions values ($1,$2,$3)", [key, account, location]);
    assert.equal(await amend("patient", "c", "Tuesday, December 15, 2026 at 3 PM"), false);
    const { rows } = await db.query("select details from public.clinic_outcomes");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].details.requestedTime, primary);
    assert.equal(rows[0].details.backupRequestedTime, backup);
    assert.equal(rows[0].details.messengerAmendments.length, 1);
  } finally {
    await db.close();
  }
});
