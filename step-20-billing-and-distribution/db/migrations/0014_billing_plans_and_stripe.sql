-- Step 20: Billing plans, company plan tracking, Checkout sessions, and Stripe webhook deduplication
-- Every business row carries org_id and is protected by forced Row-Level Security (app.tenant_id).

CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id text PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  name text NOT NULL,
  monthly_price_cents integer NOT NULL CHECK (monthly_price_cents >= 0),
  monthly_tool_limit integer NOT NULL CHECK (monthly_tool_limit > 0),
  allow_bulk_import boolean NOT NULL DEFAULT false,
  allow_annual_reports boolean NOT NULL DEFAULT false,
  stripe_price_env_key text
);

INSERT INTO public.billing_plans (
  plan_id,
  name,
  monthly_price_cents,
  monthly_tool_limit,
  allow_bulk_import,
  allow_annual_reports,
  stripe_price_env_key
)
VALUES
  ('free', 'Starter Free', 0, 25, false, false, NULL),
  ('pro', 'Growth Pro', 2900, 1000, true, true, 'STRIPE_PRICE_ID_PRO'),
  ('team', 'Scale Team', 9900, 10000, true, true, 'STRIPE_PRICE_ID_TEAM')
ON CONFLICT (plan_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.company_billing (
  org_id text PRIMARY KEY,
  plan_id text NOT NULL REFERENCES public.billing_plans(plan_id) DEFAULT 'free',
  billing_status text NOT NULL CHECK (billing_status IN ('active', 'past_due', 'canceled')) DEFAULT 'active',
  stripe_customer_id text,
  stripe_subscription_id text,
  last_event_created bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.stripe_checkout_sessions (
  session_id text PRIMARY KEY,
  org_id text NOT NULL,
  initiated_by_user_id text NOT NULL,
  target_plan_id text NOT NULL REFERENCES public.billing_plans(plan_id),
  checkout_url text NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'complete', 'expired')) DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  event_id text PRIMARY KEY,
  org_id text NOT NULL,
  event_type text NOT NULL,
  stripe_created bigint NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_billing ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_billing FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_billing_tenant_isolation ON public.company_billing;
CREATE POLICY company_billing_tenant_isolation ON public.company_billing
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.stripe_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_checkout_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stripe_checkout_sessions_tenant_isolation ON public.stripe_checkout_sessions;
CREATE POLICY stripe_checkout_sessions_tenant_isolation ON public.stripe_checkout_sessions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_webhook_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stripe_webhook_events_tenant_isolation ON public.stripe_webhook_events;
CREATE POLICY stripe_webhook_events_tenant_isolation ON public.stripe_webhook_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON public.billing_plans, public.company_billing, public.stripe_checkout_sessions, public.stripe_webhook_events FROM PUBLIC;

-- Security-definer lookup helpers so verified Stripe webhooks resolve org_id strictly
-- from stored server records (never from client-controlled Stripe metadata).
CREATE OR REPLACE FUNCTION public.resolve_org_for_stripe_webhook(
  p_session_id text,
  p_subscription_id text,
  p_customer_id text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org_id text;
BEGIN
  IF p_session_id IS NOT NULL AND length(trim(p_session_id)) > 0 THEN
    SELECT org_id INTO v_org_id
    FROM public.stripe_checkout_sessions
    WHERE session_id = p_session_id
    LIMIT 1;
    IF v_org_id IS NOT NULL THEN
      RETURN v_org_id;
    END IF;
  END IF;

  IF p_subscription_id IS NOT NULL AND length(trim(p_subscription_id)) > 0 THEN
    SELECT org_id INTO v_org_id
    FROM public.company_billing
    WHERE stripe_subscription_id = p_subscription_id
    LIMIT 1;
    IF v_org_id IS NOT NULL THEN
      RETURN v_org_id;
    END IF;
  END IF;

  IF p_customer_id IS NOT NULL AND length(trim(p_customer_id)) > 0 THEN
    SELECT org_id INTO v_org_id
    FROM public.company_billing
    WHERE stripe_customer_id = p_customer_id
    LIMIT 1;
    IF v_org_id IS NOT NULL THEN
      RETURN v_org_id;
    END IF;
  END IF;

  RETURN NULL;
END;
$$;
