-- ============================================================================
-- Migration: 20261215001000_qualification.sql
-- Objetivo: Qualificação configurável por edição (PBP, Super Randonneur e outras)
--           sem codificação rígida de edições futuras, vinculada à versão normativa
--           utilizada e a resultados/homologações existentes.
-- ============================================================================

CREATE TABLE public.qualification_editions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  edition_code TEXT NOT NULL UNIQUE CHECK (edition_code ~ '^[A-Z0-9-]+$'),
  title TEXT NOT NULL,
  modality_scope TEXT NOT NULL CHECK (modality_scope IN ('PBP', 'Super Randonneur', 'Outro')),
  window_start_date DATE NOT NULL,
  window_end_date DATE NOT NULL,
  reference_event_date DATE NOT NULL,
  rule_version_id UUID NOT NULL REFERENCES public.rule_versions(id) ON DELETE RESTRICT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT chk_qual_edition_window CHECK (window_end_date >= window_start_date)
);

CREATE INDEX idx_qual_editions_scope ON public.qualification_editions (modality_scope, is_active);

-- Regras parametrizáveis por edição de qualificação (RF-022 / RN-010 / RN-011)
CREATE TABLE public.qualification_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  edition_id UUID NOT NULL REFERENCES public.qualification_editions(id) ON DELETE CASCADE,
  rule_version_id UUID NOT NULL REFERENCES public.rule_versions(id) ON DELETE RESTRICT,
  required_distances_km JSONB NOT NULL, -- Ex.: [200, 300, 400, 600]
  allow_upward_substitution BOOLEAN NOT NULL DEFAULT TRUE,
  require_distinct_events BOOLEAN NOT NULL DEFAULT TRUE,
  pre_registration_min_completed INTEGER NOT NULL DEFAULT 3 CHECK (pre_registration_min_completed >= 0),
  min_age_years INTEGER NOT NULL DEFAULT 18 CHECK (min_age_years >= 0),
  require_external_homologation BOOLEAN NOT NULL DEFAULT TRUE,
  criteria_notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (edition_id, rule_version_id)
);

-- Avaliação consolidada da qualificação do ciclista em uma edição
CREATE TABLE public.rider_qualifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE CASCADE,
  edition_id UUID NOT NULL REFERENCES public.qualification_editions(id) ON DELETE RESTRICT,
  rule_version_id UUID NOT NULL REFERENCES public.rule_versions(id) ON DELETE RESTRICT,
  qualification_state TEXT NOT NULL CHECK (qualification_state IN (
    'Sem histórico elegível',
    'Qualificação em andamento',
    'Pode iniciar inscrição',
    'Aguardando 4º brevet',
    'Série completa',
    'Homologações pendentes',
    'Não elegível'
  )),
  age_at_reference_date INTEGER NOT NULL,
  eligible_age BOOLEAN NOT NULL,
  pending_homologation_count INTEGER NOT NULL DEFAULT 0 CHECK (pending_homologation_count >= 0),
  justification TEXT NOT NULL,
  calculated_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (rider_id, edition_id),
  UNIQUE (rider_id, id)
);

CREATE INDEX idx_rider_qualifications_edition ON public.rider_qualifications (edition_id, qualification_state);

-- Itens/brevets selecionados na composição da qualificação (garante distinção e vínculo real a resultados)
CREATE TABLE public.qualification_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_qualification_id UUID NOT NULL,
  rider_id UUID NOT NULL,
  edition_id UUID NOT NULL REFERENCES public.qualification_editions(id) ON DELETE RESTRICT,
  required_bucket_km INTEGER NOT NULL CHECK (required_bucket_km IN (200, 300, 400, 600)),
  event_id UUID NOT NULL,
  result_version_id UUID NOT NULL,
  homologation_confirmation_id UUID,
  substituted_from_km INTEGER CHECK (substituted_from_km IS NULL OR substituted_from_km > required_bucket_km),
  is_officially_homologated BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (rider_qualification_id, required_bucket_km),
  -- Garante que um mesmo evento não seja contado duas vezes na mesma qualificação (RN-011)
  UNIQUE (rider_qualification_id, event_id),
  CONSTRAINT fk_qual_item_parent
    FOREIGN KEY (rider_id, rider_qualification_id)
    REFERENCES public.rider_qualifications(rider_id, id)
    ON DELETE CASCADE,
  -- Impede vincular qualificação a resultados inexistentes ou de outro ciclista/evento
  CONSTRAINT fk_qual_item_result
    FOREIGN KEY (event_id, rider_id, result_version_id)
    REFERENCES public.result_versions(event_id, rider_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_qual_item_homologation
    FOREIGN KEY (event_id, rider_id, homologation_confirmation_id)
    REFERENCES public.homologation_confirmations(event_id, rider_id, id)
    ON DELETE RESTRICT,
  -- Impede marcar item como oficialmente homologado sem confirmação externa vinculada (RN-007)
  CONSTRAINT chk_qual_item_homologated_requires_conf CHECK (
    (is_officially_homologated = FALSE) OR (homologation_confirmation_id IS NOT NULL)
  )
);

CREATE INDEX idx_qual_items_parent ON public.qualification_items (rider_qualification_id);
CREATE INDEX idx_qual_items_event ON public.qualification_items (event_id);
