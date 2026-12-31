-- Rollback of 20261231000000_private_grant_notes.sql.
-- SECURITY-REGRESSIVE: workspace members can again read who granted them free
-- capacity and the operator's private reason. Use only to unblock something else.
BEGIN;

GRANT SELECT ON public.workspace_entitlement_grants TO authenticated;

DROP POLICY IF EXISTS "members read billing events" ON public.billing_events;
CREATE POLICY "members read billing events" ON public.billing_events
  FOR SELECT TO authenticated
  USING (public.is_workspace_member(workspace_id, auth.uid()));

COMMIT;

SELECT 'members can read every grant column again' AS check_name,
       has_column_privilege('authenticated', 'public.workspace_entitlement_grants', 'reason', 'SELECT') AS ok;
