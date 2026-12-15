-- ============================================================================
-- Migration: 20261215001100_financial.sql
-- Objetivo: Razão financeiro append-only (financial_transactions), pagamentos
--           (payments) e alocações parciais/estornos (financial_allocations).
--           Valores inteiros em centavos; estornos via novos lançamentos;
--           restrição RN-018 para contexto BRM.
-- ============================================================================

-- Pagamentos / recebimentos externos (gateway Pix/cartão ou manual)
CREATE TABLE public.payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  event_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  provider_name TEXT NOT NULL CHECK (provider_name IN ('pix_gateway', 'card_gateway', 'manual_conciliated')),
  provider_reference TEXT NOT NULL,
  gross_amount_cents INTEGER NOT NULL CHECK (gross_amount_cents > 0),
  refunded_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_amount_cents >= 0 AND refunded_amount_cents <= gross_amount_cents),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled', 'partially_refunded', 'refunded', 'reconciled', 'failed')),
  paid_at_utc TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, event_id, id),
  CONSTRAINT fk_payment_event
    FOREIGN KEY (organization_id, event_id)
    REFERENCES public.events(organization_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_payments_org_event ON public.payments (organization_id, event_id, status);

CREATE TRIGGER trg_payments_updated_at
  BEFORE UPDATE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- Impede exclusão e adulteração histórica de pagamentos (Seção 13: estornos via novos lançamentos)
CREATE OR REPLACE FUNCTION private.guard_payments_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Pagamentos não podem ser excluídos; registre estorno no razão financeiro.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.provider_name IS DISTINCT FROM OLD.provider_name
     OR NEW.provider_reference IS DISTINCT FROM OLD.provider_reference
     OR NEW.gross_amount_cents IS DISTINCT FROM OLD.gross_amount_cents
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Atributos históricos do pagamento são imutáveis; atualize apenas status ou refunded_amount_cents.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.refunded_amount_cents < OLD.refunded_amount_cents THEN
    RAISE EXCEPTION 'Valor estornado não pode ser reduzido retroativamente.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_payments_immutability() FROM PUBLIC;

CREATE TRIGGER trg_guard_payments_immutability
  BEFORE UPDATE OR DELETE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION private.guard_payments_immutability();

-- Lançamentos financeiros históricos (append-only; estornos geram novas linhas)
CREATE TABLE public.financial_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  event_id UUID NOT NULL,
  registration_id UUID,
  payment_id UUID,
  idempotency_key TEXT NOT NULL UNIQUE,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('charge', 'payment', 'partial_payment', 'refund', 'partial_refund', 'adjustment')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents <> 0),
  currency_code CHAR(3) NOT NULL DEFAULT 'BRL',
  description TEXT NOT NULL,
  recorded_by_user_id UUID REFERENCES auth.users(id),
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, event_id, id),
  CONSTRAINT fk_fin_tx_event
    FOREIGN KEY (organization_id, event_id)
    REFERENCES public.events(organization_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_fin_tx_registration
    FOREIGN KEY (organization_id, event_id, registration_id)
    REFERENCES public.registrations(organization_id, event_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_fin_tx_payment
    FOREIGN KEY (organization_id, event_id, payment_id)
    REFERENCES public.payments(organization_id, event_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_fin_tx_org_event ON public.financial_transactions (organization_id, event_id, created_at_utc DESC);
CREATE INDEX idx_fin_tx_reg ON public.financial_transactions (registration_id) WHERE registration_id IS NOT NULL;

CREATE TRIGGER trg_financial_transactions_append_only
  BEFORE UPDATE OR DELETE ON public.financial_transactions
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

CREATE TRIGGER trg_financial_transactions_actor_uid
  BEFORE INSERT ON public.financial_transactions
  FOR EACH ROW EXECUTE FUNCTION private.enforce_recorded_by_uid();

-- Alocações de pagamentos/estornos por inscrição (suporta pagamentos parciais e múltiplos lotes)
CREATE TABLE public.financial_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  payment_id UUID NOT NULL,
  transaction_id UUID NOT NULL,
  registration_id UUID NOT NULL,
  allocated_cents INTEGER NOT NULL CHECK (allocated_cents <> 0),
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT fk_fin_alloc_payment
    FOREIGN KEY (organization_id, event_id, payment_id)
    REFERENCES public.payments(organization_id, event_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_fin_alloc_tx
    FOREIGN KEY (organization_id, event_id, transaction_id)
    REFERENCES public.financial_transactions(organization_id, event_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_fin_alloc_reg
    FOREIGN KEY (organization_id, event_id, registration_id)
    REFERENCES public.registrations(organization_id, event_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_fin_alloc_reg ON public.financial_allocations (registration_id);

CREATE TRIGGER trg_financial_allocations_append_only
  BEFORE UPDATE OR DELETE ON public.financial_allocations
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

-- Garante consistência contábil das alocações contra pagamentos e tipo de lançamento
CREATE OR REPLACE FUNCTION private.guard_financial_allocation_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tx_type TEXT;
  v_gross_cents INTEGER;
  v_pos_allocated INTEGER;
  v_net_allocated INTEGER;
BEGIN
  SELECT ft.transaction_type INTO v_tx_type
  FROM public.financial_transactions ft
  WHERE ft.id = NEW.transaction_id;

  IF v_tx_type IN ('refund', 'partial_refund') AND NEW.allocated_cents > 0 THEN
    RAISE EXCEPTION 'Alocação de estorno deve possuir valor negativo.'
      USING ERRCODE = '23514';
  ELSIF v_tx_type IN ('payment', 'partial_payment', 'charge') AND NEW.allocated_cents < 0 THEN
    RAISE EXCEPTION 'Alocação de pagamento/cobrança deve possuir valor positivo.'
      USING ERRCODE = '23514';
  END IF;

  SELECT p.gross_amount_cents INTO v_gross_cents
  FROM public.payments p
  WHERE p.id = NEW.payment_id
  FOR UPDATE;

  SELECT
    COALESCE(SUM(CASE WHEN fa.allocated_cents > 0 THEN fa.allocated_cents ELSE 0 END), 0),
    COALESCE(SUM(fa.allocated_cents), 0)
    INTO v_pos_allocated, v_net_allocated
  FROM public.financial_allocations fa
  WHERE fa.payment_id = NEW.payment_id;

  IF NEW.allocated_cents > 0 AND (v_pos_allocated + NEW.allocated_cents) > v_gross_cents THEN
    RAISE EXCEPTION 'Soma das alocações positivas (%) excede o valor bruto do pagamento (%).',
      v_pos_allocated + NEW.allocated_cents, v_gross_cents
      USING ERRCODE = '23514';
  END IF;

  IF (v_net_allocated + NEW.allocated_cents) < 0 THEN
    RAISE EXCEPTION 'Estorno alocado excede o saldo líquido disponível do pagamento.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_financial_allocation_integrity() FROM PUBLIC;

CREATE TRIGGER trg_guard_financial_allocation_integrity
  BEFORE INSERT ON public.financial_allocations
  FOR EACH ROW EXECUTE FUNCTION private.guard_financial_allocation_integrity();

-- RN-018: Impede cobrança SaaS / transação comercial em eventos BRM até validação formal
CREATE OR REPLACE FUNCTION private.guard_brm_financial_restriction()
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

  IF v_context = 'brm' THEN
    RAISE EXCEPTION 'RN-018: Movimentação financeira comercial desabilitada em contexto BRM até validação formal.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_brm_financial_restriction() FROM PUBLIC;

CREATE TRIGGER trg_guard_brm_payments
  BEFORE INSERT ON public.payments
  FOR EACH ROW EXECUTE FUNCTION private.guard_brm_financial_restriction();

CREATE TRIGGER trg_guard_brm_fin_tx
  BEFORE INSERT ON public.financial_transactions
  FOR EACH ROW EXECUTE FUNCTION private.guard_brm_financial_restriction();
