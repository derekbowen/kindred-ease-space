/**
 * THE PUBLIC PAGE LOOKUPS OBEY BILLING. Run: bun tests/page-lookup-billing.test.ts
 *
 * Pages stop when paying stops. The rendered page and the sitemap enforced
 * that; these two JSON lookups handed out the same content regardless.
 */
import { plugin } from "bun";
import { FakeSupabase } from "./helpers/fake-supabase";

let db = new FakeSupabase();
function createServerFn() {
  let validate = (d: any) => d;
  const chain = {
    middleware: () => chain,
    inputValidator: (v: any) => ((validate = v), chain),
    handler: (h: any) => (input: any) => h({ data: validate(input.data) }),
  };
  return chain;
}
plugin({
  name: "server-edges",
  setup(b) {
    b.module("@tanstack/react-start", () => ({ exports: { createServerFn }, loader: "object" }));
    b.module("@tanstack/react-start/server", () => ({
      exports: {
        getRequestIP: () => "1.2.3.4",
        getRequestHeader: () => null,
        setResponseHeaders: () => {},
      },
      loader: "object",
    }));
    b.module("@tanstack/react-router", () => ({
      exports: { createFileRoute: () => (options: any) => ({ options }) },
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
const { Route } = (await import("../src/routes/api/public/page-lookup")) as any;
const { lookupPageByHostname } = (await import("../src/lib/public-page-lookup.functions")) as any;
console.error = () => {};
console.warn = () => {};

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

const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
function reset(workspace: Record<string, any>, granted = 0) {
  db = new FakeSupabase({
    workspaces: [
      {
        id: "ws",
        subscription_status: "active",
        trial_ends_at: null,
        current_period_end: days(9),
        ...workspace,
      },
    ],
    workspace_domains: [{ hostname: "acme.com", verified: true, workspace_id: "ws" }],
    tenant_pages: [
      { id: "p1", workspace_id: "ws", slug: "new", title: "New", status: "published" },
    ],
    content_pages: [
      {
        id: "p2",
        workspace_id: "ws",
        slug: "old",
        title: "Old",
        status: "published",
        in_sitemap: true,
      },
    ],
  });
  db.rpcs.workspace_granted_pages = () => granted;
}

const lookups: Array<[string, (slug: string) => Promise<any>]> = [
  [
    "HTTP endpoint",
    async (slug) => {
      const res = await Route.options.server.handlers.POST({
        request: new Request("https://founders.click/api/public/page-lookup", {
          method: "POST",
          body: JSON.stringify({ hostname: "acme.com", slug }),
        }),
      });
      return { ...(await res.json()), cache: res.headers.get("cache-control") };
    },
  ],
  ["server function", (slug) => lookupPageByHostname({ data: { hostname: "acme.com", slug } })],
];

for (const [name, look] of lookups) {
  console.log(`\n=== ${name} ===`);
  for (const slug of ["new", "old"]) {
    reset({});
    t(`paying customer: /${slug} is returned`, (await look(slug)).ok === true);
    reset({ subscription_status: "trialing", trial_ends_at: days(-1) });
    const expired = await look(slug);
    t(`expired trial: /${slug} is withheld`, expired.ok === false && !expired.page, expired);
  }
  t(
    "the public is not told why",
    (await look("new")).error === "page_not_found",
    await look("new"),
  );

  reset({ subscription_status: "canceled", current_period_end: days(-1) });
  t("cancelled plan is withheld", (await look("new")).ok === false);
  reset({ subscription_status: "canceled", current_period_end: days(-1) }, 50);
  t("a free grant still serves", (await look("new")).ok === true);

  reset({});
  db.fail("workspaces", "select");
  t("a billing read failure never takes a site down", (await look("new")).ok === true);
  reset({ subscription_status: "canceled", current_period_end: days(-1) });
  db.fail("workspace_granted_pages", "rpc");
  t("nor does a grant read failure", (await look("new")).ok === true);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("Failed: " + failed.join(", "));
  process.exit(1);
}
