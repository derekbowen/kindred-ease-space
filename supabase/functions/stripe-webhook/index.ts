import Stripe from "https://esm.sh/stripe@14.21.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import {
  creditsForTier,
  pagesForTier,
  tierByMonthlyPrice,
  PAGE_ADDON,
  ADDON_CATALOG,
  isAddonKey,
} from "../_shared/stripe-catalog.ts";

// Stripe is payment truth; this webhook projects it into the entitlement state
// the app runs on (workspaces.page_limit_* + subscriptions + credit grants).
// Every event is signature-verified, idempotent (stripe_webhook_events), and
// audited (billing_events).

type Admin = ReturnType<typeof createClient>;

/**
 * The test-mode deployment shares SUPABASE_URL and the service role with the
 * live one, and every handler below takes its workspace id from Stripe
 * metadata. Anyone who can create test-mode objects (test-dashboard access, a
 * leaked sk_test) could therefore have the test deployment set the plan,
 * capacity, page status or credits of ANY workspace. So in test mode a
 * workspace must be listed in the STRIPE_TEST_WORKSPACE_IDS function secret
 * (comma-separated workspace UUIDs — a throwaway workspace created for the
 * proof, never a customer's) before any write for it; anything else is
 * refused with this error before any write happens. The allowlist is
 * configuration, not data: nothing in the shared database (such as a
 * workspace flag a SQL mistake could set on a real tenant) can widen it.
 * Unset or empty means every test-mode event that would write is refused.
 * Events that resolve no workspace at all are refused the same way in test
 * mode (they would otherwise write an unattributed audit row or update a
 * subscription by its id alone). A no-op on the live deployment, which never
 * reads the allowlist.
 */
export class TestModeWorkspaceRefused extends Error {
  readonly workspaceId: string | null;
  constructor(workspaceId: string | null) {
    super(
      workspaceId
        ? `test mode: workspace ${workspaceId} is not in STRIPE_TEST_WORKSPACE_IDS; no changes made`
        : "test mode: the event resolves to no workspace; no changes made",
    );
    this.name = "TestModeWorkspaceRefused";
    this.workspaceId = workspaceId;
  }
}

/** What the refused event's audit row says, and the `ignored` reason Stripe sees. */
export const TEST_MODE_WORKSPACE_REFUSED_ERROR =
  "test mode: workspace is not in STRIPE_TEST_WORKSPACE_IDS; no changes made";
export const TEST_MODE_WORKSPACE_REFUSED_REASON = "workspace_not_allowlisted";
export const TEST_MODE_WORKSPACE_UNRESOLVED_ERROR =
  "test mode: the event resolves to no workspace; no changes made";
export const TEST_MODE_WORKSPACE_UNRESOLVED_REASON = "workspace_unresolved";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * STRIPE_TEST_WORKSPACE_IDS, parsed: comma-separated workspace UUIDs,
 * compared lower-case. Anything that is not a UUID is dropped, never
 * matched loosely. Unset or empty is the empty set — every write refused.
 */
export function parseTestWorkspaceIds(raw: string | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const part of String(raw ?? "").split(",")) {
    const id = part.trim().toLowerCase();
    if (UUID_RE.test(id)) ids.add(id);
  }
  return ids;
}

/**
 * The test-mode gate, run before the first write of every handler. `null`
 * (nothing resolved) is refused too: in test mode nothing is written that
 * cannot be pinned to an allowlisted workspace.
 */
function assertTestModeWorkspace(
  env: { test: boolean },
  workspace_id: string | null | undefined,
): void {
  if (!env.test) return;
  if (!workspace_id) throw new TestModeWorkspaceRefused(null);
  const allowed = parseTestWorkspaceIds(Deno.env.get("STRIPE_TEST_WORKSPACE_IDS"));
  if (!allowed.has(String(workspace_id).trim().toLowerCase())) {
    throw new TestModeWorkspaceRefused(workspace_id);
  }
}

/**
 * Run a database call and throw if it failed.
 *
 * supabase-js reports a failed write by RETURNING an error, not by throwing.
 * Every write below used to be a bare await, so a failure was invisible: the
 * event was marked processed, Stripe got a 200 and never retried, and the
 * customer had paid for something they did not receive. Throwing here reaches
 * the 500 at the bottom of the handler, which is what makes Stripe try again.
 */
async function must<T>(
  what: string,
  query: PromiseLike<{ data: T; error: { message: string } | null }>,
): Promise<T> {
  const { data, error } = await query;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}

const idOf = (ref: unknown): string | null =>
  typeof ref === "string" ? ref : ((ref as { id?: string } | null | undefined)?.id ?? null);

/**
 * The next two read a field from where the 2024-06-20 API has it, or from where
 * 2025-03-31 moved it. An event arrives in its ENDPOINT's version, which is set
 * in Stripe; the version this code pins covers only what it fetches itself.
 */
function subscriptionIdOf(invoice: Stripe.Invoice): string | null {
  const moved = (
    invoice as unknown as { parent?: { subscription_details?: { subscription?: unknown } | null } }
  ).parent?.subscription_details?.subscription;
  return idOf(invoice.subscription) ?? idOf(moved);
}
function periodEndOf(sub: Stripe.Subscription): number | null {
  if (typeof sub.current_period_end === "number") return sub.current_period_end;
  const ends = sub.items.data
    .map((item) => (item as unknown as { current_period_end?: unknown }).current_period_end)
    .filter((end): end is number => typeof end === "number");
  return ends.length > 0 ? Math.max(...ends) : null;
}

/**
 * Which workspace a charge belongs to.
 *
 * Preferred route is charge -> invoice -> subscription, because the
 * subscriptions table is keyed by stripe_subscription_id and is the same link
 * every other handler uses. A one-off charge has no invoice, so fall back to
 * the customer mapping.
 *
 * Returns null when nothing matches: a refund or dispute must still be recorded
 * even when we cannot attribute it, and an unattributed one is exactly the case
 * a human needs to see. A database failure is different — that throws, so the
 * event is retried rather than recorded against nobody.
 */
async function workspaceForCharge(
  admin: Admin,
  stripe: Stripe,
  charge: Stripe.Charge,
): Promise<string | null> {
  let invoiceId = idOf(charge.invoice);
  if (charge.invoice === undefined) {
    // Newer event versions leave the field out; the version pinned here has it.
    try {
      invoiceId = idOf((await stripe.charges.retrieve(charge.id)).invoice);
    } catch (e) {
      console.error(`[stripe-webhook] charge lookup failed for ${charge.id}`, e);
    }
  }
  if (invoiceId) {
    let subId: string | null = null;
    try {
      const invoice = await stripe.invoices.retrieve(invoiceId);
      subId = subscriptionIdOf(invoice);
    } catch (e) {
      console.error(`[stripe-webhook] invoice lookup failed for charge ${charge.id}`, e);
    }
    if (subId) {
      const data = await must(
        "subscription lookup",
        admin
          .from("subscriptions")
          .select("workspace_id")
          .eq("stripe_subscription_id", subId)
          .maybeSingle(),
      );
      if (data?.workspace_id) return data.workspace_id as string;
    }
  }

  const customerId =
    typeof charge.customer === "string" ? charge.customer : (charge.customer?.id ?? null);
  if (customerId) {
    const data = await must(
      "customer lookup",
      admin
        .from("stripe_customers")
        .select("workspace_id")
        .eq("stripe_customer_id", customerId)
        .maybeSingle(),
    );
    if (data?.workspace_id) return data.workspace_id as string;
  }
  return null;
}

async function logBilling(
  admin: Admin,
  workspace_id: string | null,
  event_type: string,
  stripe_event_id: string,
  data: Record<string, unknown> = {},
  // Set where the audit row IS the outcome (refunds, disputes, a plan nobody
  // can identify). Elsewhere the entitlement has already been written, and a
  // retry would repeat work that succeeded just to record it.
  { required = false }: { required?: boolean } = {},
) {
  const { error } = await admin.from("billing_events").insert({
    workspace_id,
    event_type,
    stripe_event_id,
    data,
  });
  if (error) {
    if (required) throw new Error(`billing_events insert (${event_type}): ${error.message}`);
    console.error("billing_events insert failed", error.message);
  }
}

// Billing suspension keeps content, kills publication: published pages flip to
// billing_suspended (public routes and sitemaps only serve status='published',
// so suspended URLs 404 and leave the sitemap automatically). Reactivation
// flips them back — same rows, same slugs, same URLs.
async function suspendPages(admin: Admin, workspace_id: string) {
  const { error, count } = await admin
    .from("tenant_pages")
    .update({ status: "billing_suspended" }, { count: "exact" })
    .eq("workspace_id", workspace_id)
    .eq("status", "published");
  if (error) throw new Error(`suspend pages: ${error.message}`);
  return count ?? 0;
}

/**
 * Which Stripe mode this deployment serves. The same source is deployed twice:
 * as `stripe-webhook` (live keys) and as `stripe-webhook-test` (test-mode keys
 * under the _TEST names). Edge function secrets are project-wide, so the
 * deployment name — visible in the request path — is what selects the secrets.
 * A test-mode endpoint can then be exercised end to end against the deployed
 * code without ever touching the live signing secret.
 *
 * The deployment name is the FIRST path segment after the platform prefix
 * (`/functions/v1/<name>[/...]` at Supabase, `/<name>[/...]` served locally).
 * Matching that segment, not how the path ends, means a sub-path request to
 * the live function (`/stripe-webhook/stripe-webhook-test`) stays live: the
 * live deployment cannot be steered onto the test signing secret.
 */
export function stripeDeploymentName(url: string): string {
  const path = new URL(url).pathname.replace(/^\/functions\/v1(?=\/|$)/, "");
  return path.split("/").find((segment) => segment.length > 0) ?? "";
}

export function stripeEnvFor(url: string) {
  const test = stripeDeploymentName(url) === "stripe-webhook-test";
  const suffix = test ? "_TEST" : "";
  return {
    test,
    apiKey: Deno.env.get("STRIPE_SECRET_KEY" + suffix),
    webhookSecret: Deno.env.get("STRIPE_WEBHOOK_SECRET" + suffix),
  };
}

/**
 * Bring billing-suspended pages back at their original URLs, through the same
 * atomic capacity gate as a publish (publish_tenant_pages), oldest first.
 *
 * Used when payment is restored, so coming back on a smaller plan never gives
 * more live pages than it pays for; and after a cancellation, because losing a
 * subscription does not mean losing an admin grant. The gate decides how many
 * fit. Pages beyond it stay suspended, content and URLs intact.
 */
async function reactivatePages(admin: Admin, workspace_id: string) {
  const BATCH = 1000; // PostgREST returns at most 1,000 rows per read
  let total = 0;
  while (true) {
    const rows = await must(
      "suspended page read",
      admin
        .from("tenant_pages")
        .select("id")
        .eq("workspace_id", workspace_id)
        .eq("status", "billing_suspended")
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .limit(BATCH),
    );
    const ids = ((rows ?? []) as Array<{ id: string }>).map((r) => r.id);
    if (ids.length === 0) return total;
    const result = (await must(
      "page republish",
      admin.rpc("publish_tenant_pages", { _workspace_id: workspace_id, _page_ids: ids }),
    )) as { published?: number } | null;
    const published = Number(result?.published ?? 0);
    total += published;
    if (published < ids.length || ids.length < BATCH) return total;
  }
}

/**
 * Which plan a subscription is paying for NOW.
 *
 * The price is the evidence. `sub.metadata.plan_tier` is written once, at
 * checkout, and Stripe's portal does not touch it when a customer switches
 * plan — so reading it first meant an upgrade to Agency was charged at $299 and
 * kept Starter's 100 pages, and a downgrade kept the bigger limit. It is only
 * the last resort, for a negotiated price that matches nothing in the catalog.
 */
async function currentPlan(
  stripe: Stripe,
  sub: Stripe.Subscription,
): Promise<{ tier: string; source: "price" | "amount" | "checkout" | "none" }> {
  const price = sub.items.data[0]?.price;
  const tagged =
    price?.metadata?.plan_tier ??
    (await resolveTierFromPrice(stripe, price?.id ?? null).catch(() => undefined));
  if (tagged && pagesForTier(tagged) > 0) return { tier: tagged, source: "price" };
  // A price made by hand in the dashboard often has no metadata. What the
  // customer is charged still identifies the plan.
  const byAmount = tierByMonthlyPrice(price?.unit_amount);
  if (byAmount) return { tier: byAmount, source: "amount" };
  const bought = sub.metadata?.plan_tier;
  if (bought && pagesForTier(bought) > 0) return { tier: bought, source: "checkout" };
  return { tier: tagged || bought || "unknown", source: "none" };
}

/** Statuses that keep pages online, strongest claim first. */
function standing(status: string): number {
  if (status === "active" || status === "trialing") return 2;
  if (status === "past_due") return 1;
  return 0;
}

/**
 * The subscription that decides this workspace's entitlement.
 *
 * A workspace can have several: an abandoned checkout, a plan that was replaced,
 * a second one bought by mistake. Events arrive for all of them, and the last to
 * arrive used to win — so an old one ending could take down a paying customer's
 * pages. The best-standing subscription governs; between equals, the newest.
 *
 * Our own rows only say where to look. Stripe is asked for the current state, so
 * a row left "active" by a missed event cannot keep a cancelled workspace up.
 */
async function governingSubscription(
  admin: Admin,
  stripe: Stripe,
  workspace_id: string,
  sub: Stripe.Subscription,
): Promise<Stripe.Subscription> {
  const rows = await must(
    "other subscriptions",
    admin
      .from("subscriptions")
      .select("stripe_subscription_id")
      .eq("workspace_id", workspace_id)
      .neq("stripe_subscription_id", sub.id)
      .in("status", ["active", "trialing", "past_due"]),
  );
  let best = sub;
  for (const row of (rows ?? []) as Array<{ stripe_subscription_id: string | null }>) {
    if (!row.stripe_subscription_id) continue;
    let other: Stripe.Subscription;
    try {
      other = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
    } catch (e) {
      // Stripe has never heard of it (a leftover test-mode row, say). That will
      // not change on retry, and it must not block a real customer. Anything
      // else is an outage: throw, and let Stripe redeliver.
      if ((e as { code?: string })?.code === "resource_missing") continue;
      throw e;
    }
    const gap = standing(other.status) - standing(best.status);
    if (gap > 0 || (gap === 0 && standing(other.status) > 0 && other.created > best.created)) {
      best = other;
    }
  }
  return best;
}

const isoDate = (seconds: number) => new Date(seconds * 1000).toISOString();

/**
 * The date up to which this customer has actually paid.
 *
 * `workspaces.current_period_end` is what src/lib/billing-capacity.ts and its
 * SQL twin count from, and both read it as "paid until". Stripe's field means
 * "invoiced until", and it moves forward when the renewal invoice is created,
 * before the card is charged. Copying it across gave a failed renewal the whole
 * unpaid month plus the seven days' grace, and told a customer whose plan had
 * already been cancelled that their pages were still up.
 */
async function paidThrough(
  admin: Admin,
  workspace_id: string,
  sub: Stripe.Subscription,
  eventCreated: number,
): Promise<string | null> {
  // Can be absent on some subscription states; new Date(NaN) would throw.
  const periodEnd = periodEndOf(sub);
  if (standing(sub.status) === 2) return periodEnd === null ? null : isoDate(periodEnd);

  const notAfter = (limit: number) => Math.min(periodEnd ?? limit, limit);
  if (sub.status !== "past_due") return isoDate(notAfter(sub.ended_at ?? eventCreated));

  // The clock starts at the first failure. Every later retry sends another
  // past_due event, and those must not restart it.
  const failedAt = notAfter(eventCreated);
  const ws = await must(
    "workspace billing read",
    admin
      .from("workspaces")
      .select("subscription_status, current_period_end")
      .eq("id", workspace_id)
      .maybeSingle(),
  );
  const started =
    ws?.subscription_status === "past_due" && ws.current_period_end
      ? Date.parse(ws.current_period_end as string) / 1000
      : NaN;
  return isoDate(started < failedAt ? started : failedAt);
}

/** Write what `sub` entitles this workspace to, and bring its pages in line. */
async function applyPlan(
  admin: Admin,
  stripe: Stripe,
  workspace_id: string,
  sub: Stripe.Subscription,
  event: Stripe.Event,
) {
  const { tier } = await currentPlan(stripe, sub);
  const includedPages = pagesForTier(tier);
  const entitled = standing(sub.status) > 0;

  const patch: Record<string, unknown> = {
    subscription_status: sub.status,
    current_period_end: await paidThrough(admin, workspace_id, sub, event.created),
  };
  if (includedPages > 0) {
    patch.plan = tier;
    // Entitlement: the plan's capacity while the subscription is entitled
    // (active/trialing/past_due keeps pages online — grace period).
    if (entitled) patch.page_limit_base = includedPages;
  }
  await must(
    "workspace entitlement",
    admin.from("workspaces").update(patch).eq("id", workspace_id),
  );

  if (entitled) {
    // Payment truth restored (e.g. past_due -> active): bring any
    // billing-suspended pages back at their original URLs.
    const restored = await reactivatePages(admin, workspace_id);
    if (restored > 0) {
      await logBilling(admin, workspace_id, "pages_reactivated", event.id, { restored });
    }
  } else if (["canceled", "unpaid"].includes(sub.status)) {
    // Suspend publication, keep the content. The rows (and their slugs/URLs)
    // survive so payment restores everything.
    const suspended = await suspendPages(admin, workspace_id);
    const kept = await reactivatePages(admin, workspace_id);
    await logBilling(admin, workspace_id, "pages_suspended", event.id, {
      suspended: Math.max(suspended - kept, 0),
      kept_by_grant: kept,
      reason: sub.status,
    });
  }
}

/** Bring the workspace up to date after something happened to `sub`. */
async function syncWorkspace(
  admin: Admin,
  stripe: Stripe,
  workspace_id: string,
  sub: Stripe.Subscription,
  event: Stripe.Event,
) {
  // A checkout that was never paid for says nothing about the workspace.
  // Applying it ended the trial of anyone who opened checkout and left.
  if (sub.status === "incomplete" || sub.status === "incomplete_expired") return;
  const governing = await governingSubscription(admin, stripe, workspace_id, sub);
  if (governing.id !== sub.id) {
    // The event is about another subscription. Its own row is recorded by the
    // caller; the workspace and its pages belong to the governing one.
    await logBilling(admin, workspace_id, "stale_subscription_event_ignored", event.id, {
      subscription: sub.id,
      status: sub.status,
      current_subscription: governing.id,
    });
  }
  await applyPlan(admin, stripe, workspace_id, governing, event);
}

Deno.serve(async (req) => {
  // Initialize per-request, not at module scope. A missing/rotated
  // STRIPE_SECRET_KEY at module scope crashes worker cold-start with an
  // opaque error instead of returning a clean 500 per request.
  const env = stripeEnvFor(req.url);
  const stripe = new Stripe(env.apiKey!, { apiVersion: "2024-06-20" });
  const admin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const sig = req.headers.get("stripe-signature");
  const secret = env.webhookSecret;
  const body = await req.text();

  let event: Stripe.Event;
  try {
    if (!sig || !secret) throw new Error("missing signature/secret");
    event = await stripe.webhooks.constructEventAsync(body, sig, secret);
  } catch (e) {
    console.error("webhook verify failed", e);
    return new Response(JSON.stringify({ error: "Invalid webhook signature" }), { status: 400 });
  }

  // A live deployment only acts on live events and the test deployment only on
  // test events. Stripe keeps the two endpoints separate, so a mismatch here
  // means a misconfigured endpoint; acknowledge it (a 4xx would make Stripe
  // retry forever) and touch nothing.
  if (event.livemode === env.test) {
    console.warn(
      `[stripe-webhook] ignoring ${event.type} ${event.id}: livemode=${event.livemode} on ${env.test ? "test" : "live"} deployment`,
    );
    return new Response(JSON.stringify({ received: true, ignored: "mode_mismatch" }), {
      status: 200,
    });
  }

  // Idempotency: claim the event id before doing business work. A concurrent or
  // repeated delivery either sees "processed" (ack + skip) or reclaims a
  // crashed/failed attempt (safe: every handler below is itself idempotent).
  const { error: claimErr } = await admin.from("stripe_webhook_events").insert({
    stripe_event_id: event.id,
    event_type: event.type,
  });
  if (claimErr) {
    if (claimErr.code === "23505") {
      const { data: prior } = await admin
        .from("stripe_webhook_events")
        .select("processing_status")
        .eq("stripe_event_id", event.id)
        .maybeSingle();
      if (prior?.processing_status === "processed") {
        return new Response(JSON.stringify({ received: true, duplicate: true }), { status: 200 });
      }
      // previous attempt crashed or errored — reprocess
    } else {
      console.error("webhook event claim failed", claimErr.message);
      // Fail loud: better a Stripe retry than an unaudited business action.
      return new Response(JSON.stringify({ error: "event log unavailable" }), { status: 500 });
    }
  }

  const markEvent = async (status: "processed" | "error", errText?: string) => {
    const { error } = await admin
      .from("stripe_webhook_events")
      .update({
        processing_status: status,
        processed_at: new Date().toISOString(),
        error: errText ?? null,
      })
      .eq("stripe_event_id", event.id);
    // Bookkeeping only: the work itself has already succeeded or failed.
    if (error) console.error(`could not mark event ${event.id} ${status}`, error.message);
  };

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const s = event.data.object as Stripe.Checkout.Session;
        const workspace_id = s.metadata?.workspace_id;
        const mode = s.metadata?.mode;
        if (!workspace_id) break;
        assertTestModeWorkspace(env, workspace_id);

        if (mode === "credits") {
          const lineItems = await stripe.checkout.sessions.listLineItems(s.id);
          const qty = lineItems.data[0]?.quantity ?? 1;
          const creditsPerPack = Number(s.metadata?.credits_per_pack ?? 1000);
          const credits = creditsPerPack * qty;
          const { error: purchaseErr } = await admin.from("credit_purchases").insert({
            workspace_id,
            stripe_session_id: s.id,
            stripe_payment_intent_id: s.payment_intent as string,
            credits,
            amount_cents: s.amount_total ?? 0,
            currency: s.currency ?? "usd",
            status: "completed",
          });
          // A duplicate delivery (23505 on the unique stripe_session_id) must
          // NOT skip the grant: grant_credits is ledger-idempotent, so a replay
          // heals a previously-failed grant instead of stranding the customer.
          if (purchaseErr && purchaseErr.code !== "23505") throw purchaseErr;
          const { error: grantErr } = await admin.rpc("grant_credits", {
            _workspace_id: workspace_id,
            _amount: credits,
            _reason: "topup_purchase",
            _ref_type: "stripe_session",
            _ref_id: s.id,
            _metadata: {},
          });
          // Never ACK Stripe with a failed grant — a 500 makes Stripe retry.
          if (grantErr) throw grantErr;
          await logBilling(admin, workspace_id, "ai_topup_purchased", event.id, { credits });
        }
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated": {
        // Stripe does not guarantee event ordering; fetch the subscription's
        // CURRENT state so a delayed "updated" event can't resurrect a
        // canceled plan (canceled subscriptions remain retrievable).
        const evSub = event.data.object as Stripe.Subscription;
        let sub = evSub;
        try {
          sub = await stripe.subscriptions.retrieve(evSub.id);
        } catch (e) {
          console.warn(`subscription retrieve failed for ${evSub.id}; using event payload`, e);
        }
        const workspace_id = sub.metadata?.workspace_id ?? evSub.metadata?.workspace_id;
        if (!workspace_id) break;
        assertTestModeWorkspace(env, workspace_id);

        const entitled = standing(sub.status) > 0;

        // ---- feature add-ons (dmchamp / affiliate tiers) -------------------
        const addonKey = sub.metadata?.addon_key;
        if (addonKey && isAddonKey(addonKey)) {
          if (addonKey.startsWith("affiliate")) {
            await must(
              "affiliate add-on",
              admin.from("workspace_affiliate_settings").upsert(
                {
                  workspace_id,
                  addon_status:
                    sub.status === "trialing" ? "trialing" : entitled ? "active" : "canceled",
                  addon_tier: sub.metadata?.addon_tier || "standard",
                },
                { onConflict: "workspace_id" },
              ),
            );
          } else {
            const status = entitled ? "active" : "canceled";
            const existing = await must(
              "add-on lookup",
              admin
                .from("addon_requests")
                .select("id")
                .eq("workspace_id", workspace_id)
                .eq("addon_key", addonKey)
                .limit(1)
                .maybeSingle(),
            );
            if (existing) {
              await must(
                "add-on update",
                admin.from("addon_requests").update({ status }).eq("id", existing.id),
              );
            } else {
              await must(
                "add-on insert",
                admin.from("addon_requests").insert({
                  workspace_id,
                  addon_key: addonKey,
                  addon_name: ADDON_CATALOG[addonKey].name,
                  price_cents: ADDON_CATALOG[addonKey].priceCents,
                  status,
                }),
              );
              // White-glove add-ons need a human — surface the sale as a
              // high-priority support ticket instead of an unseen table row.
              const { data: wsRow } = await admin
                .from("workspaces")
                .select("name, slug")
                .eq("id", workspace_id)
                .maybeSingle();
              const { error: ticketErr } = await admin.from("support_tickets").insert({
                workspace_id,
                email: "billing@stripe-webhook.founders.click",
                name: "Stripe webhook",
                subject: `New add-on purchase: ${ADDON_CATALOG[addonKey].name}`,
                message: `Workspace "${wsRow?.name ?? workspace_id}" (${wsRow?.slug ?? ""}) subscribed to ${ADDON_CATALOG[addonKey].name} ($${(ADDON_CATALOG[addonKey].priceCents / 100).toFixed(0)}/mo). White-glove setup required — see addon_requests for status.`,
                category: "addon-fulfilment",
                priority: "high",
              });
              if (ticketErr) console.error("addon fulfilment ticket failed", ticketErr.message);
            }
          }
          await logBilling(admin, workspace_id, "feature_addon_updated", event.id, {
            addon_key: addonKey,
            status: sub.status,
          });
          break;
        }

        // ---- recurring page capacity add-on --------------------------------
        if (sub.metadata?.page_addon === "1") {
          const qty = sub.items.data[0]?.quantity ?? 1;
          const addonPages = entitled ? qty * PAGE_ADDON.pagesPerUnit : 0;
          await must(
            "page add-on",
            admin
              .from("workspaces")
              .update({ page_limit_addon: addonPages })
              .eq("id", workspace_id),
          );
          await logBilling(admin, workspace_id, "page_addon_updated", event.id, {
            quantity: qty,
            addon_pages: addonPages,
            status: sub.status,
          });
          break;
        }

        // ---- base page plan -------------------------------------------------
        const priceId = sub.items.data[0]?.price.id ?? null;
        const amount = sub.items.data[0]?.price.unit_amount ?? null;
        const { tier, source } = await currentPlan(stripe, sub);
        const includedPages = pagesForTier(tier);
        const periodEnd = periodEndOf(sub);

        await must(
          "subscription row",
          admin.from("subscriptions").upsert(
            {
              workspace_id,
              stripe_subscription_id: sub.id,
              stripe_price_id: priceId,
              plan_tier: tier,
              status: sub.status,
              current_period_end: periodEnd === null ? null : isoDate(periodEnd),
              // Stripe can express "ends with this period" either way.
              cancel_at_period_end:
                sub.cancel_at_period_end ||
                (typeof sub.cancel_at === "number" &&
                  periodEnd !== null &&
                  sub.cancel_at <= periodEnd),
            },
            { onConflict: "stripe_subscription_id" },
          ),
        );

        if (source === "amount" || source === "checkout") {
          console.warn(
            `[stripe-webhook] price ${priceId} has no usable plan_tier; read "${tier}" from ${source} (amount ${amount})`,
          );
          await logBilling(
            admin,
            workspace_id,
            source === "amount" ? "plan_tier_recovered_from_price" : "plan_tier_from_checkout",
            event.id,
            { subscription: sub.id, price: priceId, unit_amount: amount, recovered_tier: tier },
          );
        }
        // Unresolved: the customer is paying for something this catalog does not
        // describe. Never silent — that is a paying customer capped at trial
        // capacity, and it is invisible until they complain.
        if (source === "none") {
          console.error(
            `[stripe-webhook] UNRESOLVED PLAN: workspace ${workspace_id}, subscription ${sub.id}, ` +
              `price ${priceId}, tier "${tier}", amount ${amount}. ` +
              `Entitlement NOT granted — this customer may be paying for capacity they do not have.`,
          );
          await logBilling(
            admin,
            workspace_id,
            "plan_tier_unresolved",
            event.id,
            {
              subscription: sub.id,
              price: priceId,
              tier,
              unit_amount: amount,
              status: sub.status,
              severity: "needs_human",
            },
            { required: true },
          );
        }

        await syncWorkspace(admin, stripe, workspace_id, sub, event);

        await logBilling(admin, workspace_id, "subscription_updated", event.id, {
          plan_tier: tier,
          status: sub.status,
          included_pages: includedPages,
          cancel_at_period_end: sub.cancel_at_period_end,
        });
        break;
      }
      case "invoice.paid": {
        const inv = event.data.object as Stripe.Invoice;
        const subId = subscriptionIdOf(inv);
        if (!subId) break;

        // Resolve the workspace from our local row, falling back to Stripe when
        // the subscription.created event hasn't been processed yet. The plan
        // always comes from Stripe: our row may predate a plan change.
        const sub = await must(
          "subscription lookup",
          admin
            .from("subscriptions")
            .select("workspace_id")
            .eq("stripe_subscription_id", subId)
            .maybeSingle(),
        );
        const stripeSub = await stripe.subscriptions.retrieve(subId);
        // Feature/page add-on invoices don't grant AI credits.
        if (stripeSub.metadata?.addon_key || stripeSub.metadata?.page_addon === "1") break;
        const product_kind = stripeSub.metadata?.product_kind ?? null;
        const plan_tier = (await currentPlan(stripe, stripeSub)).tier;
        const workspace_id: string | null =
          sub?.workspace_id ?? stripeSub.metadata?.workspace_id ?? null;
        if (!workspace_id) break;
        assertTestModeWorkspace(env, workspace_id);

        // A paid invoice is proof of payment: restore suspended pages.
        const restored = await reactivatePages(admin, workspace_id);
        if (restored > 0) {
          await logBilling(admin, workspace_id, "pages_reactivated", event.id, { restored });
        }

        // Skip proration/update invoices — only grant on normal cycle or first invoice.
        const billingReason = inv.billing_reason;
        if (
          billingReason &&
          billingReason !== "subscription_cycle" &&
          billingReason !== "subscription_create"
        ) {
          break;
        }

        const credits = creditsForTier(plan_tier, product_kind);
        if (credits > 0) {
          // grant_credits is idempotent AND concurrency-safe on
          // (_reason, _ref_type, _ref_id) — a redelivered invoice.paid no-ops.
          const { error: grantErr } = await admin.rpc("grant_credits", {
            _workspace_id: workspace_id,
            _amount: credits,
            _reason: "monthly_grant",
            _ref_type: "stripe_invoice",
            _ref_id: inv.id,
            _metadata: { plan_tier },
          });
          // A silently-failed monthly grant loses the customer's included AI
          // allowance; throw so Stripe retries instead of getting a 200.
          if (grantErr) throw grantErr;
          await logBilling(admin, workspace_id, "monthly_ai_allowance_granted", event.id, {
            credits,
            plan_tier,
          });
        } else {
          console.warn(`invoice.paid: tier "${plan_tier}" resolved to 0 credits for sub ${subId}`);
        }
        break;
      }
      case "invoice.payment_failed": {
        const inv = event.data.object as Stripe.Invoice;
        const subId = subscriptionIdOf(inv);
        if (!subId) break;
        const sub = await must(
          "subscription lookup",
          admin
            .from("subscriptions")
            .select("workspace_id")
            .eq("stripe_subscription_id", subId)
            .maybeSingle(),
        );
        if (!sub?.workspace_id) break;
        assertTestModeWorkspace(env, sub.workspace_id);
        // Grace period: no page action on a failed payment — Stripe retries and
        // the subscription.updated (past_due) handler keeps pages online. Pages
        // suspend only when Stripe finally cancels/marks unpaid.
        await logBilling(admin, sub.workspace_id, "payment_failed", event.id, {
          attempt: inv.attempt_count,
          next_attempt: inv.next_payment_attempt,
        });
        break;
      }
      // ---- money going back out -------------------------------------------
      // Neither of these was handled. A refunded or disputed charge left every
      // granted allowance in place, so a customer who got their money back kept
      // the capacity it bought. Both are recorded rather than acted on
      // automatically: a dispute can still be resolved in the merchant's
      // favour, and a partial refund is not a cancellation. Stripe will move
      // the subscription's own status when it is decided, and entitlement is
      // derived from that status on every read (src/lib/billing-capacity.ts),
      // so the safe move here is to make the event impossible to miss.
      case "charge.refunded": {
        const charge = event.data.object as Stripe.Charge;
        const workspace_id = await workspaceForCharge(admin, stripe, charge);
        // Test mode: an unattributable refund is refused too, never logged
        // with a null workspace. Live mode records it for a human, as before.
        assertTestModeWorkspace(env, workspace_id);
        const fullyRefunded = charge.amount_refunded >= charge.amount;
        console.warn(
          `[stripe-webhook] charge ${charge.id} refunded ${charge.amount_refunded}/${charge.amount}` +
            ` for workspace ${workspace_id ?? "unknown"}`,
        );
        await logBilling(
          admin,
          workspace_id,
          "charge_refunded",
          event.id,
          {
            charge: charge.id,
            amount: charge.amount,
            amount_refunded: charge.amount_refunded,
            currency: charge.currency,
            fully_refunded: fullyRefunded,
            // A full refund means the period was not paid for after all. Flag it
            // for review rather than revoking automatically — a goodwill refund
            // on an otherwise-active subscription is a normal thing to do.
            severity: fullyRefunded ? "needs_human" : "info",
          },
          { required: true },
        );
        break;
      }
      case "charge.dispute.created": {
        const dispute = event.data.object as Stripe.Dispute;
        const chargeId =
          typeof dispute.charge === "string" ? dispute.charge : (dispute.charge?.id ?? null);
        let workspace_id: string | null = null;
        if (chargeId) {
          try {
            const charge = await stripe.charges.retrieve(chargeId);
            workspace_id = await workspaceForCharge(admin, stripe, charge);
          } catch (e) {
            console.error(`[stripe-webhook] dispute ${dispute.id}: charge lookup failed`, e);
          }
        }
        // Test mode: an unattributable dispute is refused too (see above).
        assertTestModeWorkspace(env, workspace_id);
        console.error(
          `[stripe-webhook] DISPUTE opened on charge ${chargeId ?? "?"} ` +
            `(${dispute.amount} ${dispute.currency}, reason "${dispute.reason}") ` +
            `for workspace ${workspace_id ?? "unknown"} — needs a human before the evidence deadline.`,
        );
        await logBilling(
          admin,
          workspace_id,
          "charge_disputed",
          event.id,
          {
            dispute: dispute.id,
            charge: chargeId,
            amount: dispute.amount,
            currency: dispute.currency,
            reason: dispute.reason,
            status: dispute.status,
            evidence_due_by: dispute.evidence_details?.due_by ?? null,
            severity: "needs_human",
          },
          { required: true },
        );
        break;
      }
      case "customer.subscription.deleted": {
        const sub = event.data.object as Stripe.Subscription;
        const addonKey = sub.metadata?.addon_key;
        const workspace_id = sub.metadata?.workspace_id;
        // Test mode: without an allowlisted workspace nothing is written — not
        // even the subscriptions update keyed by the subscription id alone.
        assertTestModeWorkspace(env, workspace_id);
        if (addonKey && isAddonKey(addonKey) && workspace_id) {
          if (addonKey.startsWith("affiliate")) {
            await must(
              "affiliate add-on cancellation",
              admin
                .from("workspace_affiliate_settings")
                .update({ addon_status: "canceled" })
                .eq("workspace_id", workspace_id),
            );
          } else {
            await must(
              "add-on cancellation",
              admin
                .from("addon_requests")
                .update({ status: "canceled" })
                .eq("workspace_id", workspace_id)
                .eq("addon_key", addonKey),
            );
          }
          await logBilling(admin, workspace_id, "feature_addon_canceled", event.id, {
            addon_key: addonKey,
          });
          break;
        }
        if (sub.metadata?.page_addon === "1" && workspace_id) {
          await must(
            "page add-on cancellation",
            admin.from("workspaces").update({ page_limit_addon: 0 }).eq("id", workspace_id),
          );
          await logBilling(admin, workspace_id, "page_addon_canceled", event.id, {});
          break;
        }
        await must(
          "subscription cancellation",
          admin
            .from("subscriptions")
            .update({ status: "canceled", cancel_at_period_end: false })
            .eq("stripe_subscription_id", sub.id),
        );
        if (workspace_id) {
          await syncWorkspace(admin, stripe, workspace_id, sub, event);
          await logBilling(admin, workspace_id, "subscription_canceled", event.id, {
            subscription: sub.id,
          });
        }
        break;
      }
    }
    await markEvent("processed");
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  } catch (e) {
    if (e instanceof TestModeWorkspaceRefused) {
      // Visible (the claimed event row records the refusal) but final: a 4xx
      // or 5xx would have Stripe redeliver an event that can never succeed.
      // The guard ran before the handler's first write, so nothing else
      // changed.
      console.warn(`[stripe-webhook] ${event.type} ${event.id} refused: ${e.message}`);
      const unresolved = e.workspaceId === null;
      await markEvent(
        "error",
        unresolved ? TEST_MODE_WORKSPACE_UNRESOLVED_ERROR : TEST_MODE_WORKSPACE_REFUSED_ERROR,
      );
      return new Response(
        JSON.stringify({
          received: true,
          ignored: unresolved
            ? TEST_MODE_WORKSPACE_UNRESOLVED_REASON
            : TEST_MODE_WORKSPACE_REFUSED_REASON,
        }),
        { status: 200 },
      );
    }
    console.error("webhook handler error", e);
    await markEvent("error", describeError(e));
    return new Response(JSON.stringify({ error: "Internal server error" }), { status: 500 });
  }
});

/**
 * supabase-js errors are plain objects, not Error instances; String(e) on one
 * is "[object Object]", which is what the audit row used to record for every
 * failed database write. Keep the message and code, bounded.
 */
function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object") {
    const o = e as { message?: unknown; code?: unknown };
    const parts = [
      typeof o.message === "string" ? o.message : null,
      typeof o.code === "string" ? `code=${o.code}` : null,
    ].filter(Boolean);
    if (parts.length) return parts.join(" ").slice(0, 500);
    try {
      return JSON.stringify(e).slice(0, 500);
    } catch {
      /* fall through */
    }
  }
  return String(e);
}

async function resolveTierFromPrice(stripe: Stripe, priceId: string | null) {
  if (!priceId) return "unknown";
  const price = await stripe.prices.retrieve(priceId);
  return price.metadata?.plan_tier ?? "unknown";
}
