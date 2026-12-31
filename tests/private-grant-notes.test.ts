/**
 * GRANT NOTES ARE PRIVATE. Run: bun tests/private-grant-notes.test.ts
 *
 * Applies 20261231000000 to PGlite (Postgres compiled to WASM) and reads the
 * tables as a workspace member would through the API.
 */
import { PGlite } from "@electric-sql/pglite";
import { SUPABASE_STUBS, readRepo } from "./_support/ai-db";

let pass = 0,
  fail = 0;
const failed: string[] = [];
function t(name: string, cond: boolean, extra: unknown = "") {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    failed.push(name);
    console.log(`  FAIL  ${name}  ${JSON.stringify(extra)}`);
  }
}

const WS = "11111111-1111-4111-8111-111111111111";
const ADMIN = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a";
const NOTE = "comped after a complaint";

// The billing_events table and policy, verbatim from the migration that made them.
const entitlements = readRepo("supabase/migrations/20260827030000_page_entitlements.sql");
const billingEvents = entitlements.slice(
  entitlements.indexOf("CREATE TABLE IF NOT EXISTS public.billing_events"),
  entitlements.indexOf("-- THE atomic publish gate."),
);

const db = await PGlite.create();
await db.exec(SUPABASE_STUBS);
await db.exec(billingEvents);
await db.exec(readRepo("supabase/migrations/20260918000000_entitlement_grants.sql"));
await db.exec(`
  GRANT SELECT ON public.billing_events TO authenticated;
  -- The caller is a member of every workspace here: this suite is about columns.
  CREATE OR REPLACE FUNCTION public.is_workspace_member(_workspace_id uuid, _user_id uuid)
    RETURNS boolean LANGUAGE sql STABLE AS 'SELECT true';
  GRANT EXECUTE ON FUNCTION public.is_workspace_member(uuid, uuid) TO authenticated;
  INSERT INTO auth.users (id) VALUES ('${ADMIN}') ON CONFLICT DO NOTHING;
  INSERT INTO public.workspaces (id) VALUES ('${WS}') ON CONFLICT DO NOTHING;
  INSERT INTO public.workspace_entitlement_grants (workspace_id, grant_type, page_limit, granted_by, reason)
    VALUES ('${WS}', 'beta', 50, '${ADMIN}', '${NOTE}');
  INSERT INTO public.billing_events (workspace_id, event_type, data) VALUES
    ('${WS}', 'trial.granted', '{"reason":"${NOTE}"}'),
    ('${WS}', 'subscription_updated', '{}');
`);

async function as(role: string, sql: string) {
  await db.exec(`SET ROLE ${role}`);
  try {
    return { rows: (await db.query<Record<string, unknown>>(sql)).rows, denied: false };
  } catch (e) {
    return { rows: [], denied: /permission denied/.test(String(e)) };
  } finally {
    await db.exec("RESET ROLE");
  }
}
const NOTES = "SELECT reason, granted_by, metadata FROM public.workspace_entitlement_grants";
const SUMMARY =
  "SELECT grant_type, page_limit, expires_at FROM public.workspace_entitlement_grants";
const HISTORY = "SELECT event_type FROM public.billing_events ORDER BY event_type";
const migration = readRepo("supabase/migrations/20261231000000_private_grant_notes.sql");
const rollback = readRepo("supabase/rollback/20261231000000_private_grant_notes_rollback.sql");

console.log("\n=== before: the leak is real ===");
t("a member could read the note", (await as("authenticated", NOTES)).rows[0]?.reason === NOTE);
t("and its copy in the billing history", (await as("authenticated", HISTORY)).rows.length === 2);

console.log("\n=== after ===");
for (const run of ["first run", "second run"]) {
  const rows = (await db.exec(migration)).at(-1)!.rows as Array<{ ok: boolean }>;
  t(
    `${run}: all ten verification rows are true`,
    rows.length === 10 && rows.every((r) => r.ok),
    rows,
  );
}
t("a member is refused the note", (await as("authenticated", NOTES)).denied);
t(
  "a member still sees the grant itself",
  (await as("authenticated", SUMMARY)).rows[0]?.page_limit === 50,
);
const history = (await as("authenticated", HISTORY)).rows;
t(
  "the billing history keeps everything but the grant notes",
  history.length === 1 && history[0]!.event_type === "subscription_updated",
  history,
);
t(
  "the admin tools still read the note",
  (await as("service_role", NOTES)).rows[0]?.reason === NOTE,
);

console.log("\n=== rollback ===");
await db.exec(rollback);
t("restores the previous access", (await as("authenticated", NOTES)).rows[0]?.reason === NOTE);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("Failed: " + failed.join(", "));
  process.exit(1);
}
