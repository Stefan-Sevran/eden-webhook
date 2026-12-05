const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { btree_gist } = require("@electric-sql/pglite/contrib/btree_gist");

const account = "b602d378-97fd-4ae4-8a7b-46db55ec84f0";
const location = "e6976652-b262-47ca-b7a6-fd2a0790ecc9";
const owner = "157f4a9b-449c-4280-953f-ff809b6b5f82";
const outsider = "aced9a02-b340-4051-835c-dbdecb341c11";

test("Daily Action confirms, moves and cancels one scoped calendar reservation", async () => {
  const db = new PGlite({ extensions: { btree_gist } });
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema auth;
      create function auth.uid() returns uuid language sql stable
        as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
      create schema extensions;
      create table public.clinic_locations (id uuid primary key, account_id uuid not null, timezone text not null);
      create table public.clinic_memberships (account_id uuid not null, user_id uuid not null, role text);
      create table public.clinic_outcomes (
        event_key text primary key, account_id uuid, location_id uuid, clinic_id text,
        kind text, channel text, status text, summary text, details jsonb
      );
      create table public.clinic_followup_actions (
        id uuid default gen_random_uuid() primary key,
        account_id uuid, location_id uuid, event_key text, actor_user_id uuid,
        action text constraint clinic_followup_actions_action_check check (action in ('booked', 'handled', 'reopened', 'claimed')),
        appointment_at timestamptz, prior_action_at timestamptz, assigned_user_id uuid,
        created_at timestamptz,
        constraint clinic_followup_appointment_check check (appointment_at is null or action = 'booked')
      );
      create table public.clinic_google_calendars (location_id uuid primary key);
      create table public.clinic_eden_schedule (location_id uuid primary key);
    `);
    for (const path of ["sql/clinic-native-calendar.sql", "supabase/migrations/20261205133000_clinic_workspace_calendar.sql",
      "supabase/migrations/20261205145000_allow_agreed_inquiry_bookings.sql"]) {
      await db.exec(readFileSync(resolve(__dirname, "..", path), "utf8"));
    }
    await db.exec(`create trigger clinic_followup_transition before insert on public.clinic_followup_actions
      for each row execute function public.guard_clinic_followup_transition();`);
    await db.query("insert into public.clinic_locations values ($1,$2,'Asia/Manila')", [location, account]);
    await db.query("insert into public.clinic_memberships values ($1,$2,'owner')", [account, owner]);
    await db.query(`insert into public.clinic_outcomes (event_key, account_id, location_id, kind, details)
      values ('request-a',$1,$2,'booking.requested','{"service":"Consultation"}'),
      ('request-b',$1,$2,'booking.requested','{"service":"Cleaning"}'),
      ('staff-inquiry',$1,$2,'inquiry.followup_needed','{"service":"Braces"}'),
      ('related-inquiry',$1,$2,'inquiry.followup_needed','{"service":"Braces","messengerRequestAction":"change_time"}')`, [account, location]);
    const authenticate = async user => {
      await db.exec("set role authenticated");
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
    };
    const save = (request, action, prior, localTime, duration) => db.query(
      "select public.save_clinic_calendar_appointment($1,$2,$3,$4,$5,$6,$7)",
      [account, location, request, action, prior, localTime, duration]
    );
    const view = async () => (await db.query("select * from public.read_clinic_workspace_calendar($1,$2,'2099-12-21')",
      [account, location])).rows;

    await authenticate(owner);
    await save("request-a", "booked", null, "2099-12-21 10:00", 30);
    await save("request-a", "booked", null, "2099-12-21 10:00", 30);
    const entries = await view();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].starts_at.toISOString(), "2099-12-21T02:00:00.000Z");
    await assert.rejects(save("request-b", "booked", null, "2099-12-21 10:15", 30), { code: "23505" });
    await authenticate(outsider);
    await assert.rejects(view(), { code: "42501" });
    await assert.rejects(save("request-b", "booked", null, "2099-12-21 13:00", 30), { code: "42501" });

    const latestAction = async () => {
      await db.exec("reset role");
      const { rows } = await db.query("select created_at::text as created from public.clinic_followup_actions order by created_at desc limit 1");
      await authenticate(owner);
      return rows[0].created;
    };
    await save("request-a", "rescheduled", await latestAction(), "2099-12-21 11:00", 45);
    assert.equal((await view())[0].id, entries[0].id);
    await save("request-a", "cancelled", await latestAction(), null, null);
    assert.equal((await view()).length, 0);
    await assert.rejects(save("staff-inquiry", "booked", null, "2099-12-21 14:00", 60), { code: "22023" });
    const agree = event => db.query(
      "select public.save_clinic_calendar_appointment($1,$2,$3,'booked',null,'2099-12-21 14:00',60,true)",
      [account, location, event]);
    await assert.rejects(agree("related-inquiry"), { code: "22023" });
    await agree("staff-inquiry");
    assert.equal((await view())[0].service, "Braces");
  } finally {
    await db.close();
  }
});
