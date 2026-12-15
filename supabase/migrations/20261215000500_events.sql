-- ============================================================================
-- Migration: 20261215000500_events.sql
-- Objetivo: Eventos (BRM e amadores), autorizações formais de sanção BRM e
--           alocação de equipe operacional (event_staff) com isolamento por tenant.
-- ============================================================================

CREATE TABLE public.events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (char_length(trim(name)) >= 3),
  context TEXT NOT NULL CHECK (context IN ('brm', 'amateur')),
  modality TEXT NOT NULL CHECK (modality IN (
    'BRM 200', 'BRM 300', 'BRM 400', 'BRM 600', 'BRM 1000',
    'Estrada Amadora', 'Gravel', 'MTB', 'Contrarrelógio', 'Passeio / Desafio'
  )),
  nominal_distance_km NUMERIC(7,2) NOT NULL CHECK (nominal_distance_km > 0),
  date_local DATE NOT NULL,
  start_time_local TIME NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
  capacity INTEGER NOT NULL CHECK (capacity > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'in_operation', 'closed', 'archived')),
  rule_version_id UUID NOT NULL REFERENCES public.rule_versions(id) ON DELETE RESTRICT,
  active_route_version_id UUID,
  categories JSONB NOT NULL DEFAULT '["BRM Único"]'::jsonb,
  amateur_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (amateur_fee_cents >= 0),
  closed_at TIMESTAMPTZ,
  created_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, id),
  -- RN-018: Cobrança SaaS/taxa desabilitada para contexto BRM até validação formal
  CONSTRAINT chk_event_brm_no_saas_fee CHECK (context <> 'brm' OR amateur_fee_cents = 0),
  -- Coerência de modalidade vs contexto (RN-009)
  CONSTRAINT chk_event_modality_context CHECK (
    (context = 'brm' AND modality LIKE 'BRM %') OR
    (context = 'amateur' AND modality NOT LIKE 'BRM %')
  )
);

CREATE INDEX idx_events_org_status ON public.events (organization_id, status, date_local);
CREATE INDEX idx_events_rule_version ON public.events (rule_version_id);

CREATE TRIGGER trg_events_updated_at
  BEFORE UPDATE ON public.events
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- RN-001 e imutabilidade de prova encerrada
CREATE OR REPLACE FUNCTION private.guard_event_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_allow_brm BOOLEAN;
  v_auth_status TEXT;
BEGIN
  IF NEW.context = 'brm' THEN
    SELECT o.allow_brm, o.authorization_status
      INTO v_allow_brm, v_auth_status
    FROM public.organizations o
    WHERE o.id = NEW.organization_id;

    IF COALESCE(v_allow_brm, FALSE) = FALSE OR v_auth_status <> 'authorized_brm' THEN
      RAISE EXCEPTION 'RN-001: Organização não autorizada a cadastrar evento BRM oficial.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('closed', 'archived') THEN
      IF NEW.status NOT IN ('closed', 'archived')
         OR NEW.rule_version_id IS DISTINCT FROM OLD.rule_version_id
         OR NEW.nominal_distance_km IS DISTINCT FROM OLD.nominal_distance_km
         OR NEW.context IS DISTINCT FROM OLD.context
         OR NEW.date_local IS DISTINCT FROM OLD.date_local
         OR NEW.start_time_local IS DISTINCT FROM OLD.start_time_local
         OR NEW.timezone IS DISTINCT FROM OLD.timezone THEN
        RAISE EXCEPTION 'Prova encerrada não permite alteração retroativa de regras, data ou distância.'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_event_integrity() FROM PUBLIC;

CREATE TRIGGER trg_guard_event_integrity
  BEFORE INSERT OR UPDATE ON public.events
  FOR EACH ROW EXECUTE FUNCTION private.guard_event_integrity();

CREATE TRIGGER trg_events_actor_uid
  BEFORE INSERT ON public.events
  FOR EACH ROW EXECUTE FUNCTION private.enforce_created_by_uid();

-- Autorização e sanção comprovável do evento (ACP / Randonneurs Brasil / Local)
-- A aplicação não cria códigos ACP por conta própria (RN-002).
CREATE TABLE public.event_authorizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  issuing_entity TEXT NOT NULL,
  external_reference_code TEXT NOT NULL,
  sanction_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (sanction_status IN ('pending', 'verified_official', 'revoked', 'amateur_local')),
  authorized_at DATE,
  valid_until DATE,
  proof_file_id UUID,
  notes TEXT,
  verified_by_user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (event_id),
  CONSTRAINT fk_event_auth_event
    FOREIGN KEY (organization_id, event_id)
    REFERENCES public.events(organization_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_event_auth_org ON public.event_authorizations (organization_id, sanction_status);

CREATE TRIGGER trg_event_authorizations_updated_at
  BEFORE UPDATE ON public.event_authorizations
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- Equipe operacional alocada ao evento (restrita a membros ativos da mesma organização)
CREATE TABLE public.event_staff (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  staff_role TEXT NOT NULL CHECK (staff_role IN ('director', 'fiscal', 'start_finish', 'results_officer', 'medical_support')),
  assigned_zone TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  assigned_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (event_id, membership_id, staff_role),
  CONSTRAINT fk_event_staff_event
    FOREIGN KEY (organization_id, event_id)
    REFERENCES public.events(organization_id, id)
    ON DELETE CASCADE,
  CONSTRAINT fk_event_staff_membership
    FOREIGN KEY (organization_id, membership_id)
    REFERENCES public.memberships(organization_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_event_staff_event ON public.event_staff (event_id, is_active);
CREATE INDEX idx_event_staff_membership ON public.event_staff (membership_id);
