/**
 * WHAT A STRIPE EVENT LEAVES THE CUSTOMER WITH.
 * Run: bun tests/stripe-webhook-entitlement.test.ts
 *
 * Loads the real edge function and posts events at it. Only Stripe's API and
 * the database client are replaced. Every case is a way a customer could have
 * paid for something and not received it, or been told something untrue.
 * Signatures, duplicate deliveries and the test-mode deployment are covered by
 * tests/stripe-webhook.test.ts; this suite keeps state between events instead.
 */
import { plugin } from "bun";
import { FakeSupabase, publishGate } from "./helpers/fake-supabase";
import { decideCapacity } from "../src/lib/billing-capacity";

let db: FakeSupabase;
/** Subscriptions as Stripe currently holds them, by id. */
let live: Record<string, any> = {};

class FakeStripe {
  webhooks = { constructEventAsync: async (body: string) => JSON.parse(body) };
  subscriptions = {
    retrieve: async (id: string) => {
      if (id === "sub_outage") throw new Error("Stripe is unavailable");
      if (!live[id]) {
        throw Object.assign(new Error(`No such subscription: ${id}`), { code: "resource_missing" });
      }
      return structuredClone(live[id]);
    },
  };
  prices = { retrieve: async (id: string) => ({ id, metadata: {} }) };
  charges = {
    retrieve: async (id: string) => ({
      id,
      customer: "cus_1",
      invoice: id === "ch_linked" ? "in_linked" : null,
    }),
  };
  invoices = {
    retrieve: async (id: string) => ({ id, subscription: id === "in_linked" ? "sub_a" : null }),
  };
}

plugin({
  name: "edge-imports",
  setup(b) {
    b.module("https://esm.sh/stripe@14.21.0?target=deno", () => ({
      exports: { default: FakeStripe },
      loader: "object",
    }));
    b.module("https://esm.sh/@supabase/supabase-js@2.45.0", () => ({
      exports: { createClient: () => db },
      loader: "object",
    }));
  },
});

let handler!: (req: Request) => Promise<Response>;
(globalThis as any).Deno = {
  serve: (h: any) => (handler = h),
  env: { get: () => "test" },
};
await import("../supabase/functions/stripe-webhook/index.ts");

// The function narrates to the console; keep the report readable.
console.warn = () => {};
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
    console.log(`  FAIL  ${name}  ${typeof extra === "string" ? extra : JSON.stringify(extra)}`);
  }
}

const WS = "ws-1";
const DAY = 86_400;
const NOW = Date.parse("2026-06-01T00:00:00Z") / 1000;
const iso = (s: number) => new Date(s * 1000).toISOString();
const PRICE: Record<string, number> = {
  starter: 2900,
  growth: 5900,
  scale: 9900,
  pro: 19900,
  agency: 29900,
};

/** A base-plan subscription. `boughtAs` is the metadata frozen at checkout. */
function subscription(id: string, plan: string, over: Record<string, any> = {}) {
  const { boughtAs = plan, ...rest } = over;
  return {
    id,
    status: "active",
    created: NOW - 60 * DAY,
    current_period_start: NOW,
    current_period_end: NOW + 30 * DAY,
    cancel_at_period_end: false,
    cancel_at: null,
    canceled_at: null,
    ended_at: null,
    metadata: { workspace_id: WS, product_kind: "page_plan", plan_tier: boughtAs },
    items: {
      data: [
        {
          quantity: 1,
          price: {
            id: `price_${plan}`,
            unit_amount: PRICE[plan] ?? 1,
            metadata: { plan_tier: plan },
          },
        },
      ],
    },
    ...rest,
  };
}

function reset(workspace: Record<string, any> = {}, pages: string[] = []) {
  live = {};
  db = new FakeSupabase({
    workspaces: [
      {
        id: WS,
        name: "Acme",
        plan: "starter",
        subscription_status: "trialing",
        trial_ends_at: iso(NOW + 5 * DAY),
        current_period_end: null,
        page_limit_base: 25,
        page_limit_addon: 0,
        ...workspace,
      },
    ],
    tenant_pages: pages.map((status, i) => ({
      id: `p${i}`,
      workspace_id: WS,
      status,
      created_at: i,
    })),
    stripe_customers: [{ workspace_id: WS, stripe_customer_id: "cus_1" }],
  });
  db.rpcs.grant_credits = (a) => {
    db.rows("credit_grants").push(a);
    return null;
  };
  db.rpcs.workspace_granted_pages = () => 0;
  // workspace_capacity() for a workspace with no grant: what its plan includes
  // while the subscription pays, and nothing once it does not.
  db.rpcs.publish_tenant_pages = publishGate(db, () =>
    ws().subscription_status === "active" ? ws().page_limit_base : 0,
  );
}

let seq = 0;
async function send(type: string, object: any, over: { id?: string; created?: number } = {}) {
  const event = {
    id: over.id ?? `evt_${++seq}`,
    type,
    livemode: true,
    created: over.created ?? NOW,
    data: { object },
  };
  const res = await handler(
    new Request("https://edge.test/stripe-webhook", {
      method: "POST",
      headers: { "stripe-signature": "sig" },
      body: JSON.stringify(event),
    }),
  );
  return { status: res.status, id: event.id };
}
/** Stripe now holds `sub`; deliver the event announcing it. */
function updated(sub: any, over = {}) {
  live[sub.id] = sub;
  return send("customer.subscription.updated", sub, over);
}
function deleted(sub: any, over = {}) {
  live[sub.id] = sub;
  return send("customer.subscription.deleted", sub, over);
}
const ws = () => db.rows("workspaces")[0];
const pagesWith = (status: string) =>
  db.rows("tenant_pages").filter((p) => p.status === status).length;
const eventRow = (id: string) =>
  db.rows("stripe_webhook_events").find((r) => r.stripe_event_id === id);
const capacityAt = (atSeconds: number) =>
  decideCapacity(
    {
      subscriptionStatus: ws().subscription_status,
      trialEndsAt: ws().trial_ends_at,
      currentPeriodEnd: ws().current_period_end,
    },
    atSeconds * 1000,
  );

console.log("\n=== a normal purchase ===");
{
  reset({}, ["billing_suspended"]);
  const r = await updated(subscription("sub_a", "growth"));
  t("is acknowledged", r.status === 200);
  t("grants the plan's pages", ws().page_limit_base === 500, ws());
  t("activates the workspace", ws().subscription_status === "active");
  t("restores suspended pages", pagesWith("published") === 1);
}

console.log("\n=== plan changes made in the Stripe portal ===");
{
  // The portal swaps the price; metadata still says what was first bought.
  reset();
  await updated(subscription("sub_a", "agency", { boughtAs: "starter" }));
  t("an upgrade grants the new plan's pages", ws().page_limit_base === 5000, ws());
  t("an upgrade records the new plan", ws().plan === "agency", ws().plan);

  reset({ page_limit_base: 5000, plan: "agency", subscription_status: "active" });
  await updated(subscription("sub_a", "starter", { boughtAs: "agency" }));
  t("a downgrade lowers the limit", ws().page_limit_base === 100, ws());

  // Hand-made price with no metadata: the amount charged identifies the plan.
  reset();
  const bare = subscription("sub_a", "agency", { boughtAs: "starter" });
  bare.items.data[0].price.metadata = {};
  await updated(bare);
  t("an untagged price is identified by its amount", ws().page_limit_base === 5000, ws());

  // A negotiated price matches no plan; checkout metadata is the last resort.
  reset();
  const custom = subscription("sub_a", "scale");
  custom.items.data[0].price = { id: "price_custom", unit_amount: 7700, metadata: {} };
  await updated(custom);
  t("a negotiated price falls back to the plan bought", ws().page_limit_base === 1000, ws());

  reset();
  const unknown = subscription("sub_a", "scale", { boughtAs: "" });
  unknown.items.data[0].price = { id: "price_odd", unit_amount: 7700, metadata: {} };
  await updated(unknown);
  t("an unidentifiable plan leaves the limit alone", ws().page_limit_base === 25, ws());
  t(
    "an unidentifiable plan is flagged for a human",
    db.rows("billing_events").some((e) => e.data.severity === "needs_human"),
  );

  // Monthly AI credits follow the plan being paid for, not the stored row.
  reset({ subscription_status: "active" });
  live.sub_a = subscription("sub_a", "agency", { boughtAs: "starter" });
  db.rows("subscriptions").push({
    workspace_id: WS,
    stripe_subscription_id: "sub_a",
    plan_tier: "starter",
    status: "active",
  });
  await send("invoice.paid", {
    id: "in_1",
    subscription: "sub_a",
    billing_reason: "subscription_cycle",
  });
  t(
    "AI credits follow the new plan",
    db.rows("credit_grants")[0]?._amount === 20000,
    db.rows("credit_grants"),
  );
}

console.log("\n=== a failed database write is never acknowledged ===");
{
  const cases: Array<[string, string, string, () => Promise<{ status: number; id: string }>]> = [
    [
      "the subscription row",
      "subscriptions",
      "upsert",
      () => updated(subscription("sub_a", "growth")),
    ],
    [
      "the workspace entitlement",
      "workspaces",
      "update",
      () => updated(subscription("sub_a", "growth")),
    ],
    [
      "restoring pages",
      "publish_tenant_pages",
      "rpc",
      () => updated(subscription("sub_a", "growth")),
    ],
    [
      "extra page capacity",
      "workspaces",
      "update",
      () =>
        updated(
          subscription("sub_x", "growth", { metadata: { workspace_id: WS, page_addon: "1" } }),
        ),
    ],
    [
      "an affiliate add-on",
      "workspace_affiliate_settings",
      "upsert",
      () =>
        updated(
          subscription("sub_x", "growth", {
            metadata: { workspace_id: WS, addon_key: "affiliate-pro" },
          }),
        ),
    ],
    [
      "a done-for-you add-on",
      "addon_requests",
      "insert",
      () =>
        updated(
          subscription("sub_x", "growth", { metadata: { workspace_id: WS, addon_key: "dmchamp" } }),
        ),
    ],
    [
      "a cancellation",
      "workspaces",
      "update",
      () => deleted(subscription("sub_a", "growth", { status: "canceled", ended_at: NOW })),
    ],
    [
      "a cancelled add-on",
      "workspaces",
      "update",
      () =>
        deleted(
          subscription("sub_x", "growth", { metadata: { workspace_id: WS, page_addon: "1" } }),
        ),
    ],
    [
      "a refund record",
      "billing_events",
      "insert",
      () =>
        send("charge.refunded", {
          id: "ch_1",
          customer: "cus_1",
          amount: 2900,
          amount_refunded: 2900,
        }),
    ],
    [
      "a dispute record",
      "billing_events",
      "insert",
      () => send("charge.dispute.created", { id: "dp_1", charge: "ch_1", amount: 2900 }),
    ],
    [
      "the lookup behind a paid invoice",
      "subscriptions",
      "select",
      () => {
        live.sub_a = subscription("sub_a", "growth");
        return send("invoice.paid", {
          id: "in_1",
          subscription: "sub_a",
          billing_reason: "subscription_cycle",
        });
      },
    ],
  ];
  for (const [what, table, op, go] of cases) {
    reset({}, ["billing_suspended"]);
    db.fail(table, op);
    const r = await go();
    t(`${what}: Stripe is asked to retry`, r.status === 500, `status ${r.status}`);
    t(
      `${what}: the event is left as an error`,
      eventRow(r.id)?.processing_status === "error",
      eventRow(r.id),
    );
  }

  reset({}, ["billing_suspended"]);
  db.fail("workspaces", "update");
  const sub = subscription("sub_a", "growth");
  await updated(sub, { id: "evt_retry" });
  db.heal();
  const again = await updated(sub, { id: "evt_retry" });
  t(
    "Stripe's retry then delivers what was paid for",
    again.status === 200 && ws().page_limit_base === 500 && pagesWith("published") === 1,
    ws(),
  );
}

console.log("\n=== the grace period is seven days from the failed payment ===");
{
  // Stripe has already moved the period a month ahead when the card declines.
  reset({ subscription_status: "active", current_period_end: iso(NOW) }, ["published"]);
  const late = subscription("sub_a", "growth", { status: "past_due" });
  await updated(late);
  t("pages stay up on day 6", capacityAt(NOW + 6 * DAY).serve);
  t("pages stop on day 8", !capacityAt(NOW + 8 * DAY).serve, capacityAt(NOW + 8 * DAY));
  t(
    "the customer is told the real date",
    capacityAt(NOW + DAY).reason.includes("2026-06-08"),
    capacityAt(NOW + DAY).reason,
  );
  await updated(late, { created: NOW + 5 * DAY });
  t(
    "a later retry does not restart the clock",
    !capacityAt(NOW + 8 * DAY).serve,
    ws().current_period_end,
  );

  await updated(subscription("sub_a", "growth"), { created: NOW + 6 * DAY });
  t("paying restores the full period", ws().current_period_end === iso(NOW + 30 * DAY), ws());

  // An upgrade whose first charge fails mid-period must get its week too.
  reset({ subscription_status: "active", current_period_end: iso(NOW + 5 * DAY) });
  await updated(
    subscription("sub_a", "agency", {
      status: "past_due",
      current_period_start: NOW - 25 * DAY,
      current_period_end: NOW + 5 * DAY,
    }),
  );
  t("a failed mid-period charge still gets a week", capacityAt(NOW + 6 * DAY).serve);
}

console.log("\n=== a cancelled customer is told the truth ===");
{
  for (const [how, was] of [
    ["cancelled immediately", "active"],
    ["cancelled after failed payments", "past_due"],
  ]) {
    reset({ subscription_status: was, current_period_end: iso(NOW + 30 * DAY) }, ["published"]);
    await deleted(subscription("sub_a", "growth", { status: "canceled", ended_at: NOW }));
    t(`${how}: pages come down`, pagesWith("billing_suspended") === 1);
    t(
      `${how}: billing does not claim they are up`,
      !capacityAt(NOW + 60).serve,
      capacityAt(NOW + 60),
    );
  }
  // The same facts can arrive as an `updated` event instead.
  reset({ subscription_status: "active", current_period_end: iso(NOW + 30 * DAY) }, ["published"]);
  await updated(subscription("sub_a", "growth", { status: "canceled", ended_at: NOW }));
  t(
    "the same holds when it arrives as an update",
    !capacityAt(NOW + 60).serve,
    capacityAt(NOW + 60),
  );

  reset({ subscription_status: "active" }, ["published"]);
  await updated(subscription("sub_a", "growth", { cancel_at_period_end: true }));
  t("cancelling at period end keeps pages up until then", capacityAt(NOW + 29 * DAY).serve);
  t("the scheduled end is recorded", db.rows("subscriptions")[0].cancel_at_period_end === true);

  reset({ subscription_status: "active" });
  await updated(subscription("sub_a", "growth", { cancel_at: NOW + 30 * DAY }));
  t(
    "an end date set through cancel_at counts too",
    db.rows("subscriptions")[0].cancel_at_period_end === true,
    db.rows("subscriptions")[0],
  );
}

console.log("\n=== an old subscription cannot override the current one ===");
{
  const paying = subscription("sub_new", "agency", { created: NOW - DAY });
  const olds: Array<[string, any]> = [
    ["an abandoned checkout expiring", { status: "incomplete_expired" }],
    ["an old plan being cancelled", { status: "canceled", ended_at: NOW }],
    ["an old plan going unpaid", { status: "unpaid" }],
    ["an old plan failing payment", { status: "past_due" }],
    ["an old plan renewing", { status: "active" }],
  ];
  for (const [what, over] of olds) {
    reset({}, ["published", "published"]);
    await updated(paying);
    await updated(subscription("sub_old", "starter", over));
    t(
      `${what}: the paying customer is untouched`,
      ws().subscription_status === "active" &&
        ws().page_limit_base === 5000 &&
        ws().plan === "agency" &&
        pagesWith("published") === 2,
      { ws: ws(), up: pagesWith("published") },
    );
  }

  reset({}, ["published"]);
  await updated(paying);
  await deleted(subscription("sub_old", "starter", { status: "canceled", ended_at: NOW }));
  t(
    "deleting the old plan leaves the new one alone",
    ws().subscription_status === "active" && pagesWith("published") === 1,
    ws(),
  );

  // Two live plans, the newer one ends: fall back to the one still paid for.
  reset({}, ["published"]);
  await updated(subscription("sub_old", "starter"));
  await updated(paying);
  await deleted({ ...paying, status: "canceled", ended_at: NOW });
  t(
    "losing the bigger plan falls back to the smaller one",
    ws().subscription_status === "active" &&
      ws().page_limit_base === 100 &&
      pagesWith("published") === 1,
    ws(),
  );

  // Our row says active, Stripe says otherwise: Stripe wins.
  reset({ subscription_status: "active" }, ["published"]);
  db.rows("subscriptions").push({
    workspace_id: WS,
    stripe_subscription_id: "sub_stale",
    status: "active",
  });
  live.sub_stale = subscription("sub_stale", "agency", { status: "canceled", ended_at: NOW - DAY });
  await deleted(subscription("sub_a", "growth", { status: "canceled", ended_at: NOW }));
  t(
    "a stale row cannot keep a cancelled workspace up",
    ws().subscription_status === "canceled",
    ws(),
  );

  // A leftover row Stripe does not know must not block a real purchase; an
  // outage must not be mistaken for one.
  const leftover = { workspace_id: WS, status: "active" };
  reset();
  db.rows("subscriptions").push({ ...leftover, stripe_subscription_id: "sub_gone" });
  const ok = await updated(subscription("sub_a", "growth"));
  t("a row unknown to Stripe is skipped", ok.status === 200 && ws().page_limit_base === 500, ws());
  reset();
  db.rows("subscriptions").push({ ...leftover, stripe_subscription_id: "sub_outage" });
  const down = await updated(subscription("sub_a", "growth"));
  t("a Stripe outage is retried", down.status === 500, `status ${down.status}`);

  reset({}, ["published"]);
  await deleted(subscription("sub_a", "growth", { status: "incomplete_expired" }));
  t(
    "an unpaid checkout being deleted does not end a running trial",
    ws().subscription_status === "trialing" && pagesWith("published") === 1,
    ws(),
  );

  // Someone on a trial opens checkout and walks away.
  for (const status of ["incomplete", "incomplete_expired"]) {
    reset({}, ["published"]);
    await updated(subscription("sub_a", "growth", { status }));
    t(
      `a checkout left ${status} does not end a running trial`,
      ws().subscription_status === "trialing" && pagesWith("published") === 1,
      ws(),
    );
  }
}

console.log("\n=== events in Stripe's current format ===");
{
  // Since 2025-03-31 an invoice names its subscription under `parent`, a
  // subscription's period is on its items, and a charge has no `invoice`. The
  // endpoint's own version decides the format, whatever this code asks for.
  const newInvoice = (over = {}) => ({
    id: "in_new",
    object: "invoice",
    billing_reason: "subscription_create",
    parent: { type: "subscription_details", subscription_details: { subscription: "sub_a" } },
    ...over,
  });
  const inNewFormat = (sub: any) => {
    const { current_period_start, current_period_end, ...rest } = structuredClone(sub);
    Object.assign(rest.items.data[0], { current_period_start, current_period_end });
    return rest;
  };

  reset({}, ["billing_suspended"]);
  live.sub_a = subscription("sub_a", "growth");
  ws().subscription_status = "active";
  ws().page_limit_base = 500;
  await send("invoice.paid", newInvoice());
  t(
    "a paid invoice grants the monthly AI allowance",
    db.rows("credit_grants")[0]?._amount === 2500,
    db.rows("credit_grants"),
  );
  t("a paid invoice restores suspended pages", pagesWith("published") === 1);

  reset({ subscription_status: "active" });
  db.rows("subscriptions").push({ workspace_id: WS, stripe_subscription_id: "sub_a" });
  await send("invoice.payment_failed", newInvoice({ attempt_count: 1 }));
  t(
    "a failed payment is recorded for the workspace",
    db.rows("billing_events").some((e) => e.event_type === "payment_failed"),
    db.rows("billing_events"),
  );

  reset();
  const sub = inNewFormat(subscription("sub_a", "growth", { cancel_at: NOW + 30 * DAY }));
  await updated(sub);
  t("the paid-until date is kept", ws().current_period_end === iso(NOW + 30 * DAY), ws());
  t(
    "a plan set to end with its period is marked as ending",
    db.rows("subscriptions")[0]?.cancel_at_period_end === true,
    db.rows("subscriptions"),
  );

  reset();
  db.tables.stripe_customers = [];
  db.rows("subscriptions").push({ workspace_id: WS, stripe_subscription_id: "sub_a" });
  await send("charge.refunded", {
    id: "ch_linked",
    customer: null,
    amount: 5900,
    amount_refunded: 5900,
    currency: "usd",
  });
  t(
    "a refund is traced to its workspace",
    db
      .rows("billing_events")
      .some((e) => e.event_type === "charge_refunded" && e.workspace_id === WS),
    db.rows("billing_events"),
  );
}

console.log("\n=== a free grant outlives the subscription ===");
{
  reset({ subscription_status: "active" }, ["published", "published", "published"]);
  db.rpcs.publish_tenant_pages = publishGate(db, () => 2);
  await deleted(subscription("sub_a", "growth", { status: "canceled", ended_at: NOW }));
  t(
    "granted pages stay up after cancelling",
    pagesWith("published") === 2,
    db.rows("tenant_pages"),
  );
  t("pages beyond the grant come down", pagesWith("billing_suspended") === 1);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("Failed: " + failed.join(", "));
  process.exit(1);
}
