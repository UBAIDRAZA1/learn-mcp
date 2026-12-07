-- Migration 0012: Tenant-isolated domain events & event subscriptions with forced RLS and dedup keys.

CREATE TABLE IF NOT EXISTS public.domain_events (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (
    event_type IN ('order.created', 'sales.threshold_reached')
  ),
  payload_json JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_domain_events_org_occurred
  ON public.domain_events (org_id, occurred_at DESC, event_id DESC);

ALTER TABLE public.domain_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.domain_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.domain_events;
CREATE POLICY tenant_isolation ON public.domain_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON public.domain_events FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.event_subscriptions (
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_types TEXT[] NOT NULL DEFAULT ARRAY['order.created', 'sales.threshold_reached']::TEXT[],
  delivery_mode TEXT NOT NULL DEFAULT 'poll' CHECK (
    delivery_mode IN ('poll', 'push', 'webhook')
  ),
  webhook_url TEXT,
  monthly_threshold DOUBLE PRECISION NOT NULL DEFAULT 1000 CHECK (monthly_threshold > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_event_subscriptions_org
  ON public.event_subscriptions (org_id, updated_at DESC);

ALTER TABLE public.event_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_subscriptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.event_subscriptions;
CREATE POLICY tenant_isolation ON public.event_subscriptions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON public.event_subscriptions FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.domain_events,
      public.event_subscriptions
    TO stockroom_app;
    REVOKE TRUNCATE ON
      public.domain_events,
      public.event_subscriptions
    FROM stockroom_app;
  END IF;
END $$;
