-- ============================================================================
-- Migration: 20261218000100_superadmin_rbac_admin_panel.sql
-- Projeto: RotaBrevet (SaaS Gestão de Brevets e Eventos Ciclísticos)
-- Objetivo (Etapa 1 - Identidade, RBAC, Reconciliação Idempotente e Superadmin Global):
--   1. Reconciliar de forma 100% idempotente as tabelas/colunas/FKs/triggers/RLS de RBAC
--      (roles, permissions, role_permissions, organization_roles,
--       organization_role_permissions, memberships.organization_role_id, saas_platform_admins)
--      ANTES de definir funções LANGUAGE sql que referenciam essas relações.
--   2. Reforçar isolamento para organizações suspensas em is_org_member e has_org_permission.
--   3. Proteger public.saas_platform_admins contra auto-promoção e remoção do último superadmin.
--   4. Conceder de forma idempotente o papel de administrador global fundador para
--      beaverstraining@gmail.com caso já exista em auth.users (sem criar contas fictícias
--      e sem duplicar audit_logs em reexecuções).
--   5. Solicitar recarregamento do cache de schema do PostgREST.
-- ============================================================================

-- ============================================================================
-- 1. Pré-requisitos de schema e função utilitária (idempotente)
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
REVOKE ALL ON SCHEMA private FROM anon;
GRANT USAGE ON SCHEMA private TO authenticated;

CREATE OR REPLACE FUNCTION private.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = timezone('utc', now());
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.set_updated_at() FROM PUBLIC;

-- ============================================================================
-- 2. Reconciliação idempotente da infraestrutura RBAC e Superadmin
--    Garante que todas as relações referenciadas por private.has_org_permission()
--    e pela API existam antes da compilação das funções SQL.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z_]+$'),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  is_system_role BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE TABLE IF NOT EXISTS public.permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_.]+$'),
  domain TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE TABLE IF NOT EXISTS public.organization_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  role_id UUID NOT NULL REFERENCES public.roles(id) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, role_id),
  UNIQUE (organization_id, id)
);

-- Caso public.organization_roles já exista com estrutura parcial/legada, reconciliar colunas e UNIQUEs
DO $$
DECLARE
  v_has_pk BOOLEAN;
  v_has_uq_org_id BOOLEAN;
  v_has_uq_org_role BOOLEAN;
  v_has_dups BOOLEAN;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organization_roles' AND column_name = 'id'
  ) THEN
    ALTER TABLE public.organization_roles ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid();
    UPDATE public.organization_roles SET id = gen_random_uuid() WHERE id IS NULL;
    ALTER TABLE public.organization_roles ALTER COLUMN id SET NOT NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organization_roles' AND column_name = 'display_name'
  ) THEN
    ALTER TABLE public.organization_roles ADD COLUMN IF NOT EXISTS display_name TEXT;
    UPDATE public.organization_roles orl
    SET display_name = COALESCE(
      (SELECT r.name FROM public.roles r WHERE r.id = orl.role_id LIMIT 1),
      'Papel Organizacional'
    )
    WHERE orl.display_name IS NULL;
    ALTER TABLE public.organization_roles ALTER COLUMN display_name SET NOT NULL;
  END IF;

  ALTER TABLE public.organization_roles ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
  ALTER TABLE public.organization_roles ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now());

  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'organization_roles'
      AND con.contype = 'p'
  ) INTO v_has_pk;

  IF NOT v_has_pk THEN
    ALTER TABLE public.organization_roles ADD CONSTRAINT pk_organization_roles PRIMARY KEY (id);
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'organization_roles'
      AND con.contype IN ('p', 'u')
      AND (
        SELECT array_agg(att.attname::text ORDER BY u.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = u.attnum
      ) = ARRAY['organization_id', 'id']
  ) INTO v_has_uq_org_id;

  IF NOT v_has_uq_org_id THEN
    ALTER TABLE public.organization_roles
      ADD CONSTRAINT uq_organization_roles_org_id UNIQUE (organization_id, id);
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'organization_roles'
      AND con.contype IN ('p', 'u')
      AND (
        SELECT array_agg(att.attname::text ORDER BY u.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = u.attnum
      ) = ARRAY['organization_id', 'role_id']
  ) INTO v_has_uq_org_role;

  IF NOT v_has_uq_org_role THEN
    SELECT EXISTS (
      SELECT 1 FROM public.organization_roles
      GROUP BY organization_id, role_id
      HAVING count(*) > 1
    ) INTO v_has_dups;

    IF NOT v_has_dups THEN
      ALTER TABLE public.organization_roles
        ADD CONSTRAINT uq_organization_roles_org_role UNIQUE (organization_id, role_id);
    END IF;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_org_roles_org ON public.organization_roles (organization_id);

CREATE TABLE IF NOT EXISTS public.role_permissions (
  role_id UUID NOT NULL REFERENCES public.roles(id) ON DELETE CASCADE,
  permission_id UUID NOT NULL REFERENCES public.permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE INDEX IF NOT EXISTS idx_role_permissions_role ON public.role_permissions (role_id);

CREATE TABLE IF NOT EXISTS public.organization_role_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  organization_role_id UUID NOT NULL,
  permission_id UUID NOT NULL REFERENCES public.permissions(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_role_id, permission_id),
  CONSTRAINT fk_org_role_perm_role
    FOREIGN KEY (organization_id, organization_role_id)
    REFERENCES public.organization_roles(organization_id, id)
    ON DELETE CASCADE
);

-- Caso organization_role_permissions já exista sem alguma constraint esperada, reconciliar com segurança
DO $$
DECLARE
  v_has_uq_perm BOOLEAN;
  v_has_fk_org_role BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'organization_role_permissions'
      AND con.contype IN ('p', 'u')
      AND (
        SELECT array_agg(att.attname::text ORDER BY u.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = u.attnum
      ) = ARRAY['organization_role_id', 'permission_id']
  ) INTO v_has_uq_perm;

  IF NOT v_has_uq_perm THEN
    ALTER TABLE public.organization_role_permissions
      ADD CONSTRAINT uq_org_role_permissions_role_perm UNIQUE (organization_role_id, permission_id);
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'organization_role_permissions'
      AND con.contype = 'f'
      AND (
        SELECT array_agg(att.attname::text ORDER BY u.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = u.attnum
      ) = ARRAY['organization_id', 'organization_role_id']
  ) INTO v_has_fk_org_role;

  IF NOT v_has_fk_org_role THEN
    ALTER TABLE public.organization_role_permissions
      ADD CONSTRAINT fk_org_role_perm_role
      FOREIGN KEY (organization_id, organization_role_id)
      REFERENCES public.organization_roles(organization_id, id)
      ON DELETE CASCADE;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_org_role_permissions_role
  ON public.organization_role_permissions (organization_id, organization_role_id);

-- Garantir coluna organization_role_id, constraints e trigger de consistência em public.memberships
CREATE TABLE IF NOT EXISTS public.memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role_id UUID NOT NULL REFERENCES public.roles(id) ON DELETE RESTRICT,
  organization_role_id UUID,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('invited', 'active', 'suspended', 'revoked')),
  invited_by UUID REFERENCES auth.users(id),
  accepted_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, user_id),
  UNIQUE (organization_id, id),
  CONSTRAINT fk_membership_org_role
    FOREIGN KEY (organization_id, organization_role_id)
    REFERENCES public.organization_roles(organization_id, id)
    ON DELETE RESTRICT
);

ALTER TABLE public.memberships
  ADD COLUMN IF NOT EXISTS organization_role_id UUID;

DO $$
DECLARE
  v_has_uq_mem_org_id BOOLEAN;
  v_has_fk_mem_org_role BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'memberships'
      AND con.contype IN ('p', 'u')
      AND (
        SELECT array_agg(att.attname::text ORDER BY u.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = u.attnum
      ) = ARRAY['organization_id', 'id']
  ) INTO v_has_uq_mem_org_id;

  IF NOT v_has_uq_mem_org_id THEN
    ALTER TABLE public.memberships
      ADD CONSTRAINT uq_memberships_org_id UNIQUE (organization_id, id);
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'memberships'
      AND con.contype = 'f'
      AND (
        SELECT array_agg(att.attname::text ORDER BY u.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = u.attnum
      ) = ARRAY['organization_id', 'organization_role_id']
  ) INTO v_has_fk_mem_org_role;

  IF NOT v_has_fk_mem_org_role THEN
    ALTER TABLE public.memberships
      ADD CONSTRAINT fk_membership_org_role
      FOREIGN KEY (organization_id, organization_role_id)
      REFERENCES public.organization_roles(organization_id, id)
      ON DELETE RESTRICT;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_memberships_user_active
  ON public.memberships (user_id, organization_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memberships_org
  ON public.memberships (organization_id, status);

CREATE TABLE IF NOT EXISTS public.saas_platform_admins (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  granted_by UUID REFERENCES auth.users(id),
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

-- Seed mínimo e idempotente dos papéis e permissões oficiais
INSERT INTO public.roles (code, name, description, is_system_role) VALUES
  ('org_admin', 'Administrador da Organização', 'Gerencia dados do clube, equipe, permissões e eventos próprios.', TRUE),
  ('event_director', 'Diretor / Organizador do Evento', 'Configura provas, percursos GPX, equipe, inscrições, controles e encerramento.', TRUE),
  ('control_fiscal', 'Fiscal de Controle', 'Visualiza lista e controle atribuído; registra passagens, evidências e ocorrências.', TRUE),
  ('start_finish_staff', 'Equipe de Largada / Chegada', 'Check-in, inspeção de segurança, largada, chegada e abandonos.', TRUE),
  ('results_officer', 'Responsável por Resultados', 'Conferência, pendências, revisão, retificação auditada e exportação.', TRUE),
  ('auditor', 'Auditor / Consulta', 'Acesso somente leitura a registros e relatórios autorizados.', TRUE)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.permissions (code, domain, description) VALUES
  ('org.manage_members', 'identity', 'Gerenciar membros, papéis e convites da organização'),
  ('org.manage_settings', 'identity', 'Alterar dados cadastrais e configurações da organização'),
  ('event.read', 'events', 'Visualizar eventos da organização'),
  ('event.write', 'events', 'Criar, publicar e encerrar eventos da organização'),
  ('route.write', 'routes', 'Importar GPX, criar versões de percurso e cadastrar controles'),
  ('control.read_secret', 'routes', 'Visualizar controles secretos e instruções restritas'),
  ('registration.read', 'registrations', 'Consultar inscrições da organização'),
  ('registration.write', 'registrations', 'Gerenciar inscrições, vagas e lista de espera'),
  ('rider.read_emergency', 'riders', 'Acessar contato de emergência e dados de saúde em operação'),
  ('operation.checkin', 'operations', 'Registrar check-in, vistoria e largada'),
  ('operation.passage', 'operations', 'Registrar passagens, ocorrências, abandonos e sincronização offline'),
  ('operation.correct_passage', 'operations', 'Registrar retificações auditadas de passagem'),
  ('result.read', 'results', 'Consultar cálculos preliminares e revisões'),
  ('result.review', 'results', 'Aprovar, retificar ou desclassificar resultados'),
  ('homologation.export', 'homologations', 'Gerar planilha oficial de submissão BRM'),
  ('homologation.confirm', 'homologations', 'Registrar retorno e códigos externos oficiais'),
  ('finance.read', 'financial', 'Consultar transações e conciliação financeira'),
  ('finance.write', 'financial', 'Registrar pagamentos, alocações e estornos'),
  ('audit.read', 'governance', 'Consultar trilha de auditoria e logs de sincronização')
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM public.roles r
JOIN public.permissions p ON (
  (r.code = 'org_admin') OR
  (r.code = 'event_director' AND p.code IN (
    'event.read','event.write','route.write','control.read_secret',
    'registration.read','registration.write','rider.read_emergency',
    'operation.checkin','operation.passage','result.read','result.review',
    'homologation.export','finance.read','audit.read'
  )) OR
  (r.code = 'control_fiscal' AND p.code IN (
    'event.read','control.read_secret','registration.read','rider.read_emergency','operation.passage'
  )) OR
  (r.code = 'start_finish_staff' AND p.code IN (
    'event.read','registration.read','rider.read_emergency','operation.checkin','operation.passage'
  )) OR
  (r.code = 'results_officer' AND p.code IN (
    'event.read','control.read_secret','registration.read','operation.correct_passage',
    'result.read','result.review','homologation.export','homologation.confirm','audit.read'
  )) OR
  (r.code = 'auditor' AND p.code IN (
    'event.read','registration.read','result.read','finance.read','audit.read'
  ))
)
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- Habilitação obrigatória de RLS e grants mínimos nas tabelas RBAC
ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_platform_admins ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.roles,
  public.permissions,
  public.organization_roles,
  public.role_permissions,
  public.organization_role_permissions,
  public.memberships,
  public.saas_platform_admins
TO authenticated;
REVOKE ALL ON
  public.roles,
  public.permissions,
  public.organization_roles,
  public.role_permissions,
  public.organization_role_permissions,
  public.memberships,
  public.saas_platform_admins
FROM anon;

-- ============================================================================
-- 3. Funções SECURITY DEFINER e triggers de consistência/isolamento
--    Todas as relações referenciadas já estão garantidas acima.
-- ============================================================================

CREATE OR REPLACE FUNCTION private.guard_membership_role_consistency()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_org_role_base_id UUID;
BEGIN
  IF NEW.organization_role_id IS NOT NULL THEN
    SELECT orl.role_id INTO v_org_role_base_id
    FROM public.organization_roles orl
    WHERE orl.id = NEW.organization_role_id
      AND orl.organization_id = NEW.organization_id;

    IF v_org_role_base_id IS NULL THEN
      RAISE EXCEPTION 'Papel organizacional inválido para esta organização.'
        USING ERRCODE = '23503';
    END IF;

    IF v_org_role_base_id IS DISTINCT FROM NEW.role_id THEN
      RAISE EXCEPTION 'Inconsistência RBAC: organization_role_id pertence a outro papel base.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_membership_role_consistency() FROM PUBLIC;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_memberships_updated_at'
      AND tgrelid = 'public.memberships'::regclass
  ) THEN
    CREATE TRIGGER trg_memberships_updated_at
      BEFORE UPDATE ON public.memberships
      FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_guard_membership_role_consistency'
      AND tgrelid = 'public.memberships'::regclass
  ) THEN
    CREATE TRIGGER trg_guard_membership_role_consistency
      BEFORE INSERT OR UPDATE ON public.memberships
      FOR EACH ROW EXECUTE FUNCTION private.guard_membership_role_consistency();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_saas_admins_updated_at'
      AND tgrelid = 'public.saas_platform_admins'::regclass
  ) THEN
    CREATE TRIGGER trg_saas_admins_updated_at
      BEFORE UPDATE ON public.saas_platform_admins
      FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION private.is_saas_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.saas_platform_admins spa
    WHERE spa.user_id = auth.uid()
      AND spa.is_active = TRUE
  );
$$;

REVOKE ALL ON FUNCTION private.is_saas_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_saas_admin() TO authenticated;

-- Organizações suspensas (authorization_status = 'suspended') também revogam acesso ativo
CREATE OR REPLACE FUNCTION private.is_org_member(p_organization_id UUID)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.memberships m
    JOIN public.organizations o ON o.id = m.organization_id
    WHERE m.organization_id = p_organization_id
      AND o.is_active = TRUE
      AND o.authorization_status <> 'suspended'
      AND m.user_id = auth.uid()
      AND m.status = 'active'
  );
$$;

REVOKE ALL ON FUNCTION private.is_org_member(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_org_member(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION private.has_org_permission(p_organization_id UUID, p_permission_code TEXT)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.memberships m
    JOIN public.organizations o ON o.id = m.organization_id
    LEFT JOIN public.organization_roles orl
      ON orl.id = m.organization_role_id
      AND orl.organization_id = m.organization_id
    WHERE m.organization_id = p_organization_id
      AND o.is_active = TRUE
      AND o.authorization_status <> 'suspended'
      AND m.user_id = auth.uid()
      AND m.status = 'active'
      AND (m.organization_role_id IS NULL OR orl.is_active = TRUE)
      AND (
        CASE
          WHEN m.organization_role_id IS NOT NULL AND EXISTS (
            SELECT 1
            FROM public.organization_role_permissions orp_chk
            WHERE orp_chk.organization_id = m.organization_id
              AND orp_chk.organization_role_id = m.organization_role_id
          ) THEN EXISTS (
            SELECT 1
            FROM public.organization_role_permissions orp
            JOIN public.permissions p ON p.id = orp.permission_id
            WHERE orp.organization_id = m.organization_id
              AND orp.organization_role_id = m.organization_role_id
              AND p.code = p_permission_code
          )
          ELSE EXISTS (
            SELECT 1
            FROM public.role_permissions rp
            JOIN public.permissions p ON p.id = rp.permission_id
            WHERE rp.role_id = COALESCE(orl.role_id, m.role_id)
              AND p.code = p_permission_code
          )
        END
      )
  );
$$;

REVOKE ALL ON FUNCTION private.has_org_permission(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.has_org_permission(UUID, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION private.guard_org_role_perm_self_escalation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_perm_code TEXT;
BEGIN
  IF auth.uid() IS NULL OR private.is_saas_admin() OR current_user IN ('postgres', 'supabase_admin') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.memberships m
    WHERE m.organization_id = COALESCE(NEW.organization_id, OLD.organization_id)
      AND m.user_id = auth.uid()
      AND m.status = 'active'
      AND m.organization_role_id = COALESCE(NEW.organization_role_id, OLD.organization_role_id)
  ) THEN
    RAISE EXCEPTION 'Não é permitido alterar as permissões do próprio papel organizacional ativo.'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT p.code INTO v_perm_code
    FROM public.permissions p
    WHERE p.id = NEW.permission_id;

    IF v_perm_code IS NOT NULL AND NOT private.has_org_permission(NEW.organization_id, v_perm_code) THEN
      RAISE EXCEPTION 'Não é permitido delegar permissão (%) que o próprio gestor não possui.', v_perm_code
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private.guard_org_role_perm_self_escalation() FROM PUBLIC;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_guard_org_role_perm_self_escalation'
      AND tgrelid = 'public.organization_role_permissions'::regclass
  ) THEN
    CREATE TRIGGER trg_guard_org_role_perm_self_escalation
      BEFORE INSERT OR UPDATE OR DELETE ON public.organization_role_permissions
      FOR EACH ROW EXECUTE FUNCTION private.guard_org_role_perm_self_escalation();
  END IF;
END
$$;

-- ============================================================================
-- 4. Governança, proteção anti-escalonamento e preservação do último superadmin
-- ============================================================================

CREATE OR REPLACE FUNCTION private.guard_saas_admin_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_other_active_count INTEGER;
  v_target_email TEXT;
BEGIN
  IF v_uid IS NOT NULL
     AND current_user NOT IN ('postgres', 'supabase_admin')
     AND NOT private.is_saas_admin() THEN
    RAISE EXCEPTION 'Acesso negado: apenas administradores globais ativos do SaaS podem gerenciar saas_platform_admins.'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.reason IS NULL OR char_length(trim(NEW.reason)) < 5 THEN
      RAISE EXCEPTION 'Justificativa obrigatória (mínimo 5 caracteres) para concessão ou revogação de administrador global.'
        USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'INSERT' AND v_uid IS NOT NULL THEN
      NEW.granted_by := v_uid;
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.is_active = TRUE AND NEW.is_active = FALSE THEN
    IF v_uid IS NOT NULL AND OLD.user_id = v_uid THEN
      RAISE EXCEPTION 'Não é permitido revogar o próprio acesso de administrador global ativo.'
        USING ERRCODE = '42501';
    END IF;

    SELECT lower(au.email) INTO v_target_email
    FROM auth.users au
    WHERE au.id = OLD.user_id;

    IF v_target_email = 'beaverstraining@gmail.com' THEN
      RAISE EXCEPTION 'Não é permitido revogar o administrador fundador principal (beaverstraining@gmail.com).'
        USING ERRCODE = '42501';
    END IF;

    SELECT count(*) INTO v_other_active_count
    FROM public.saas_platform_admins spa
    WHERE spa.is_active = TRUE
      AND spa.user_id <> OLD.user_id;

    IF v_other_active_count = 0 THEN
      RAISE EXCEPTION 'Não é permitido desativar o último administrador global ativo da plataforma.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Remoção física de saas_platform_admins é proibida; revogue com is_active = FALSE e justificativa.'
      USING ERRCODE = '42501';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private.guard_saas_admin_mutation() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_guard_saas_admin_mutation ON public.saas_platform_admins;
CREATE TRIGGER trg_guard_saas_admin_mutation
  BEFORE INSERT OR UPDATE OR DELETE ON public.saas_platform_admins
  FOR EACH ROW EXECUTE FUNCTION private.guard_saas_admin_mutation();

-- Garantir políticas RLS de base e gestão controlada de RBAC/superadmin de forma idempotente
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'roles' AND policyname = 'roles_select_auth'
  ) THEN
    CREATE POLICY roles_select_auth ON public.roles FOR SELECT TO authenticated USING (TRUE);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'permissions' AND policyname = 'permissions_select_auth'
  ) THEN
    CREATE POLICY permissions_select_auth ON public.permissions FOR SELECT TO authenticated USING (TRUE);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'role_permissions' AND policyname = 'role_permissions_select_auth'
  ) THEN
    CREATE POLICY role_permissions_select_auth ON public.role_permissions FOR SELECT TO authenticated USING (TRUE);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'organization_roles' AND policyname = 'org_roles_select_member'
  ) THEN
    CREATE POLICY org_roles_select_member ON public.organization_roles
      FOR SELECT TO authenticated
      USING (private.is_org_member(organization_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'organization_roles' AND policyname = 'org_roles_manage'
  ) THEN
    CREATE POLICY org_roles_manage ON public.organization_roles
      FOR ALL TO authenticated
      USING (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin())
      WITH CHECK (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'organization_role_permissions' AND policyname = 'org_role_perms_select'
  ) THEN
    CREATE POLICY org_role_perms_select ON public.organization_role_permissions
      FOR SELECT TO authenticated
      USING (private.is_org_member(organization_id) OR private.is_saas_admin());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'organization_role_permissions' AND policyname = 'org_role_perms_manage'
  ) THEN
    CREATE POLICY org_role_perms_manage ON public.organization_role_permissions
      FOR ALL TO authenticated
      USING (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin())
      WITH CHECK (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'saas_platform_admins' AND policyname = 'saas_admins_select_self'
  ) THEN
    CREATE POLICY saas_admins_select_self ON public.saas_platform_admins
      FOR SELECT TO authenticated
      USING (user_id = auth.uid() OR private.is_saas_admin());
  END IF;
END
$$;

DROP POLICY IF EXISTS saas_admins_insert_superadmin ON public.saas_platform_admins;
CREATE POLICY saas_admins_insert_superadmin ON public.saas_platform_admins
  FOR INSERT TO authenticated
  WITH CHECK (private.is_saas_admin());

DROP POLICY IF EXISTS saas_admins_update_superadmin ON public.saas_platform_admins;
CREATE POLICY saas_admins_update_superadmin ON public.saas_platform_admins
  FOR UPDATE TO authenticated
  USING (private.is_saas_admin())
  WITH CHECK (private.is_saas_admin());

-- ============================================================================
-- 5. Atribuição idempotente do administrador global fundador (beaverstraining@gmail.com)
--    Não cria contas fictícias nem altera auth.users.
-- ============================================================================

DO $$
DECLARE
  v_founder_id UUID;
BEGIN
  IF to_regclass('auth.users') IS NULL THEN
    RAISE NOTICE 'Tabela auth.users indisponível neste contexto; atribuição de superadmin fundador ignorada.';
    RETURN;
  END IF;

  SELECT au.id INTO v_founder_id
  FROM auth.users au
  WHERE lower(au.email) = 'beaverstraining@gmail.com'
  ORDER BY au.created_at ASC
  LIMIT 1;

  IF v_founder_id IS NOT NULL THEN
    INSERT INTO public.saas_platform_admins (user_id, is_active, granted_by, reason)
    VALUES (
      v_founder_id,
      TRUE,
      v_founder_id,
      'Administrador fundador e gestor global do RotaBrevet SaaS'
    )
    ON CONFLICT (user_id) DO UPDATE
      SET is_active = TRUE,
          reason = EXCLUDED.reason,
          updated_at = timezone('utc', now())
      WHERE public.saas_platform_admins.is_active IS DISTINCT FROM TRUE
         OR public.saas_platform_admins.reason IS DISTINCT FROM EXCLUDED.reason;

    IF to_regclass('public.audit_logs') IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM public.audit_logs al
      WHERE al.action = 'SAAS_SUPERADMIN_BOOTSTRAP'
        AND al.entity_type = 'saas_platform_admin'
        AND al.entity_id = v_founder_id::text
    ) THEN
      INSERT INTO public.audit_logs (
        organization_id,
        actor_user_id,
        actor_name,
        actor_role,
        action,
        entity_type,
        entity_id,
        device_id_label,
        reason,
        after_summary
      ) VALUES (
        NULL,
        v_founder_id,
        'beaverstraining@gmail.com',
        'saas_admin',
        'SAAS_SUPERADMIN_BOOTSTRAP',
        'saas_platform_admin',
        v_founder_id::text,
        'MIGRATION-20261218000100',
        'Administrador fundador e gestor global do RotaBrevet SaaS',
        jsonb_build_object('email', 'beaverstraining@gmail.com', 'is_active', TRUE)
      );
    END IF;

    RAISE NOTICE 'Superadmin global atribuído com sucesso para beaverstraining@gmail.com (user_id=%).', v_founder_id;
  ELSE
    RAISE NOTICE 'Conta beaverstraining@gmail.com ainda não cadastrada em auth.users. Após criar e confirmar a conta via Supabase Auth, execute scripts/grant-superadmin.ts ou promova via SQL controlado.';
  END IF;
END
$$;

-- 6. Recarregar schema cache do PostgREST após reconciliação de tabelas/FKs/políticas/funções
NOTIFY pgrst, 'reload schema';
