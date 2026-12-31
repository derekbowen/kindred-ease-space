/**
 * May this workspace's published pages be shown to the public right now?
 *
 * One answer for every public path. It fails OPEN: if billing or grants cannot
 * be read we serve and log, because a database blip must never take down a
 * paying customer's live site, and carrying a lapsed one for a few minutes
 * costs far less.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { decideCapacity } from "@/lib/billing-capacity";
import { readGrantedPagesOrNull } from "@/lib/entitlement-grants.server";

const sb = () => supabaseAdmin as any;

export async function mayServePublicly(workspaceId: string, context: string): Promise<boolean> {
  const { data: billing, error } = await sb()
    .from("workspaces")
    .select("subscription_status, trial_ends_at, current_period_end")
    .eq("id", workspaceId)
    .maybeSingle();
  if (error) {
    console.error(`[${context}] billing read failed, serving anyway:`, error.message);
    return true;
  }
  if (!billing) return true;

  // A free beta account has no Stripe object, so on billing facts alone it reads
  // as "no subscription". Its grant is what entitles it. `null` means the grant
  // read itself failed, which is not evidence of no grant.
  const granted = await readGrantedPagesOrNull(workspaceId);
  if (granted === null) return true;

  const decision = decideCapacity({
    subscriptionStatus: billing.subscription_status,
    trialEndsAt: billing.trial_ends_at,
    currentPeriodEnd: billing.current_period_end,
    grantedPages: granted,
  });
  if (!decision.serve) {
    console.warn(`[${context}] withholding: ${decision.state} — ${decision.reason}`);
  }
  return decision.serve;
}
