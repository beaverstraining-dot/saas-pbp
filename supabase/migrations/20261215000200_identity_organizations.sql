-- ============================================================================
-- Migration: 20261215000200_identity_organizations.sql
-- Objetivo: Entidades de identidade multi-tenant (organizations), identidade global
--           de ciclistas (riders, rider_auth_links, organization_riders), contatos
--           de emergência restritos (LGPD) e administradores SaaS com acesso auditado.
-- ============================================================================

-- Organizações / Clubes / Associações (Tenants)
CREATE TABLE public.organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]+$'),
  name TEXT NOT NULL CHECK (char_length(trim(name)) >= 2),
  legal_name TEXT,
  tax_id TEXT,
  city_state TEXT NOT NULL,
  acp_code TEXT,
  authorization_status TEXT NOT NULL DEFAULT 'amateur_only'
    CHECK (authorization_status IN ('authorized_brm', 'pending_validation', 'amateur_only', 'suspended')),
  sanction_entity TEXT NOT NULL DEFAULT 'Organização Independente',
  sanction_reference TEXT NOT NULL DEFAULT '',
  allow_brm BOOLEAN NOT NULL DEFAULT FALSE,
  allow_amateur BOOLEAN NOT NULL DEFAULT TRUE,
  contact_email TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  -- Coerência normativa RN-001: BRM oficial exige status autorizado e código ACP informado
  CONSTRAINT chk_org_brm_requires_authorization CHECK (
    (allow_brm = FALSE) OR (authorization_status = 'authorized_brm' AND acp_code IS NOT NULL AND char_length(trim(acp_code)) > 0)
  )
);

CREATE INDEX idx_organizations_auth_status ON public.organizations (authorization_status) WHERE is_active = TRUE;

CREATE TRIGGER trg_organizations_updated_at
  BEFORE UPDATE ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- Identidade global do ciclista (RF-003 / Seção 8.1: independente da organização e de auth.users)
CREATE TABLE public.riders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name TEXT NOT NULL CHECK (char_length(trim(full_name)) >= 2),
  email TEXT NOT NULL UNIQUE,
  birth_date DATE NOT NULL CHECK (birth_date >= DATE '1920-01-01' AND birth_date <= CURRENT_DATE),
  document_type TEXT CHECK (document_type IN ('CPF', 'PASSAPORTE', 'RG')),
  document_hash TEXT, -- Minimização LGPD: hash determinístico opcional para deduplicação sem expor CPF em claro
  city_state TEXT NOT NULL,
  home_club_name TEXT,
  participation_consent_at TIMESTAMPTZ NOT NULL,
  marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  marketing_opt_in_at TIMESTAMPTZ,
  retention_policy_until DATE NOT NULL,
  anonymized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX idx_riders_email_lower ON public.riders (lower(email));
CREATE INDEX idx_riders_birth_date ON public.riders (birth_date);

CREATE TRIGGER trg_riders_updated_at
  BEFORE UPDATE ON public.riders
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- Contatos de emergência e observações de saúde isolados (LGPD Seção 12: acesso restrito)
CREATE TABLE public.rider_emergency_contacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE CASCADE,
  contact_name TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  relationship TEXT,
  medical_notes TEXT,
  retention_until DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (rider_id, contact_phone)
);

CREATE INDEX idx_rider_emergency_rider ON public.rider_emergency_contacts (rider_id);

CREATE TRIGGER trg_rider_emergency_updated_at
  BEFORE UPDATE ON public.rider_emergency_contacts
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- Vínculo entre identidade global do ciclista e conta Supabase Auth (auth.users)
-- Garante relação 1:1 estrita (um ciclista = no máximo uma conta Auth; uma conta = no máximo um ciclista)
CREATE TABLE public.rider_auth_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (rider_id, user_id),
  UNIQUE (rider_id),
  UNIQUE (user_id)
);

CREATE INDEX idx_rider_auth_links_user ON public.rider_auth_links (user_id);

-- Tokens de reivindicação emitidos por organização autorizada para vincular ciclista pré-cadastrado
CREATE TABLE public.rider_claim_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[a-fA-F0-9]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  claimed_by_user_id UUID REFERENCES auth.users(id),
  claimed_at TIMESTAMPTZ,
  created_by_user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  CONSTRAINT chk_rider_claim_expiry CHECK (expires_at > created_at)
);

CREATE INDEX idx_rider_claim_tokens_rider ON public.rider_claim_tokens (rider_id, expires_at);

-- Vínculo esportivo/associativo entre ciclista global e organização (separado de permissões RBAC)
CREATE TABLE public.organization_riders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES public.riders(id) ON DELETE CASCADE,
  club_member_code TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'suspended')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, rider_id)
);

CREATE INDEX idx_org_riders_org ON public.organization_riders (organization_id);
CREATE INDEX idx_org_riders_rider ON public.organization_riders (rider_id);

-- Administradores da plataforma SaaS (sem acesso irrestrito rotineiro a dados pessoais; requer registro)
CREATE TABLE public.saas_platform_admins (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  granted_by UUID REFERENCES auth.users(id),
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE TRIGGER trg_saas_admins_updated_at
  BEFORE UPDATE ON public.saas_platform_admins
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();
