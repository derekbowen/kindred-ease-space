/**
 * ADMIN GRANTS AS THE SERVER RUNS THEM. Run: bun tests/admin-grants.test.ts
 *
 * Loads the real server functions; only the framework wrapper, the auth
 * middleware and the database client are replaced.
 */
import { plugin } from "bun";
import { FakeSupabase, publishGate } from "./helpers/fake-supabase";

let db = new FakeSupabase();

/** createServerFn reduced to: validate the input, run the handler. */
function createServerFn() {
  let validate = (d: any) => d;
  const chain = {
    middleware: () => chain,
    inputValidator: (v: any) => ((validate = v), chain),
    handler: (h: any) => (input: any) =>
      h({ data: validate(input.data), context: { userId: "admin-1" } }),
  };
  return chain;
}

plugin({
  name: "server-edges",
  setup(b) {
    b.module("@tanstack/react-start", () => ({ exports: { createServerFn }, loader: "object" }));
    b.module("@/integrations/supabase/auth-middleware", () => ({
      exports: { requireSupabaseAuth: {} },
      loader: "object",
    }));
    b.module("@/integrations/supabase/client.server", () => ({
      exports: {
        supabaseAdmin: {
          from: (x: string) => db.from(x),
          rpc: (n: string, a: any) => db.rpc(n, a),
        },
      },
      loader: "object",
    }));
  },
});

const grants = (await import("../src/lib/admin-entitlement-grants.functions")) as any;
console.error = () => {};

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

const WS = "00000000-0000-4000-8000-0000000000aa";
const OLD = "00000000-0000-4000-8000-0000000000bb";
const input = (over = {}) => ({
  data: {
    workspaceId: WS,
    grantType: "beta",
    pageLimit: 50,
    noExpiry: true,
    reason: "beta tester",
    ...over,
  },
});

function reset(suspended = 0) {
  db = new FakeSupabase({
    tenant_pages: Array.from({ length: suspended }, (_, i) => ({
      id: `p${i}`,
      workspace_id: WS,
      status: "billing_suspended",
      created_at: i,
    })),
    workspace_entitlement_grants: [
      {
        id: OLD,
        workspace_id: WS,
        page_limit: 10,
        revoked_at: null,
        starts_at: "2020-01-01T00:00:00Z",
      },
    ],
  });
  const active = () =>
    db
      .rows("workspace_entitlement_grants")
      .filter((g) => !g.revoked_at && Date.parse(g.starts_at) <= Date.now());
  db.rpcs.has_role = () => true;
  db.rpcs.publish_tenant_pages = publishGate(db, () =>
    active().reduce((n, g) => n + g.page_limit, 0),
  );
}
const up = () => db.rows("tenant_pages").filter((p) => p.status === "published").length;
const live = () => db.rows("workspace_entitlement_grants").filter((g) => !g.revoked_at);
const attempt = (p: Promise<any>) =>
  p.then(
    (v) => ({ v, e: null }),
    (e) => ({ v: null, e }),
  );

console.log("\n=== a grant brings suspended pages back ===");
{
  reset(20);
  const r = await grants.grantEntitlement(input());
  t("suspended pages are live again", up() === 20, up());
  t("the admin is told how many", r.restoredPages === 20, r);

  reset(100);
  await grants.grantEntitlement(input());
  t("no more than the granted capacity comes back", up() === 60, up());

  reset(2500);
  await grants.grantEntitlement(input({ pageLimit: 5000 }));
  t("more than one read's worth of pages comes back", up() === 2500, up());

  reset(20);
  db.fail("publish_tenant_pages", "rpc");
  const partial = await attempt(grants.grantEntitlement(input()));
  t(
    "a restore failure does not report the grant as failed",
    partial.e === null && live().length === 2,
  );
  t("a restore failure is reported as such", partial.v?.restoredPages === null, partial.v);
}

console.log("\n=== replacing a grant never leaves the customer with none ===");
{
  reset();
  await grants.replaceGrant(input({ replacesGrantId: OLD, pageLimit: 80 }));
  t("the new grant replaces the old", live().length === 1 && live()[0].page_limit === 80, live());

  reset();
  db.fail("workspace_entitlement_grants", "insert");
  const noInsert = await attempt(grants.replaceGrant(input({ replacesGrantId: OLD })));
  t("if the new grant fails, the old one stands", !!noInsert.e && live()[0]?.id === OLD, live());

  reset();
  db.fail("workspace_entitlement_grants", "update");
  const noRevoke = await attempt(grants.replaceGrant(input({ replacesGrantId: OLD })));
  t(
    "if the old one cannot be revoked, the admin is told what to undo",
    /both grants are still active/.test(noRevoke.e?.message ?? ""),
    noRevoke.e?.message,
  );

  reset(20);
  await grants.replaceGrant(input({ replacesGrantId: OLD, pageLimit: 80 }));
  t("a bigger replacement restores pages too", up() === 20, up());
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("Failed: " + failed.join(", "));
  process.exit(1);
}
