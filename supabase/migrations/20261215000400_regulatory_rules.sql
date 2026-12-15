-- ============================================================================
-- Migration: 20261215000400_regulatory_rules.sql
-- Objetivo: Motor de regras normativas versionado (rule_sets, rule_versions,
--           rule_parameters) com imutabilidade pós-aprovação/uso em eventos.
-- ============================================================================

-- Conjunto lógico de regras por entidade reguladora e escopo
CREATE TABLE public.rule_sets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  authority_name TEXT NOT NULL CHECK (authority_name IN ('ACP', 'Randonneurs Brasil', 'Organização Local', 'Outra Entidade')),
  scope TEXT NOT NULL CHECK (scope IN ('BRM', 'PBP', 'Super Randonneur', 'Amador', 'Outra Modalidade')),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

-- Versões nominais datadas e revisadas de um conjunto de regras
CREATE TABLE public.rule_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_set_id UUID NOT NULL REFERENCES public.rule_sets(id) ON DELETE RESTRICT,
  version_label TEXT NOT NULL UNIQUE,
  language TEXT NOT NULL DEFAULT 'pt-BR',
  published_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  effective_from DATE NOT NULL,
  effective_until DATE,
  source_document_url TEXT NOT NULL,
  source_document_hash TEXT,
  validation_state TEXT NOT NULL DEFAULT 'draft'
    CHECK (validation_state IN ('draft', 'reviewed', 'approved_internally', 'confirmed_by_entity')),
  reviewed_by_user_id UUID REFERENCES auth.users(id),
  reviewed_by_name TEXT NOT NULL,
  reviewed_at TIMESTAMPTZ,
  confirmed_by_entity_at TIMESTAMPTZ,
  formula_notes TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT chk_rule_effective_period CHECK (effective_until IS NULL OR effective_until >= effective_from)
);

CREATE INDEX idx_rule_versions_set_dates ON public.rule_versions (rule_set_id, effective_from, effective_until);
CREATE INDEX idx_rule_versions_state ON public.rule_versions (validation_state);

-- Parâmetros tipados por versão de regra (distâncias, limites, tolerâncias, prazos)
CREATE TABLE public.rule_parameters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_version_id UUID NOT NULL REFERENCES public.rule_versions(id) ON DELETE CASCADE,
  param_key TEXT NOT NULL,
  param_category TEXT NOT NULL CHECK (param_category IN ('distance', 'time_limit', 'speed_segment', 'eligibility', 'deadline', 'evidence')),
  numeric_value NUMERIC(12,4),
  text_value TEXT,
  json_value JSONB,
  unit TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (rule_version_id, param_key)
);

CREATE INDEX idx_rule_parameters_version ON public.rule_parameters (rule_version_id);

-- Imutabilidade: regra aprovada ou confirmada pela entidade não pode ser alterada silenciosamente
CREATE OR REPLACE FUNCTION private.guard_rule_version_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.validation_state IN ('approved_internally', 'confirmed_by_entity') THEN
      RAISE EXCEPTION 'Versão normativa % já aprovada/confirmada não pode ser excluída.', OLD.version_label
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- Permite apenas avanço de estado de validação sem alterar parâmetros históricos
  IF OLD.validation_state IN ('approved_internally', 'confirmed_by_entity') THEN
    IF NEW.rule_set_id IS DISTINCT FROM OLD.rule_set_id
       OR NEW.version_label IS DISTINCT FROM OLD.version_label
       OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
       OR NEW.effective_until IS DISTINCT FROM OLD.effective_until
       OR NEW.source_document_url IS DISTINCT FROM OLD.source_document_url
       OR NEW.formula_notes IS DISTINCT FROM OLD.formula_notes THEN
      RAISE EXCEPTION 'Versão normativa % é imutável após aprovação; publique uma nova versão.', OLD.version_label
        USING ERRCODE = '42501';
    END IF;

    IF OLD.validation_state = 'confirmed_by_entity' AND NEW.validation_state <> 'confirmed_by_entity' THEN
      RAISE EXCEPTION 'Não é permitido rebaixar o estado de validação de regra confirmada pela entidade.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_rule_version_immutability() FROM PUBLIC;

CREATE TRIGGER trg_guard_rule_version_immutability
  BEFORE UPDATE OR DELETE ON public.rule_versions
  FOR EACH ROW EXECUTE FUNCTION private.guard_rule_version_immutability();

-- Impede alteração/exclusão de parâmetros de regras já aprovadas
CREATE OR REPLACE FUNCTION private.guard_rule_parameter_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_state TEXT;
  v_label TEXT;
BEGIN
  SELECT rv.validation_state, rv.version_label
    INTO v_state, v_label
  FROM public.rule_versions rv
  WHERE rv.id = COALESCE(NEW.rule_version_id, OLD.rule_version_id);

  IF v_state IN ('approved_internally', 'confirmed_by_entity') THEN
    RAISE EXCEPTION 'Parâmetros da versão normativa % são imutáveis após aprovação.', v_label
      USING ERRCODE = '42501';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private.guard_rule_parameter_immutability() FROM PUBLIC;

CREATE TRIGGER trg_guard_rule_parameter_immutability
  BEFORE INSERT OR UPDATE OR DELETE ON public.rule_parameters
  FOR EACH ROW EXECUTE FUNCTION private.guard_rule_parameter_immutability();
