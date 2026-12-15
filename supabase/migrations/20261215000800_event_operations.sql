-- ============================================================================
-- Migration: 20261215000800_event_operations.sql
-- Objetivo: Operação em prova append-only (passage_records, passage_corrections,
--           incidents, abandonments) com chaves de idempotência e FKs compostas
--           que impedem registros cruzados entre eventos ou organizações.
-- ============================================================================

CREATE TABLE public.passage_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT NOT NULL UNIQUE,
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  control_id UUID NOT NULL,
  rider_id UUID NOT NULL,
  bib_number TEXT NOT NULL,
  device_timestamp_utc TIMESTAMPTZ NOT NULL,
  server_received_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  event_timezone TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('online_panel', 'mobile_offline_sync', 'qr_scan', 'manual_rectification')),
  recorded_by_user_id UUID REFERENCES auth.users(id),
  recorded_by_name TEXT NOT NULL,
  device_id_label TEXT NOT NULL,
  evidence_type TEXT NOT NULL CHECK (evidence_type IN (
    'cartao_passaporte', 'qr_digital', 'foto_recibo', 'assinatura_fiscal', 'gps_complementar'
  )),
  evidence_file_id UUID,
  evidence_note TEXT NOT NULL DEFAULT '',
  recorded_location extensions.geography(Point, 4326),
  anomaly_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  UNIQUE (organization_id, event_id, id),
  -- FK composta garante que o controle pertence exatamente ao mesmo evento e organização
  CONSTRAINT fk_passage_control_same_event
    FOREIGN KEY (organization_id, event_id, control_id)
    REFERENCES public.controls(organization_id, event_id, id)
    ON DELETE RESTRICT,
  -- FK composta garante que o ciclista possui inscrição no mesmo evento e organização
  CONSTRAINT fk_passage_registration_same_event
    FOREIGN KEY (organization_id, event_id, rider_id)
    REFERENCES public.registrations(organization_id, event_id, rider_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_passage_evidence_file
    FOREIGN KEY (organization_id, evidence_file_id)
    REFERENCES public.files(organization_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_passage_records_event_control ON public.passage_records (event_id, control_id, rider_id);
CREATE INDEX idx_passage_records_rider ON public.passage_records (rider_id, server_received_utc);
CREATE INDEX idx_passage_records_geog_gist ON public.passage_records USING GIST (recorded_location)
  WHERE recorded_location IS NOT NULL;

-- RN-015 / Seção 8.1: Passagens são estritamente append-only (UPDATE e DELETE bloqueados)
CREATE TRIGGER trg_passage_records_append_only
  BEFORE UPDATE OR DELETE ON public.passage_records
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

CREATE TRIGGER trg_passage_records_actor_uid
  BEFORE INSERT ON public.passage_records
  FOR EACH ROW EXECUTE FUNCTION private.enforce_recorded_by_uid();

-- RF-014: Impede registro em controle secreto por fiscal não atribuído ao controle
CREATE OR REPLACE FUNCTION private.guard_passage_secret_control()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_is_secret BOOLEAN;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT c.is_secret INTO v_is_secret
  FROM public.controls c
  WHERE c.id = NEW.control_id
    AND c.event_id = NEW.event_id
    AND c.organization_id = NEW.organization_id;

  IF COALESCE(v_is_secret, FALSE) AND NOT private.can_access_secret_control(NEW.organization_id, NEW.event_id, NEW.control_id) THEN
    RAISE EXCEPTION 'RF-014: Acesso restrito ao controle secreto; fiscal não atribuído a este ponto.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_passage_secret_control() FROM PUBLIC;

CREATE TRIGGER trg_guard_passage_secret_control
  BEFORE INSERT ON public.passage_records
  FOR EACH ROW EXECUTE FUNCTION private.guard_passage_secret_control();

-- Retificações auditadas de passagem sem apagar ou sobrescrever o registro original (RN-008 / RN-015)
CREATE TABLE public.passage_corrections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  original_passage_id UUID NOT NULL,
  corrected_passage_id UUID,
  correction_type TEXT NOT NULL CHECK (correction_type IN ('timestamp_rectification', 'control_reassignment', 'evidence_supplement', 'invalidated_duplicate')),
  corrected_timestamp_utc TIMESTAMPTZ,
  justification TEXT NOT NULL CHECK (char_length(trim(justification)) >= 5),
  corrected_by_user_id UUID REFERENCES auth.users(id),
  corrected_by_name TEXT NOT NULL,
  device_id_label TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT fk_correction_original_passage
    FOREIGN KEY (organization_id, event_id, original_passage_id)
    REFERENCES public.passage_records(organization_id, event_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_correction_replacement_passage
    FOREIGN KEY (organization_id, event_id, corrected_passage_id)
    REFERENCES public.passage_records(organization_id, event_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_passage_corrections_original ON public.passage_corrections (original_passage_id);

-- Retificações também são append-only
CREATE TRIGGER trg_passage_corrections_append_only
  BEFORE UPDATE OR DELETE ON public.passage_corrections
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

CREATE TRIGGER trg_passage_corrections_actor_uid
  BEFORE INSERT ON public.passage_corrections
  FOR EACH ROW EXECUTE FUNCTION private.enforce_corrected_by_uid();

-- Ocorrências e infrações em prova (RF-016)
CREATE TABLE public.incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  rider_id UUID NOT NULL,
  control_id UUID,
  severity TEXT NOT NULL CHECK (severity IN ('observacao', 'infracao', 'seguranca')),
  description TEXT NOT NULL CHECK (char_length(trim(description)) >= 3),
  evidence_note TEXT NOT NULL DEFAULT '',
  evidence_file_id UUID,
  recorded_by_user_id UUID REFERENCES auth.users(id),
  recorded_by_name TEXT NOT NULL,
  recorded_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT fk_incident_registration
    FOREIGN KEY (organization_id, event_id, rider_id)
    REFERENCES public.registrations(organization_id, event_id, rider_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_incident_control
    FOREIGN KEY (organization_id, event_id, control_id)
    REFERENCES public.controls(organization_id, event_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_incident_evidence_file
    FOREIGN KEY (organization_id, evidence_file_id)
    REFERENCES public.files(organization_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_incidents_event ON public.incidents (event_id, recorded_at_utc DESC);

CREATE TRIGGER trg_incidents_actor_uid
  BEFORE INSERT ON public.incidents
  FOR EACH ROW EXECUTE FUNCTION private.enforce_recorded_by_uid();

-- Registro de abandono / DNF (RF-015)
CREATE TABLE public.abandonments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  rider_id UUID NOT NULL,
  location_label TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (char_length(trim(reason)) >= 3),
  recorded_by_user_id UUID REFERENCES auth.users(id),
  recorded_by_name TEXT NOT NULL,
  recorded_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (event_id, rider_id),
  CONSTRAINT fk_abandonment_registration
    FOREIGN KEY (organization_id, event_id, rider_id)
    REFERENCES public.registrations(organization_id, event_id, rider_id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_abandonments_event ON public.abandonments (event_id);

CREATE TRIGGER trg_abandonments_actor_uid
  BEFORE INSERT ON public.abandonments
  FOR EACH ROW EXECUTE FUNCTION private.enforce_recorded_by_uid();
