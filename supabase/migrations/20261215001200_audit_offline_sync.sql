-- ============================================================================
-- Migration: 20261215001200_audit_offline_sync.sql
-- Objetivo: Trilha de auditoria append-only (audit_logs), gestão de dispositivos
--           de campo revogáveis (devices) e sincronização offline idempotente
--           (sync_batches, sync_items).
-- ============================================================================

-- Trilha de auditoria imutável (RF-025 / RNF-007)
CREATE TABLE public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES public.organizations(id) ON DELETE RESTRICT,
  actor_user_id UUID REFERENCES auth.users(id),
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  device_id_label TEXT NOT NULL DEFAULT 'WEB',
  reason TEXT NOT NULL,
  before_summary JSONB,
  after_summary JSONB,
  timestamp_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX idx_audit_logs_org_ts ON public.audit_logs (organization_id, timestamp_utc DESC);
CREATE INDEX idx_audit_logs_entity ON public.audit_logs (entity_type, entity_id);

CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

CREATE TRIGGER trg_audit_logs_actor_uid
  BEFORE INSERT ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION private.enforce_actor_log_uid();

-- Dispositivos autorizados para operação offline em campo (Seção 7.2: permite revogação)
CREATE TABLE public.devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_uuid TEXT NOT NULL,
  device_label TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios', 'web_pwa')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'lost')),
  last_sync_utc TIMESTAMPTZ,
  revoked_at_utc TIMESTAMPTZ,
  revoked_by_user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, device_uuid),
  UNIQUE (organization_id, id)
);

CREATE INDEX idx_devices_org_user ON public.devices (organization_id, user_id, status);

-- Lotes de sincronização enviados pelo app de campo (RF-023)
CREATE TABLE public.sync_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  device_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  submitted_by_user_id UUID NOT NULL REFERENCES auth.users(id),
  item_count INTEGER NOT NULL CHECK (item_count >= 0),
  batch_status TEXT NOT NULL DEFAULT 'processed'
    CHECK (batch_status IN ('received', 'processed', 'processed_with_conflicts', 'rejected_revoked_device')),
  received_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, event_id, id),
  UNIQUE (organization_id, idempotency_key),
  CONSTRAINT fk_sync_batch_event
    FOREIGN KEY (organization_id, event_id)
    REFERENCES public.events(organization_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_sync_batch_device
    FOREIGN KEY (organization_id, device_id)
    REFERENCES public.devices(organization_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_sync_batches_event ON public.sync_batches (event_id, received_at_utc DESC);

CREATE TRIGGER trg_sync_batches_actor_uid
  BEFORE INSERT ON public.sync_batches
  FOR EACH ROW EXECUTE FUNCTION private.enforce_submitted_by_uid();

-- Itens individuais de sincronização com rastreabilidade de conflito e idempotência
CREATE TABLE public.sync_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  batch_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('passage', 'checkin', 'start', 'incident', 'abandonment')),
  device_timestamp_utc TIMESTAMPTZ NOT NULL,
  server_received_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  resolution_status TEXT NOT NULL
    CHECK (resolution_status IN ('applied', 'duplicate_idempotent', 'conflict_needs_review', 'rejected')),
  conflict_reason TEXT,
  resulting_passage_id UUID,
  payload_snapshot JSONB NOT NULL,
  -- Garante idempotência no nível de banco por organização para reenvios seguros
  UNIQUE (organization_id, idempotency_key),
  CONSTRAINT fk_sync_item_batch
    FOREIGN KEY (organization_id, event_id, batch_id)
    REFERENCES public.sync_batches(organization_id, event_id, id)
    ON DELETE CASCADE,
  CONSTRAINT fk_sync_item_passage
    FOREIGN KEY (organization_id, event_id, resulting_passage_id)
    REFERENCES public.passage_records(organization_id, event_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_sync_items_batch ON public.sync_items (batch_id);
CREATE INDEX idx_sync_items_resolution ON public.sync_items (event_id, resolution_status);
