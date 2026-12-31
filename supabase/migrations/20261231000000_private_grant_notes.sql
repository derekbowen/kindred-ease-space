-- ============================================================================
-- GRANT NOTES ARE PRIVATE.
--
-- 20260918000000_entitlement_grants.sql says members may see THAT their
-- workspace has a grant but not who granted it or why. It then granted SELECT
-- on the whole table, and row-level security filters rows, not columns — so any
-- member could read `reason`, `granted_by` and `metadata` straight from the API.
--
-- The same notes are copied into billing_events by the admin tools
-- (trial.granted / trial.updated / trial.revoked), which members can also read.
--
-- That migration is applied and must not be edited (see its .CORRECTION.md), so
-- this one narrows what it opened. Admin screens read with the service role and
-- are unaffected. Safe to run more than once.
-- ============================================================================

BEGIN;

-- 1. Grants: only the columns the UI needs to say "Beta access, 50 pages, until
--    17 Oct". A column added later stays private until someone lists it here.
REVOKE SELECT ON public.workspace_entitlement_grants FROM authenticated;
GRANT SELECT (id, workspace_id, grant_type, page_limit, starts_at, expires_at, revoked_at, created_at)
  ON public.workspace_entitlement_grants TO authenticated;

-- 2. Billing history: everything except the grant audit rows.
DROP POLICY IF EXISTS "members read billing events" ON public.billing_events;
CREATE POLICY "members read billing events" ON public.billing_events
  FOR SELECT TO authenticated
  USING (
    public.is_workspace_member(workspace_id, auth.uid())
    AND event_type NOT IN ('trial.granted', 'trial.updated', 'trial.revoked')
  );

COMMIT;

-- Verification. Every row must read true.
SELECT 'members cannot read ' || c AS check_name,
       NOT has_column_privilege('authenticated', 'public.workspace_entitlement_grants', c, 'SELECT') AS ok
  FROM unnest(ARRAY['reason', 'granted_by', 'metadata']) AS c
UNION ALL
SELECT 'members can still read ' || c,
       has_column_privilege('authenticated', 'public.workspace_entitlement_grants', c, 'SELECT')
  FROM unnest(ARRAY['grant_type', 'page_limit', 'expires_at']) AS c
UNION ALL
SELECT 'admin tools can still read ' || c,
       has_column_privilege('service_role', 'public.workspace_entitlement_grants', c, 'SELECT')
  FROM unnest(ARRAY['reason', 'granted_by', 'metadata']) AS c
UNION ALL
SELECT 'billing history hides grant notes',
       (SELECT qual LIKE '%trial.granted%' FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'billing_events'
           AND policyname = 'members read billing events');

-- Rollback (reopens the leak):
--   supabase/rollback/20261231000000_private_grant_notes_rollback.sql
