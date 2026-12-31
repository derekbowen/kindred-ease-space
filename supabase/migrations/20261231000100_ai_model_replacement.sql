-- OpenAI shut down gpt-5-nano and gpt-5-mini on 2026-12-11, and every AI call
-- fails. Allow their official replacements, gpt-6-luna and gpt-6.1-terra.
--
-- ai_reserve is 20260925000800's function with only the allowlist line changed.
-- The table's CHECK keeps the retired names: past spend rows carry them.
--
-- Apply BEFORE deploying the app build that sends the new names; that build is
-- refused by the old allowlist. Harmless to the build before it, whose calls
-- OpenAI already rejects. Safe to run twice.
BEGIN;

ALTER TABLE public.ai_spend_reservations DROP CONSTRAINT IF EXISTS ai_spend_model_check;
ALTER TABLE public.ai_spend_reservations ADD CONSTRAINT ai_spend_model_check
  CHECK (model IN ('gpt-6-luna','gpt-6.1-terra','gpt-5-nano','gpt-5-mini'));

CREATE OR REPLACE FUNCTION public.ai_reserve(
  _workspace_id uuid,
  _request_id uuid,
  _user_id uuid,
  _feature text,
  _source text,
  _model text,
  _max_input_tokens int,
  _max_output_tokens int,
  _max_cost_micros bigint,
  _max_credits int,
  _billing_class text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.ai_spend_reservations%ROWTYPE;
  v_found boolean;
  v_settings public.ai_platform_settings%ROWTYPE;
  v_have_settings boolean;
  v_recent int;
  v_internal boolean;
  v_ws_spent bigint;
  v_billing text;
  v_seq int := 1;
  v_quota int := 0;
  v_credits int := 0;
  v_budget bigint := 0;
  v_day date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_workspace_member(_workspace_id, auth.uid()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF _workspace_id IS NULL OR _request_id IS NULL OR _feature IS NULL OR _source IS NULL
     OR _model IS NULL OR _billing_class IS NULL THEN
    RAISE EXCEPTION 'ai_reserve: missing argument' USING ERRCODE = '22023';
  END IF;
  IF _feature NOT IN ('page_generation','add_meta','fix_thin_page','add_internal_links',
                      'seo_coach','page_audit','daily_briefing') THEN
    RAISE EXCEPTION 'ai_reserve: unknown feature %', _feature USING ERRCODE = '22023';
  END IF;
  IF _model NOT IN ('gpt-6-luna','gpt-6.1-terra') THEN
    RAISE EXCEPTION 'ai_reserve: model % is not allowed', _model USING ERRCODE = '22023';
  END IF;
  IF _billing_class NOT IN ('tenant','granted','byok','system') THEN
    RAISE EXCEPTION 'ai_reserve: unknown billing class %', _billing_class USING ERRCODE = '22023';
  END IF;
  IF (_billing_class = 'granted' AND _feature <> 'page_generation')
     OR ((_billing_class = 'system') <> (_feature = 'daily_briefing')) THEN
    RAISE EXCEPTION 'ai_reserve: % is not billable as %', _feature, _billing_class USING ERRCODE = '22023';
  END IF;
  IF _billing_class <> 'system' AND _user_id IS NULL THEN
    RAISE EXCEPTION 'ai_reserve: a customer call must name its user' USING ERRCODE = '22023';
  END IF;
  IF _user_id IS NOT NULL AND NOT public.is_workspace_member(_workspace_id, _user_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF _max_output_tokens IS NULL OR _max_output_tokens < 1 OR _max_output_tokens > 6000
     OR _max_input_tokens IS NULL OR _max_input_tokens < 1 OR _max_input_tokens > 272000 THEN
    RAISE EXCEPTION 'ai_reserve: token bounds out of range' USING ERRCODE = '22023';
  END IF;
  IF _max_cost_micros IS NULL OR _max_cost_micros < 1 OR _max_credits IS NULL OR _max_credits < 0
     OR (_billing_class = 'tenant' AND _max_credits < 1) THEN
    RAISE EXCEPTION 'ai_reserve: invalid hold amounts' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('ai_spend:' || _workspace_id::text));

  -- Abandoned holds of this workspace end before anything is counted.
  PERFORM public._ai_expire_workspace(_workspace_id);

  SELECT * INTO v_row FROM public.ai_spend_reservations
   WHERE workspace_id = _workspace_id AND request_id = _request_id
   FOR UPDATE;
  v_found := FOUND;
  IF v_found THEN
    IF v_row.feature <> _feature THEN
      RETURN jsonb_build_object('status', 'conflict');
    END IF;
    IF v_row.status IN ('held','called') THEN
      RETURN jsonb_build_object('status', 'in_progress', 'billing', v_row.billing);
    END IF;
    IF v_row.status = 'settled' THEN
      RETURN jsonb_build_object('status', 'done', 'billing', v_row.billing,
                                'credits_charged', v_row.credits_charged,
                                'close_reason', v_row.close_reason);
    END IF;
    -- released: never called; it may be reserved again under the next hold.
    v_seq := v_row.hold_seq + 1;
  END IF;

  SELECT * INTO v_settings FROM public.ai_platform_settings WHERE id;
  v_have_settings := FOUND;

  SELECT count(*) INTO v_recent FROM public.ai_spend_reservations
   WHERE workspace_id = _workspace_id AND reserved_at > now() - interval '1 minute';
  IF v_recent >= COALESCE(v_settings.workspace_reservations_per_minute, 30) THEN
    RETURN jsonb_build_object('status', 'rate_limited');
  END IF;

  -- The kill switch. A missing settings row fails closed.
  IF _billing_class <> 'byok' AND (NOT v_have_settings OR NOT v_settings.platform_ai_enabled) THEN
    RETURN jsonb_build_object('status', 'platform_paused');
  END IF;
  IF _feature = 'page_generation' AND public._ai_generation_paused() THEN
    RETURN jsonb_build_object('status', 'generation_paused');
  END IF;

  -- The founder / internal unlimited entitlement (20260924000700), read
  -- fresh under the lock. Only platform-key calls care: a workspace's own
  -- key never touches platform or tenant funds either way.
  v_internal := _billing_class <> 'byok' AND public.workspace_is_internal_unlimited(_workspace_id);

  -- The per-workspace daily platform-cost cap: what this workspace's
  -- platform-key calls hold or cost today — budget_micros keeps the cost of
  -- every failed or refunded call — plus this hold. Under the workspace lock,
  -- so concurrent calls of one workspace cannot overrun it together.
  IF _billing_class <> 'byok' AND NOT v_internal THEN
    v_ws_spent := public.ai_workspace_spent_micros(_workspace_id, v_day);
    IF v_ws_spent + _max_cost_micros > v_settings.workspace_daily_budget_micros THEN
      RETURN jsonb_build_object('status', 'workspace_budget_exhausted');
    END IF;
  END IF;

  -- The tenant charge: a conditional decrement, undone below if the ceiling
  -- refuses (same transaction, same lock). Internal: none, on every route.
  IF v_internal AND _billing_class IN ('tenant','granted') THEN
    v_billing := 'internal';
  ELSIF _billing_class = 'tenant' THEN
    INSERT INTO public.workspace_ai_quota (workspace_id) VALUES (_workspace_id)
    ON CONFLICT (workspace_id) DO NOTHING;
    UPDATE public.workspace_ai_quota
       SET platform_credits_remaining = platform_credits_remaining - 1,
           lifetime_platform_used = lifetime_platform_used + 1
     WHERE workspace_id = _workspace_id AND platform_credits_remaining > 0;
    IF FOUND THEN
      v_billing := 'free_quota';
      v_quota := 1;
    ELSE
      UPDATE public.credit_balances
         SET balance = balance - _max_credits,
             lifetime_spent = lifetime_spent + _max_credits
       WHERE workspace_id = _workspace_id AND balance >= _max_credits;
      IF FOUND THEN
        v_billing := 'credits';
        v_credits := _max_credits;
      ELSE
        RETURN jsonb_build_object('status', 'insufficient');
      END IF;
    END IF;
  ELSE
    v_billing := _billing_class;
  END IF;

  -- The ceiling: an atomic conditional increment of the shared day row, last
  -- (it is the one lock every workspace shares).
  IF v_billing <> 'byok' THEN
    INSERT INTO public.ai_budget_days (day) VALUES (v_day) ON CONFLICT (day) DO NOTHING;
    UPDATE public.ai_budget_days
       SET spent_micros = spent_micros + _max_cost_micros, updated_at = now()
     WHERE day = v_day
       AND spent_micros + _max_cost_micros <= v_settings.daily_budget_micros;
    IF NOT FOUND THEN
      IF v_quota > 0 THEN
        UPDATE public.workspace_ai_quota
           SET platform_credits_remaining = platform_credits_remaining + v_quota,
               lifetime_platform_used = GREATEST(lifetime_platform_used - v_quota, 0)
         WHERE workspace_id = _workspace_id;
      END IF;
      IF v_credits > 0 THEN
        UPDATE public.credit_balances
           SET balance = balance + v_credits,
               lifetime_spent = GREATEST(lifetime_spent - v_credits, 0)
         WHERE workspace_id = _workspace_id;
      END IF;
      RETURN jsonb_build_object('status', 'budget_exhausted');
    END IF;
    v_budget := _max_cost_micros;
  END IF;

  IF v_found THEN
    UPDATE public.ai_spend_reservations
       SET user_id = _user_id, source = _source, model = _model,
           max_input_tokens = _max_input_tokens, max_output_tokens = _max_output_tokens,
           max_cost_micros = _max_cost_micros,
           max_credits = CASE WHEN v_billing = 'credits' THEN _max_credits ELSE 0 END,
           billing = v_billing, status = 'held', hold_seq = v_seq,
           budget_day = CASE WHEN v_billing = 'byok' THEN NULL ELSE v_day END,
           budget_micros = v_budget, quota_units = v_quota, credits_charged = 0,
           reserved_at = now(), provider_called_at = NULL, settled_at = NULL, released_at = NULL,
           input_tokens = NULL, cached_input_tokens = NULL, output_tokens = NULL,
           reasoning_tokens = NULL, actual_cost_micros = NULL, close_reason = NULL,
           updated_at = now()
     WHERE workspace_id = _workspace_id AND request_id = _request_id;
  ELSE
    INSERT INTO public.ai_spend_reservations (
      workspace_id, request_id, user_id, feature, source, model,
      max_input_tokens, max_output_tokens, max_cost_micros, max_credits,
      billing, status, hold_seq, budget_day, budget_micros, quota_units)
    VALUES (
      _workspace_id, _request_id, _user_id, _feature, _source, _model,
      _max_input_tokens, _max_output_tokens, _max_cost_micros,
      CASE WHEN v_billing = 'credits' THEN _max_credits ELSE 0 END,
      v_billing, 'held', v_seq, CASE WHEN v_billing = 'byok' THEN NULL ELSE v_day END,
      v_budget, v_quota);
  END IF;

  IF v_credits > 0 THEN
    INSERT INTO public.credit_ledger (workspace_id, delta, reason, ai_model, ref_type, ref_id, metadata)
    VALUES (_workspace_id, -v_credits, 'ai_hold', _model, 'ai_spend',
            public._ai_ledger_ref(_workspace_id, _request_id, v_seq),
            jsonb_build_object('feature', _feature, 'source', _source, 'max_cost_micros', _max_cost_micros));
  END IF;

  RETURN jsonb_build_object('status', 'reserved', 'billing', v_billing, 'hold_seq', v_seq);
END;
$$;

COMMIT;

-- Verification: every row must read true.
SELECT 'ai_reserve allows ' || m AS check_name,
       position(quote_literal(m) IN (SELECT prosrc FROM pg_proc WHERE oid = 'public.ai_reserve'::regproc)) > 0 AS ok
  FROM unnest(ARRAY['gpt-6-luna','gpt-6.1-terra']) m
UNION ALL
SELECT 'ai_reserve refuses ' || m,
       position(quote_literal(m) IN (SELECT prosrc FROM pg_proc WHERE oid = 'public.ai_reserve'::regproc)) = 0
  FROM unnest(ARRAY['gpt-5-nano','gpt-5-mini']) m
UNION ALL
SELECT 'only the server can call ai_reserve',
       has_function_privilege('service_role', 'public.ai_reserve'::regproc, 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.ai_reserve'::regproc, 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.ai_reserve'::regproc, 'EXECUTE');

-- Rollback: supabase/rollback/20261231000100_ai_model_replacement_rollback.sql
