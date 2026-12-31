import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { planByKey, TRIAL_PAGE_LIMIT } from "@/lib/plan-catalog";
import {
  decideCapacity,
  effectivePageLimit,
  internalAccessFields,
  type BillingState,
  type InternalAccessFields,
} from "@/lib/billing-capacity";
import {
  readGrantedPages,
  isGrantActive,
  isInternalUnlimited,
  isInternalUnlimitedOrFalse,
  type GrantRow,
} from "@/lib/entitlement-grants.server";

const sb = () => supabaseAdmin as any;

export type PageEntitlement = {
  planKey: string | null;
  planName: string;
  subscriptionStatus: string;
  monthlyPrice: number | null;
  pageLimit: number;
  pageLimitBase: number;
  pageLimitAddon: number;
  pageLimitBonus: number;
  /**
   * Pages from active admin grants (beta/promotional/manual). Additive on top
   * of paid capacity, and the entire allowance for a workspace with no usable
   * subscription — see workspace_entitlement_grants.
   */
  pageLimitGranted: number;
  publishedPages: number;
  draftPages: number;
  suspendedPages: number;
  remaining: number;
  currentPeriodEnd: string | null;
  /** The plan is live but will not renew. */
  cancelAtPeriodEnd: boolean;
  trialEndsAt: string | null;
  isTrial: boolean;
  aiBalance: number;
  /**
   * What the billing facts say right now, independent of whether a webhook
   * ever landed. `billingState`/`canPublish`/`pagesServe` are derived on every
   * read, so an entitlement can no longer outlive the subscription that paid
   * for it — see src/lib/billing-capacity.ts.
   */
  billingState: BillingState;
  canPublish: boolean;
  pagesServe: boolean;
  billingReason: string;
} & InternalAccessFields;

/**
 * The entitlement read the dashboard/billing/publishing UIs run on. Stripe is
 * payment truth; the webhook projects it into workspaces.page_limit_*; this is
 * the fast internal read of that state (§11 of the billing spec) — the client
 * can never supply or inflate its own limit.
 */
/** Count rows without fetching them.
 *
 *  This used to `select("status")` for the whole workspace and tally in JS.
 *  That is wrong at exactly the scale we sell: PostgREST caps returned rows,
 *  so a workspace above the cap reported FEWER published pages than it has,
 *  and `remaining` was correspondingly overstated. Plans go to 5,000 pages
 *  (10,000 grandfathered), so this was reachable on a normal Scale plan and
 *  above — the accounting broke precisely for the biggest customers.
 *
 *  The atomic gate in publish_tenant_pages() counts in SQL under an advisory
 *  lock, so nobody could actually over-publish. The damage was to what we
 *  TOLD the customer: a Scale customer at 1,200 published pages could be shown
 *  headroom they did not have, and only discover the truth when publish denied
 *  them. head:true returns the count and no rows.
 */
async function countByStatus(workspaceId: string, status: string): Promise<number> {
  const { count, error } = await sb()
    .from("tenant_pages")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId)
    .eq("status", status);
  if (error) {
    // Never silently report 0 published pages — that reads as "all your
    // capacity is free" and is the most dangerous possible wrong answer.
    console.error("[entitlements] count failed", workspaceId, status, error.message);
    throw new Error(`entitlement count failed: ${error.message}`);
  }
  return count ?? 0;
}

export async function readEntitlement(workspaceId: string): Promise<PageEntitlement> {
  const [wsRes, published, drafts, suspended, { data: bal }, granted, ending, internal] = await Promise.all([
    sb()
      .from("workspaces")
      .select(
        "plan, subscription_status, trial_ends_at, current_period_end, page_limit_base, page_limit_addon, page_limit_bonus, page_bonus_expires_at",
      )
      .eq("id", workspaceId)
      .maybeSingle(),
    countByStatus(workspaceId, "published"),
    countByStatus(workspaceId, "draft"),
    countByStatus(workspaceId, "billing_suspended"),
    sb().from("credit_balances").select("balance").eq("workspace_id", workspaceId).maybeSingle(),
    // Fails CLOSED here, unlike the public serving path: this read drives the
    // admin/app view and the pre-publish check, where under-reporting capacity
    // shows a confusing number, and over-reporting it hands out free pages.
    readGrantedPages(workspaceId),
    sb()
      .from("subscriptions")
      .select("id")
      .eq("workspace_id", workspaceId)
      .in("status", ["active", "trialing", "past_due"])
      .eq("cancel_at_period_end", true)
      .limit(1)
      .maybeSingle(),
    // The founder / internal unlimited entitlement, read fresh (throws on a
    // read failure, like the grants above).
    isInternalUnlimited(workspaceId),
  ]);
  // Wording only, so a failed read must not break the page or a publish.
  if (ending.error) {
    console.error("[entitlements] cancellation read failed", workspaceId, ending.error.message);
  }
  const ws = wsRes.data;
  if (!ws) {
    // Distinguish "no such workspace" from "entitlement schema missing"
    // (migration not applied) — both fail closed, but ops needs to tell them
    // apart from the logs.
    if (wsRes.error) {
      console.error("[entitlements] read failed", workspaceId, wsRes.error.message);
      throw new Error(`entitlement read failed: ${wsRes.error.message}`);
    }
    throw new Error("workspace not found");
  }

  const bonusActive =
    ws.page_bonus_expires_at && new Date(ws.page_bonus_expires_at).getTime() > Date.now();
  const base = ws.page_limit_base ?? TRIAL_PAGE_LIMIT;
  const addon = ws.page_limit_addon ?? 0;
  const bonus = bonusActive ? (ws.page_limit_bonus ?? 0) : 0;

  // The stored columns are what Stripe last told us. What they MEAN depends on
  // the subscription's current state, and that has to be recomputed rather
  // than trusted: a webhook that never arrived would otherwise read as a
  // permanent grant. An expired trial or a lapsed subscription has no
  // capacity, whatever page_limit_base still says.
  const decision = decideCapacity({
    subscriptionStatus: ws.subscription_status,
    trialEndsAt: ws.trial_ends_at,
    currentPeriodEnd: ws.current_period_end,
    grantedPages: granted,
    internalUnlimited: internal,
  });
  const limit = effectivePageLimit({ base, addon, bonus, granted }, decision);

  const status: string = ws.subscription_status ?? "trialing";
  const isTrial = status === "trialing";
  const plan = planByKey(ws.plan);

  return {
    planKey: ws.plan ?? null,
    planName: isTrial && !plan ? "Free trial" : (plan?.name ?? ws.plan ?? "Free trial"),
    subscriptionStatus: status,
    monthlyPrice: plan?.monthlyPrice ?? null,
    pageLimit: limit,
    pageLimitBase: base,
    pageLimitAddon: addon,
    pageLimitBonus: bonus,
    pageLimitGranted: granted,
    publishedPages: published,
    draftPages: drafts,
    suspendedPages: suspended,
    remaining: Math.max(limit - published, 0),
    currentPeriodEnd: ws.current_period_end ?? null,
    cancelAtPeriodEnd: Boolean(ending.data),
    trialEndsAt: ws.trial_ends_at ?? null,
    isTrial,
    aiBalance: bal?.balance ?? 0,
    billingState: decision.state,
    canPublish: decision.publish,
    pagesServe: decision.serve,
    billingReason: decision.reason,
    ...internalAccessFields(internal),
  };
}

export const getPageEntitlement = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ workspaceId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { data: isMember } = await sb().rpc("is_workspace_member", {
      _workspace_id: data.workspaceId,
      _user_id: context.userId,
    });
    if (!isMember) throw new Error("forbidden");
    return readEntitlement(data.workspaceId);
  });

export type BetaStatus = {
  /** True when at least one admin grant is contributing pages right now. */
  beta: boolean;
  /** Pages the active grants add up to (0 when not in beta). */
  pageLimit: number;
  /**
   * When the granted access ends, or null when no end date is set. With
   * several active grants this is the latest expiry, and null wins: an
   * open-ended grant means the workspace is not counting down to anything.
   */
  expiresAt: string | null;
} & InternalAccessFields;

/**
 * What the app shell and dashboard need to tell a beta tenant the truth:
 * whether an admin grant is active, how many pages it includes and when it
 * ends. Grant rows are service-role only, so this is the one place the client
 * can learn about them, and it exposes nothing that could be used to change
 * them — no ids, no grantor, no reason.
 *
 * Fails to "not in beta" on a read error: the consequence is a trial card
 * where a beta card belonged, which is a cosmetic mistake, whereas throwing
 * would blank the whole dashboard shell for a database blip.
 */
export async function readBetaStatus(workspaceId: string): Promise<BetaStatus> {
  // The founder / internal unlimited entitlement is not a free beta: it has
  // its own fields (a failed read reads "not internal", like everything here).
  const internal = await isInternalUnlimitedOrFalse(workspaceId);
  const none: BetaStatus = { beta: false, pageLimit: 0, expiresAt: null, ...internalAccessFields(internal) };
  if (internal) return none;
  const { data, error } = await sb()
    .from("workspace_entitlement_grants")
    .select("page_limit, starts_at, expires_at, revoked_at")
    .eq("workspace_id", workspaceId)
    .is("revoked_at", null);
  if (error) {
    console.error("[entitlements] beta status read failed", workspaceId, error.message);
    return none;
  }
  const active = (
    (data ?? []) as Pick<GrantRow, "page_limit" | "starts_at" | "expires_at" | "revoked_at">[]
  ).filter((g) => isGrantActive(g as GrantRow));
  if (active.length === 0) return none;
  const pageLimit = active.reduce((sum, g) => sum + Math.max(0, Math.trunc(g.page_limit)), 0);
  // "Beta" means the grant IS the entitlement. A paying (or trialing) workspace
  // that also holds a promotional grant is not on a free beta and must not be
  // told "no charge": the grant is additive there, the commercial state stands.
  const { data: ws, error: wsErr } = await sb()
    .from("workspaces")
    .select("subscription_status, trial_ends_at, current_period_end")
    .eq("id", workspaceId)
    .maybeSingle();
  if (wsErr || !ws) {
    if (wsErr) console.error("[entitlements] beta status workspace read failed", workspaceId, wsErr.message);
    return none;
  }
  const decision = decideCapacity({
    subscriptionStatus: ws.subscription_status,
    trialEndsAt: ws.trial_ends_at,
    currentPeriodEnd: ws.current_period_end,
    grantedPages: pageLimit,
  });
  if (decision.state !== "granted") return none;
  let expiresAt: string | null = null;
  for (const g of active) {
    if (g.expires_at === null) {
      expiresAt = null;
      break;
    }
    if (expiresAt === null || Date.parse(g.expires_at) > Date.parse(expiresAt)) {
      expiresAt = g.expires_at;
    }
  }
  return { beta: pageLimit > 0, pageLimit, expiresAt, ...internalAccessFields(false) };
}

export const getBetaStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ workspaceId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { data: isMember } = await sb().rpc("is_workspace_member", {
      _workspace_id: data.workspaceId,
      _user_id: context.userId,
    });
    if (!isMember) throw new Error("forbidden");
    return readBetaStatus(data.workspaceId);
  });

/**
 * Atomic publish through the DB gate (advisory lock + count-under-lock inside
 * publish_tenant_pages). Callers write content as drafts first, then flip
 * through here — the check and the flip are one transaction, so 1,000 parallel
 * publish requests cannot oversubscribe the limit.
 */
export async function publishPagesAtomically(
  workspaceId: string,
  pageIds: string[],
): Promise<{
  published: number;
  denied: number;
  limit: number;
  publishedTotal: number;
  remaining: number;
}> {
  const { data, error } = await sb().rpc("publish_tenant_pages", {
    _workspace_id: workspaceId,
    _page_ids: pageIds,
  });
  if (error) {
    // Fail closed AND loud: content stays a draft, the customer sees the
    // error, and ops can grep this line. A missing RPC (migration not applied)
    // lands here too.
    console.error("[entitlements] publish gate failed", workspaceId, error.message);
    throw new Error(`publish gate failed: ${error.message}`);
  }
  const r = data as {
    published: number;
    denied: number;
    limit: number;
    published_total: number;
    remaining: number;
  };
  return {
    published: r.published,
    denied: r.denied,
    limit: r.limit,
    publishedTotal: r.published_total,
    remaining: r.remaining,
  };
}

export function pageLimitMessage(limit: number): string {
  return `You've reached your ${limit.toLocaleString()}-page publishing limit. Upgrade your plan in Billing to publish more, or unpublish pages you no longer need.`;
}
