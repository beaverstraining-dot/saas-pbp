-- ============================================================================
-- Migration: 20261215000900_results_homologations.sql
-- Objetivo: Separação explícita entre resultado operacional preliminar,
--           resultado validado/retificado pelo organizador e homologação oficial
--           confirmada externamente (RF-018 a RF-020, RN-002, RN-006 a RN-009).
-- ============================================================================

-- Versões de cálculo de resultado (preliminar e validado)
CREATE TABLE public.result_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  rider_id UUID NOT NULL,
  registration_id UUID NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  rule_version_id UUID NOT NULL REFERENCES public.rule_versions(id) ON DELETE RESTRICT,
  result_stage TEXT NOT NULL DEFAULT 'preliminary_operational'
    CHECK (result_stage IN ('preliminary_operational', 'validated_by_organizer', 'rectified_by_organizer')),
  operational_outcome TEXT NOT NULL DEFAULT 'pending'
    CHECK (operational_outcome IN ('pending', 'finished', 'dnf', 'dsq', 'otb')),
  start_time_utc TIMESTAMPTZ,
  finish_time_utc TIMESTAMPTZ,
  elapsed_minutes INTEGER CHECK (elapsed_minutes IS NULL OR elapsed_minutes >= 0),
  max_allowed_minutes INTEGER NOT NULL CHECK (max_allowed_minutes > 0),
  controls_passed_count INTEGER NOT NULL DEFAULT 0 CHECK (controls_passed_count >= 0),
  total_required_controls INTEGER NOT NULL DEFAULT 0 CHECK (total_required_controls >= 0),
  missing_control_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  anomalies JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  calculated_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (event_id, rider_id, version_number),
  UNIQUE (event_id, rider_id, id),
  UNIQUE (organization_id, event_id, id),
  CONSTRAINT fk_result_registration
    FOREIGN KEY (organization_id, event_id, registration_id)
    REFERENCES public.registrations(organization_id, event_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_result_rider_same_event
    FOREIGN KEY (organization_id, event_id, rider_id)
    REFERENCES public.registrations(organization_id, event_id, rider_id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_result_versions_current ON public.result_versions (event_id, is_current) WHERE is_current = TRUE;
CREATE INDEX idx_result_versions_rider ON public.result_versions (rider_id, event_id);

-- Revisões e decisões auditadas do responsável por resultados (append-only, RN-008)
CREATE TABLE public.result_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  rider_id UUID NOT NULL,
  result_version_id UUID NOT NULL,
  previous_stage TEXT NOT NULL,
  new_stage TEXT NOT NULL CHECK (new_stage IN ('validated_by_organizer', 'rectified_by_organizer')),
  previous_outcome TEXT NOT NULL,
  new_outcome TEXT NOT NULL CHECK (new_outcome IN ('finished', 'dnf', 'dsq', 'otb')),
  justification TEXT NOT NULL CHECK (char_length(trim(justification)) >= 5),
  reviewed_by_user_id UUID REFERENCES auth.users(id),
  reviewed_by_name TEXT NOT NULL,
  reviewed_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT fk_review_result_version
    FOREIGN KEY (organization_id, event_id, result_version_id)
    REFERENCES public.result_versions(organization_id, event_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_result_reviews_event ON public.result_reviews (event_id, reviewed_at_utc DESC);

CREATE TRIGGER trg_result_reviews_append_only
  BEFORE UPDATE OR DELETE ON public.result_reviews
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

-- Lotes exportados para submissão à entidade competente (somente BRM, RN-009)
CREATE TABLE public.homologation_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  rule_version_id UUID NOT NULL REFERENCES public.rule_versions(id) ON DELETE RESTRICT,
  layout_version TEXT NOT NULL,
  export_file_id UUID,
  rider_count INTEGER NOT NULL CHECK (rider_count > 0),
  submission_status TEXT NOT NULL DEFAULT 'exported'
    CHECK (submission_status IN ('exported', 'sent', 'returned_with_pendency', 'confirmed', 'rejected')),
  external_reference_code TEXT,
  notes TEXT NOT NULL DEFAULT '',
  exported_by_user_id UUID REFERENCES auth.users(id),
  exported_by_name TEXT NOT NULL,
  exported_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, event_id, id),
  CONSTRAINT fk_homologation_sub_event
    FOREIGN KEY (organization_id, event_id)
    REFERENCES public.events(organization_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_homologation_export_file
    FOREIGN KEY (organization_id, export_file_id)
    REFERENCES public.files(organization_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_homologation_submissions_event ON public.homologation_submissions (event_id, exported_at_utc DESC);

CREATE TRIGGER trg_homologation_submissions_updated_at
  BEFORE UPDATE ON public.homologation_submissions
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- RN-009: Provas amadoras nunca geram submissão de homologação BRM
CREATE OR REPLACE FUNCTION private.guard_brm_only_homologation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_context TEXT;
BEGIN
  SELECT e.context INTO v_context
  FROM public.events e
  WHERE e.id = NEW.event_id;

  IF v_context <> 'brm' THEN
    RAISE EXCEPTION 'RN-009: Eventos amadores não podem gerar submissão ou homologação BRM.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_brm_only_homologation() FROM PUBLIC;

CREATE TRIGGER trg_guard_brm_only_submission
  BEFORE INSERT ON public.homologation_submissions
  FOR EACH ROW EXECUTE FUNCTION private.guard_brm_only_homologation();

-- Confirmação oficial externa de homologação (RN-002 / RN-007: nunca gerada automaticamente)
CREATE TABLE public.homologation_confirmations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  submission_id UUID NOT NULL,
  rider_id UUID NOT NULL,
  result_version_id UUID NOT NULL,
  confirmation_status TEXT NOT NULL CHECK (confirmation_status IN ('homologated', 'questioned', 'rejected')),
  official_homologation_number TEXT NOT NULL CHECK (char_length(trim(official_homologation_number)) >= 3),
  issuing_entity TEXT NOT NULL,
  external_protocol_ref TEXT NOT NULL,
  confirmed_at_utc TIMESTAMPTZ NOT NULL,
  recorded_by_user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (event_id, rider_id),
  UNIQUE (event_id, rider_id, id),
  CONSTRAINT fk_homologation_conf_sub
    FOREIGN KEY (organization_id, event_id, submission_id)
    REFERENCES public.homologation_submissions(organization_id, event_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_homologation_conf_result
    FOREIGN KEY (organization_id, event_id, result_version_id)
    REFERENCES public.result_versions(organization_id, event_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_homologation_conf_rider
    FOREIGN KEY (organization_id, event_id, rider_id)
    REFERENCES public.registrations(organization_id, event_id, rider_id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_homologation_conf_rider ON public.homologation_confirmations (rider_id, confirmation_status);

CREATE TRIGGER trg_guard_brm_only_confirmation
  BEFORE INSERT ON public.homologation_confirmations
  FOR EACH ROW EXECUTE FUNCTION private.guard_brm_only_homologation();

-- Impede homologação se o resultado não tiver sido validado pelo organizador
CREATE OR REPLACE FUNCTION private.guard_homologation_requires_validated_result()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_stage TEXT;
  v_outcome TEXT;
BEGIN
  SELECT rv.result_stage, rv.operational_outcome
    INTO v_stage, v_outcome
  FROM public.result_versions rv
  WHERE rv.id = NEW.result_version_id;

  IF v_stage NOT IN ('validated_by_organizer', 'rectified_by_organizer') OR v_outcome <> 'finished' THEN
    RAISE EXCEPTION 'RN-006/RN-007: Homologação externa exige resultado validado e concluído pelo organizador.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_homologation_requires_validated_result() FROM PUBLIC;

CREATE TRIGGER trg_guard_homologation_validated_result
  BEFORE INSERT ON public.homologation_confirmations
  FOR EACH ROW EXECUTE FUNCTION private.guard_homologation_requires_validated_result();

CREATE TRIGGER trg_homologation_confirmations_append_only
  BEFORE UPDATE OR DELETE ON public.homologation_confirmations
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();
