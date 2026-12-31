/**
 * ADMIN ENTITLEMENT GRANTS — free beta and test accounts, without Stripe.
 *
 * This is a billing override, so it is written to the same standard as billing:
 *
 *   - Platform admin only, via has_role(uid,'admin'). A workspace OWNER has no
 *     path here. Owning the workspace you are granting to is irrelevant — the
 *     check never looks at membership, only at the platform role.
 *   - Every mutation goes through the service-role client. `authenticated` and
 *     `anon` hold no INSERT/UPDATE/DELETE privilege on the grants table at all
 *     (see 20260918000000_entitlement_grants.sql), so there is no second path.
 *   - Append-only. Editing a grant is revoke + replace, never an in-place
 *     rewrite, so what was granted and by whom cannot be altered afterwards.
 *   - Every action writes billing_events with actor, before, after and reason.
 *
 * No Stripe object is created. A granted workspace has no subscription, no
 * customer record and no $0 price — it is entitled because an admin said so,
 * and the entitlement resolver treats that as a first-class reason to serve.
 *
 * The 'internal' type is the founder / internal unlimited entitlement: no
 * page, publishing, generation or AI usage limits for that ONE workspace
 * (workspace_is_internal_unlimited, 20260924000700), always recorded with
 * page_limit 1000000 (the schema requires it). It is the most powerful grant
 * there is, so it is written ONLY by a reviewed, guarded migration (e.g.
 * 20260925000930) or SQL — never from this screen, where one stale click on
 * the wrong "My Marketplace" would make a customer unlimited for good
 * (round-5 security review M2). grantEntitlement and replaceGrant refuse it;
 * revokeGrant still revokes it like any grant.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { publishPagesAtomically, readEntitlement } from "@/lib/entitlements.functions";
import {
  GRANT_TYPES,
  isGrantActive,
  type GrantRow,
  type GrantType,
} from "@/lib/entitlement-grants.server";
import { INTERNAL_UNLIMITED_PLAN_LABEL } from "@/lib/billing-capacity";

const sb = () => supabaseAdmin as any;

/** The product default offered in the admin UI. Admin may override all three. */
export const DEFAULT_BETA_GRANT = {
  grantType: "beta" as const,
  pageLimit: 50,
  durationDays: 30,
};

/**
 * The admin picker's grant types, in display order. 'internal' is not one:
 * it is migration-only (see above).
 */
export const GRANT_TYPE_OPTIONS: ReadonlyArray<{ type: GrantType; label: string }> = [
  { type: "beta", label: "Beta" },
  { type: "trial", label: "Trial" },
  { type: "promotional", label: "Promotional" },
  { type: "manual", label: "Manual" },
];

/** What the grant screen says if an internal grant is ever attempted through it. */
export const INTERNAL_GRANT_MIGRATION_ONLY = `${INTERNAL_UNLIMITED_PLAN_LABEL} is granted by a reviewed database migration only, never from this screen.`;

/** Refuses the migration-only grant type on every write path of this module. */
export function assertGrantTypeWritableHere(grantType: GrantType): void {
  if (grantType === "internal") throw new Error(INTERNAL_GRANT_MIGRATION_ONLY);
}

/** Every internal grant is recorded as the maximum page grant (the schema's CHECK). */
export const INTERNAL_GRANT_PAGE_LIMIT = 1_000_000;

/** The page_limit a grant is written with: an internal grant is always the maximum. */
export function grantPageLimit(grantType: GrantType, requested: number): number {
  return grantType === "internal" ? INTERNAL_GRANT_PAGE_LIMIT : requested;
}

/**
 * Platform-admin assertion.
 *
 * Deliberately identical in shape to help-admin.functions.ts and
 * admin-canonical-audit.functions.ts: one pattern for "is this a platform
 * operator", so there is one thing to audit rather than three. Note it runs
 * through the service-role client — `has_role` is granted to authenticated too,
 * but reading it with the caller's own JWT would make the answer depend on RLS
 * on user_roles, and a role check that can be starved by a policy is not a
 * check.
 */
async function assertAdmin(userId: string): Promise<void> {
  const { data, error } = await sb().rpc("has_role", { _user_id: userId, _role: "admin" });
  if (error) {
    // Fail CLOSED and loudly. An unreachable role check is not permission.
    console.error("[entitlement-grants] admin check failed", userId, error.message);
    throw new Error("forbidden");
  }
  if (!data) throw new Error("forbidden");
}

async function audit(
  workspaceId: string,
  eventType: "trial.granted" | "trial.updated" | "trial.revoked",
  actorId: string,
  before: any,
  after: any,
  reason: string,
): Promise<void> {
  const { error } = await sb()
    .from("billing_events")
    .insert({
      workspace_id: workspaceId,
      event_type: eventType,
      data: {
        actor_user_id: actorId,
        before: before ?? null,
        after: after ?? null,
        reason,
        recorded_at: new Date().toISOString(),
      },
    });
  if (error) {
    // The grant already happened. Losing its audit row is serious enough to
    // shout about, but throwing here would report failure for work that
    // succeeded and invite a retry that double-grants.
    console.error("[entitlement-grants] AUDIT WRITE FAILED", workspaceId, eventType, error.message);
  }
}

/** A new grant, plus how many suspended pages it brought back (null: that step failed). */
export type GrantResult = GrantRow & { restoredPages: number | null };

/**
 * Bring back pages that a lapsed subscription took down, up to the capacity the
 * workspace now has.
 *
 * Cancelling flips pages to `billing_suspended`, and only a payment used to flip
 * them back — so a grant showed capacity while every page stayed offline. The
 * database gate decides how many fit; a grant that starts later restores nothing
 * yet.
 *
 * Never throws. The grant already exists, and reporting it as failed would
 * invite a second one.
 */
async function restoreSuspendedPages(workspaceId: string): Promise<number | null> {
  const BATCH = 1000; // PostgREST returns at most 1,000 rows per read
  let total = 0;
  try {
    while (true) {
      const { data, error } = await sb()
        .from("tenant_pages")
        .select("id")
        .eq("workspace_id", workspaceId)
        .eq("status", "billing_suspended")
        .order("created_at", { ascending: true })
        .limit(BATCH);
      if (error) throw new Error(error.message);
      const ids = ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
      if (ids.length === 0) return total;
      const { published } = await publishPagesAtomically(workspaceId, ids);
      total += published;
      if (published < ids.length || ids.length < BATCH) return total;
    }
  } catch (e) {
    console.error(
      "[entitlement-grants] page restore failed",
      workspaceId,
      e instanceof Error ? e.message : String(e),
    );
    return null;
  }
}

export type GrantSummary = {
  grants: GrantRow[];
  activeGrantIds: string[];
  /** Effective entitlement as the resolver computes it — not a second opinion. */
  entitlement: Awaited<ReturnType<typeof readEntitlement>>;
};

/**
 * Everything the admin screen shows for one workspace: the commercial plan, the
 * effective limit, pages used, and the full grant history.
 *
 * The entitlement figures come from readEntitlement(), the same function the
 * customer's own dashboard uses, so the admin view cannot disagree with what
 * the customer is actually allowed.
 */
export const listWorkspaceGrants = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ workspaceId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<GrantSummary> => {
    await assertAdmin(context.userId);
    const [{ data: rows, error }, entitlement] = await Promise.all([
      sb()
        .from("workspace_entitlement_grants")
        .select("*")
        .eq("workspace_id", data.workspaceId)
        .order("created_at", { ascending: false }),
      readEntitlement(data.workspaceId),
    ]);
    if (error) throw new Error(`grant list failed: ${error.message}`);
    const grants = (rows ?? []) as GrantRow[];
    const now = Date.now();
    return {
      grants,
      activeGrantIds: grants.filter((g) => isGrantActive(g, now)).map((g) => g.id),
      entitlement,
    };
  });

/**
 * Every workspace, for the admin picker. Admin-only: this is a platform-wide
 * list, and a workspace member has no business enumerating other tenants.
 *
 * Returns the commercial facts only — the effective limit is deliberately NOT
 * computed here. Doing so would mean one readEntitlement() per workspace on a
 * list view, and the number that matters is shown once a workspace is selected.
 */
export const listGrantableWorkspaces = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertAdmin(context.userId);
    const { data, error } = await sb()
      .from("workspaces")
      .select("id, name, slug, plan, subscription_status, trial_ends_at, is_internal")
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) throw new Error(`workspace list failed: ${error.message}`);
    return (data ?? []) as Array<{
      id: string;
      name: string;
      slug: string | null;
      plan: string | null;
      subscription_status: string | null;
      trial_ends_at: string | null;
      is_internal: boolean;
    }>;
  });

/** What an admin sends to create (or replace) a grant; exported for tests. */
export const GrantInputSchema = z.object({
  workspaceId: z.string().uuid(),
  grantType: z.enum(GRANT_TYPES),
  pageLimit: z.number().int().min(0).max(1_000_000),
  /** Omitted means "starts now". A future date schedules the grant. */
  startsAt: z.string().datetime().optional(),
  /** Omitted or null with noExpiry means permanent. */
  expiresAt: z.string().datetime().nullable().optional(),
  noExpiry: z.boolean().default(false),
  reason: z.string().trim().min(3).max(1000),
  metadata: z.record(z.string(), z.any()).optional(),
});

/**
 * Create a grant, and bring back any pages a lapsed subscription suspended.
 * Does not touch Stripe or the workspace row.
 *
 * Multiple concurrent grants are allowed and additive by design — a 50-page
 * beta plus a 20-page apology promo is 70 pages, and both stay separately
 * revocable and separately explicable.
 */
export const grantEntitlement = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => GrantInputSchema.parse(d))
  .handler(async ({ data, context }): Promise<GrantResult> => {
    await assertAdmin(context.userId);
    assertGrantTypeWritableHere(data.grantType);

    const expiresAt = data.noExpiry ? null : (data.expiresAt ?? null);
    if (!data.noExpiry && expiresAt === null) {
      // Silence here would create a permanent grant from a UI where the
      // operator simply forgot the date. Permanence must be chosen, not
      // defaulted into.
      throw new Error("expires_at_required_unless_no_expiry");
    }

    const { data: row, error } = await sb()
      .from("workspace_entitlement_grants")
      .insert({
        workspace_id: data.workspaceId,
        grant_type: data.grantType,
        page_limit: grantPageLimit(data.grantType, data.pageLimit),
        starts_at: data.startsAt ?? new Date().toISOString(),
        expires_at: expiresAt,
        granted_by: context.userId,
        reason: data.reason,
        metadata: data.metadata ?? {},
      })
      .select("*")
      .single();
    if (error) throw new Error(`grant failed: ${error.message}`);

    await audit(data.workspaceId, "trial.granted", context.userId, null, row, data.reason);
    return { ...(row as GrantRow), restoredPages: await restoreSuspendedPages(data.workspaceId) };
  });

/**
 * Revoke a grant. Sets revoked_at — the only column any statement after INSERT
 * may write — so the record of what was granted survives the revocation.
 *
 * Capacity disappears on the next entitlement evaluation, which is the next
 * read. Nothing is swept, no page is deleted, no URL is destroyed.
 */
export const revokeGrant = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) =>
    z.object({ grantId: z.string().uuid(), reason: z.string().trim().min(3).max(1000) }).parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context.userId);

    const { data: before, error: readErr } = await sb()
      .from("workspace_entitlement_grants")
      .select("*")
      .eq("id", data.grantId)
      .maybeSingle();
    if (readErr) throw new Error(`grant read failed: ${readErr.message}`);
    if (!before) throw new Error("grant_not_found");
    if (before.revoked_at) return before as GrantRow; // already revoked; idempotent

    const { data: after, error } = await sb()
      .from("workspace_entitlement_grants")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", data.grantId)
      .is("revoked_at", null)
      .select("*")
      .single();
    if (error) throw new Error(`revoke failed: ${error.message}`);

    await audit(before.workspace_id, "trial.revoked", context.userId, before, after, data.reason);
    return after as GrantRow;
  });

/**
 * Extend or change a grant: create the replacement, then revoke the old one,
 * recorded as `trial.updated`. In that order, so a failure part-way can never
 * leave the customer with neither.
 *
 * Modelled as two rows rather than an UPDATE because the question worth
 * answering later is "what did we promise this customer, and when did it
 * change" — which an in-place edit destroys.
 */
export const replaceGrant = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => GrantInputSchema.extend({ replacesGrantId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<GrantResult> => {
    await assertAdmin(context.userId);
    assertGrantTypeWritableHere(data.grantType);

    const { data: before, error: readErr } = await sb()
      .from("workspace_entitlement_grants")
      .select("*")
      .eq("id", data.replacesGrantId)
      .maybeSingle();
    if (readErr) throw new Error(`grant read failed: ${readErr.message}`);
    if (!before) throw new Error("grant_not_found");
    if (before.workspace_id !== data.workspaceId) throw new Error("workspace_mismatch");

    const expiresAt = data.noExpiry ? null : (data.expiresAt ?? null);
    if (!data.noExpiry && expiresAt === null) {
      throw new Error("expires_at_required_unless_no_expiry");
    }

    const { data: after, error } = await sb()
      .from("workspace_entitlement_grants")
      .insert({
        workspace_id: data.workspaceId,
        grant_type: data.grantType,
        page_limit: grantPageLimit(data.grantType, data.pageLimit),
        starts_at: data.startsAt ?? new Date().toISOString(),
        expires_at: expiresAt,
        granted_by: context.userId,
        reason: data.reason,
        metadata: { ...(data.metadata ?? {}), replaces_grant_id: data.replacesGrantId },
      })
      .select("*")
      .single();
    if (error) throw new Error(`replace failed at insert: ${error.message}`);

    if (!before.revoked_at) {
      const revoke = (id: string) =>
        sb()
          .from("workspace_entitlement_grants")
          .update({ revoked_at: new Date().toISOString() })
          .eq("id", id)
          .is("revoked_at", null);
      const { error: revErr } = await revoke(data.replacesGrantId);
      if (revErr) {
        // Both are active now. Undo the new one so a retry starts clean.
        const { error: undoErr } = await revoke(after.id);
        throw new Error(
          `replace failed at revoke: ${revErr.message}` +
            (undoErr ? ` — both grants are still active; revoke ${after.id} by hand` : ""),
        );
      }
    }

    await audit(data.workspaceId, "trial.updated", context.userId, before, after, data.reason);
    return { ...(after as GrantRow), restoredPages: await restoreSuspendedPages(data.workspaceId) };
  });
