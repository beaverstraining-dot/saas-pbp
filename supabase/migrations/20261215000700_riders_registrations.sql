-- ============================================================================
-- Migration: 20261215000700_riders_registrations.sql
-- Objetivo: Inscrições, consentimentos LGPD granulares, vistoria de check-in
--           e registros de largada por onda/pelotão.
-- ============================================================================

CREATE TABLE public.registrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  bib_number TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'BRM Único',
  status TEXT NOT NULL DEFAULT 'pre_registered'
    CHECK (status IN ('pre_registered', 'confirmed', 'waitlist', 'cancelled')),
  payment_status TEXT NOT NULL DEFAULT 'not_applicable_brm'
    CHECK (payment_status IN ('not_applicable_brm', 'pending', 'paid', 'partially_paid', 'refunded')),
  fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  is_courtesy BOOLEAN NOT NULL DEFAULT FALSE,
  exemption_reason TEXT,
  waitlist_position INTEGER CHECK (waitlist_position IS NULL OR waitlist_position > 0),
  terms_accepted_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  -- Impede inscrição duplicada do mesmo ciclista no mesmo evento
  UNIQUE (event_id, rider_id),
  UNIQUE (event_id, bib_number),
  UNIQUE (organization_id, event_id, id),
  UNIQUE (organization_id, event_id, rider_id),
  CONSTRAINT fk_registrations_event
    FOREIGN KEY (organization_id, event_id)
    REFERENCES public.events(organization_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_registrations_event_status ON public.registrations (event_id, status);
CREATE INDEX idx_registrations_rider ON public.registrations (rider_id);

CREATE TRIGGER trg_registrations_updated_at
  BEFORE UPDATE ON public.registrations
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- Trigger para garantir integridade tarifária BRM (RN-018) e bloqueio de fraude em autoinscrição amadora
CREATE OR REPLACE FUNCTION private.guard_registration_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_context TEXT;
  v_amateur_fee INTEGER;
BEGIN
  SELECT e.context, e.amateur_fee_cents
    INTO v_context, v_amateur_fee
  FROM public.events e
  WHERE e.id = NEW.event_id;

  IF v_context = 'brm' THEN
    IF NEW.fee_cents <> 0 OR NEW.discount_cents <> 0 OR NEW.is_courtesy <> FALSE OR NEW.payment_status <> 'not_applicable_brm' THEN
      RAISE EXCEPTION 'RN-018: Inscrição BRM não pode possuir taxa SaaS, desconto comercial ou cobrança habilitada.'
        USING ERRCODE = '23514';
    END IF;
  ELSIF v_context = 'amateur' THEN
    IF NEW.discount_cents > NEW.fee_cents THEN
      RAISE EXCEPTION 'Desconto (%) não pode superar o valor da taxa (%).', NEW.discount_cents, NEW.fee_cents
        USING ERRCODE = '23514';
    END IF;

    -- Autoinscrição do ciclista não pode adulterar taxa, cortesia ou status de pagamento
    IF auth.uid() IS NOT NULL AND NOT private.has_org_permission(NEW.organization_id, 'registration.write') THEN
      NEW.fee_cents := v_amateur_fee;
      NEW.discount_cents := 0;
      NEW.is_courtesy := FALSE;
      NEW.exemption_reason := NULL;
      IF v_amateur_fee = 0 THEN
        NEW.payment_status := 'paid';
      ELSE
        NEW.payment_status := 'pending';
      END IF;
      IF NEW.status NOT IN ('pre_registered', 'waitlist') THEN
        NEW.status := 'pre_registered';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_registration_integrity() FROM PUBLIC;

CREATE TRIGGER trg_guard_registration_integrity
  BEFORE INSERT OR UPDATE ON public.registrations
  FOR EACH ROW EXECUTE FUNCTION private.guard_registration_integrity();

-- Consentimentos LGPD granulares vinculados à inscrição (Seção 12)
CREATE TABLE public.registration_consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  registration_id UUID NOT NULL,
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  consent_type TEXT NOT NULL CHECK (consent_type IN (
    'participation_terms', 'safety_responsibility', 'marketing_optional', 'image_rights', 'health_emergency_sharing'
  )),
  legal_basis TEXT NOT NULL CHECK (legal_basis IN ('contract_execution', 'consent', 'legal_obligation', 'legitimate_interest')),
  consent_version TEXT NOT NULL,
  accepted BOOLEAN NOT NULL,
  accepted_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  revoked_at_utc TIMESTAMPTZ,
  ip_hash TEXT,
  UNIQUE (registration_id, consent_type),
  CONSTRAINT fk_reg_consent_registration
    FOREIGN KEY (organization_id, event_id, registration_id)
    REFERENCES public.registrations(organization_id, event_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_reg_consents_rider ON public.registration_consents (rider_id, consent_type);

-- Check-in e vistoria de equipamentos de segurança (RF-011)
CREATE TABLE public.checkins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  registration_id UUID NOT NULL,
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  identity_verified BOOLEAN NOT NULL DEFAULT FALSE,
  helmet_checked BOOLEAN NOT NULL DEFAULT FALSE,
  front_light_checked BOOLEAN NOT NULL DEFAULT FALSE,
  rear_light_checked BOOLEAN NOT NULL DEFAULT FALSE,
  reflective_vest_checked BOOLEAN NOT NULL DEFAULT FALSE,
  operator_user_id UUID REFERENCES auth.users(id),
  operator_name TEXT NOT NULL,
  recorded_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (registration_id),
  CONSTRAINT fk_checkins_registration
    FOREIGN KEY (organization_id, event_id, registration_id)
    REFERENCES public.registrations(organization_id, event_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_checkins_event ON public.checkins (event_id);

CREATE TRIGGER trg_checkins_actor_uid
  BEFORE INSERT ON public.checkins
  FOR EACH ROW EXECUTE FUNCTION private.enforce_operator_uid();

-- Registro oficial de largada (RF-012)
CREATE TABLE public.start_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  registration_id UUID NOT NULL,
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  wave_name TEXT NOT NULL DEFAULT 'Pelotão Principal',
  official_start_utc TIMESTAMPTZ NOT NULL,
  operator_user_id UUID REFERENCES auth.users(id),
  operator_name TEXT NOT NULL,
  recorded_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (registration_id),
  CONSTRAINT fk_starts_registration
    FOREIGN KEY (organization_id, event_id, registration_id)
    REFERENCES public.registrations(organization_id, event_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_start_records_event ON public.start_records (event_id, official_start_utc);

CREATE TRIGGER trg_start_records_actor_uid
  BEFORE INSERT ON public.start_records
  FOR EACH ROW EXECUTE FUNCTION private.enforce_operator_uid();
