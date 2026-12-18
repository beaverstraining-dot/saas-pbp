-- ============================================================================
-- Migration: 20261218000200_fix_memberships_privileges_and_rls.sql
-- Projeto: RotaBrevet (SaaS Gestão de Brevets e Eventos Ciclísticos)
-- Objetivo:
--   1. Corrigir definitivamente "permission denied for table memberships" garantindo
--      USAGE em public/private e privilégios SQL mínimos para authenticated e service_role,
--      mantendo anon completamente bloqueado.
--   2. Reconciliar RLS em public.memberships sem recursão (política direta para o próprio
--      usuário via auth.uid() + política administrativa via funções SECURITY DEFINER).
--   3. Garantir privilégios EXECUTE seguros (search_path = '') nas funções privadas de RBAC.
--   4. Validar superadmin fundador (beaverstraining@gmail.com) exclusivamente pelo UUID
--      real em auth.users com e-mail confirmado (email_confirmed_at IS NOT NULL).
--   5. 100% idempotente e segura para reexecução sem alterar ou apagar dados existentes.
-- ============================================================================

-- ============================================================================
-- 1. Verificação e criação/reconciliação segura de schemas e tabelas RBAC
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON SCHEMA private FROM anon;
  END IF;
  REVOKE ALL ON SCHEMA private FROM PUBLIC;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT USAGE ON SCHEMA public TO authenticated;
    GRANT USAGE ON SCHEMA private TO authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA public TO service_role;
    GRANT USAGE ON SCHEMA private TO service_role;
  END IF;
END
$$;

-- Garantir existência mínima de tabelas RBAC caso alguma migration anterior não tenha sido aplicada integralmente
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

CREATE TABLE IF NOT EXISTS public.role_permissions (
  role_id UUID NOT NULL REFERENCES public.roles(id) ON DELETE CASCADE,
  permission_id UUID NOT NULL REFERENCES public.permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS public.saas_platform_admins (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  granted_by UUID REFERENCES auth.users(id),
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

DO $$
BEGIN
  IF to_regclass('public.organizations') IS NOT NULL THEN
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
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_memberships_user_active
  ON public.memberships (user_id, organization_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memberships_org
  ON public.memberships (organization_id, status);

-- ============================================================================
-- 2. Privilégios SQL explícitos em schema/tabelas/sequências (sem liberar anon)
-- ============================================================================

DO $$
DECLARE
  v_tbl TEXT;
  v_rbac_tables TEXT[] := ARRAY[
    'organizations',
    'memberships',
    'roles',
    'permissions',
    'role_permissions',
    'organization_roles',
    'organization_role_permissions',
    'saas_platform_admins',
    'rider_auth_links'
  ];
BEGIN
  -- Revoga qualquer acesso anônimo ou público herdado
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
  END IF;

  FOREACH v_tbl IN ARRAY v_rbac_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_tbl);
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', v_tbl);
      END IF;
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
    END IF;
  END LOOP;

  -- authenticated recebe privilégios SQL estritamente mediados pelas políticas RLS
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

    IF to_regclass('public.memberships') IS NOT NULL THEN
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.memberships TO authenticated;
    END IF;
    IF to_regclass('public.roles') IS NOT NULL THEN
      REVOKE INSERT, UPDATE, DELETE ON TABLE public.roles FROM authenticated;
      GRANT SELECT ON TABLE public.roles TO authenticated;
    END IF;
    IF to_regclass('public.permissions') IS NOT NULL THEN
      REVOKE INSERT, UPDATE, DELETE ON TABLE public.permissions FROM authenticated;
      GRANT SELECT ON TABLE public.permissions TO authenticated;
    END IF;
    IF to_regclass('public.role_permissions') IS NOT NULL THEN
      REVOKE INSERT, UPDATE, DELETE ON TABLE public.role_permissions FROM authenticated;
      GRANT SELECT ON TABLE public.role_permissions TO authenticated;
    END IF;
    IF to_regclass('public.saas_platform_admins') IS NOT NULL THEN
      REVOKE DELETE ON TABLE public.saas_platform_admins FROM authenticated;
      GRANT SELECT, INSERT, UPDATE ON TABLE public.saas_platform_admins TO authenticated;
    END IF;
  END IF;

  -- service_role recebe privilégios administrativos para operações exclusivas de backend
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
  END IF;
END
$$;

-- ============================================================================
-- 3. Funções SECURITY DEFINER sem recursão de RLS e com search_path fixo
-- ============================================================================

DO $$
BEGIN
  IF to_regclass('public.saas_platform_admins') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION private.is_saas_admin()
      RETURNS boolean
      LANGUAGE sql
      STABLE
      SECURITY DEFINER
      SET search_path = ''
      AS $body$
        SELECT EXISTS (
          SELECT 1
          FROM public.saas_platform_admins spa
          WHERE spa.user_id = auth.uid()
            AND spa.is_active = TRUE
        );
      $body$;
    $fn$;
  END IF;

  IF to_regclass('public.memberships') IS NOT NULL
     AND to_regclass('public.organizations') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION private.is_org_member(p_organization_id UUID)
      RETURNS boolean
      LANGUAGE sql
      STABLE
      SECURITY DEFINER
      SET search_path = ''
      AS $body$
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
      $body$;
    $fn$;
  END IF;

  IF to_regclass('public.memberships') IS NOT NULL
     AND to_regclass('public.organizations') IS NOT NULL
     AND to_regclass('public.organization_roles') IS NOT NULL
     AND to_regclass('public.organization_role_permissions') IS NOT NULL
     AND to_regclass('public.role_permissions') IS NOT NULL
     AND to_regclass('public.permissions') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION private.has_org_permission(p_organization_id UUID, p_permission_code TEXT)
      RETURNS boolean
      LANGUAGE sql
      STABLE
      SECURITY DEFINER
      SET search_path = ''
      AS $body$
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
      $body$;
    $fn$;
  END IF;
END
$$;

DO $$
BEGIN
  REVOKE ALL ON FUNCTION private.is_saas_admin() FROM PUBLIC;
  REVOKE ALL ON FUNCTION private.is_org_member(UUID) FROM PUBLIC;
  REVOKE ALL ON FUNCTION private.has_org_permission(UUID, TEXT) FROM PUBLIC;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION private.is_saas_admin() FROM anon;
    REVOKE ALL ON FUNCTION private.is_org_member(UUID) FROM anon;
    REVOKE ALL ON FUNCTION private.has_org_permission(UUID, TEXT) FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION private.is_saas_admin() TO authenticated;
    GRANT EXECUTE ON FUNCTION private.is_org_member(UUID) TO authenticated;
    GRANT EXECUTE ON FUNCTION private.has_org_permission(UUID, TEXT) TO authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION private.is_saas_admin() TO service_role;
    GRANT EXECUTE ON FUNCTION private.is_org_member(UUID) TO service_role;
    GRANT EXECUTE ON FUNCTION private.has_org_permission(UUID, TEXT) TO service_role;
  END IF;
END
$$;

-- ============================================================================
-- 4. Políticas RLS não recursivas para public.memberships e catálogos RBAC
-- ============================================================================

DO $$
BEGIN
  IF to_regclass('public.memberships') IS NOT NULL THEN
    ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;

    -- Política direta sem recursão: qualquer usuário autenticado lê SOMENTE seus próprios vínculos
    DROP POLICY IF EXISTS memberships_select ON public.memberships;
    DROP POLICY IF EXISTS memberships_select_own ON public.memberships;
    CREATE POLICY memberships_select_own ON public.memberships
      FOR SELECT TO authenticated
      USING (user_id = auth.uid());

    -- Política administrativa separada via SECURITY DEFINER: gestor com org.manage_members ou Superadmin
    DROP POLICY IF EXISTS memberships_select_admin ON public.memberships;
    CREATE POLICY memberships_select_admin ON public.memberships
      FOR SELECT TO authenticated
      USING (
        private.has_org_permission(organization_id, 'org.manage_members')
        OR private.is_saas_admin()
      );

    DROP POLICY IF EXISTS memberships_insert ON public.memberships;
    CREATE POLICY memberships_insert ON public.memberships
      FOR INSERT TO authenticated
      WITH CHECK (
        (private.has_org_permission(organization_id, 'org.manage_members') AND user_id <> auth.uid())
        OR private.is_saas_admin()
      );

    DROP POLICY IF EXISTS memberships_update ON public.memberships;
    CREATE POLICY memberships_update ON public.memberships
      FOR UPDATE TO authenticated
      USING (
        private.has_org_permission(organization_id, 'org.manage_members')
        OR private.is_saas_admin()
      )
      WITH CHECK (
        (private.has_org_permission(organization_id, 'org.manage_members') AND user_id <> auth.uid())
        OR private.is_saas_admin()
      );

    DROP POLICY IF EXISTS memberships_delete ON public.memberships;
    CREATE POLICY memberships_delete ON public.memberships
      FOR DELETE TO authenticated
      USING (
        private.has_org_permission(organization_id, 'org.manage_members')
        OR private.is_saas_admin()
      );
  END IF;

  IF to_regclass('public.organization_roles') IS NOT NULL THEN
    ALTER TABLE public.organization_roles ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS org_roles_select_member ON public.organization_roles;
    CREATE POLICY org_roles_select_member ON public.organization_roles
      FOR SELECT TO authenticated
      USING (
        private.is_org_member(organization_id)
        OR private.is_saas_admin()
      );

    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'organization_roles' AND policyname = 'org_roles_manage'
    ) THEN
      CREATE POLICY org_roles_manage ON public.organization_roles
        FOR ALL TO authenticated
        USING (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin())
        WITH CHECK (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin());
    END IF;
  END IF;

  IF to_regclass('public.organization_role_permissions') IS NOT NULL THEN
    ALTER TABLE public.organization_role_permissions ENABLE ROW LEVEL SECURITY;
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
  END IF;

  IF to_regclass('public.roles') IS NOT NULL THEN
    ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'roles' AND policyname = 'roles_select_auth'
    ) THEN
      CREATE POLICY roles_select_auth ON public.roles FOR SELECT TO authenticated USING (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.permissions') IS NOT NULL THEN
    ALTER TABLE public.permissions ENABLE ROW LEVEL SECURITY;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'permissions' AND policyname = 'permissions_select_auth'
    ) THEN
      CREATE POLICY permissions_select_auth ON public.permissions FOR SELECT TO authenticated USING (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.role_permissions') IS NOT NULL THEN
    ALTER TABLE public.role_permissions ENABLE ROW LEVEL SECURITY;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'role_permissions' AND policyname = 'role_permissions_select_auth'
    ) THEN
      CREATE POLICY role_permissions_select_auth ON public.role_permissions FOR SELECT TO authenticated USING (TRUE);
    END IF;
  END IF;

  IF to_regclass('public.saas_platform_admins') IS NOT NULL THEN
    ALTER TABLE public.saas_platform_admins ENABLE ROW LEVEL SECURITY;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'saas_platform_admins' AND policyname = 'saas_admins_select_self'
    ) THEN
      CREATE POLICY saas_admins_select_self ON public.saas_platform_admins
        FOR SELECT TO authenticated
        USING (user_id = auth.uid() OR private.is_saas_admin());
    END IF;
  END IF;

  IF to_regclass('public.rider_auth_links') IS NOT NULL THEN
    ALTER TABLE public.rider_auth_links ENABLE ROW LEVEL SECURITY;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'rider_auth_links' AND policyname = 'rider_auth_links_select_self'
    ) THEN
      CREATE POLICY rider_auth_links_select_self ON public.rider_auth_links
        FOR SELECT TO authenticated
        USING (user_id = auth.uid());
    END IF;
  END IF;
END
$$;

-- ============================================================================
-- 5. Bootstrap estrito do superadmin fundador via UUID confirmado em auth.users
--    Nunca atribui privilégio a conta sem email_confirmed_at verificado.
-- ============================================================================

DO $$
DECLARE
  v_founder_id UUID;
BEGIN
  IF to_regclass('auth.users') IS NULL OR to_regclass('public.saas_platform_admins') IS NULL THEN
    RETURN;
  END IF;

  SELECT au.id INTO v_founder_id
  FROM auth.users au
  WHERE lower(au.email) = 'beaverstraining@gmail.com'
    AND au.email_confirmed_at IS NOT NULL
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
        'MIGRATION-20261218000200',
        'Administrador fundador e gestor global do RotaBrevet SaaS',
        jsonb_build_object('user_id', v_founder_id, 'email_confirmed', TRUE, 'is_active', TRUE)
      );
    END IF;
  ELSE
    RAISE NOTICE 'Nenhuma conta confirmada encontrada para beaverstraining@gmail.com (email_confirmed_at IS NOT NULL). Nenhuma atribuição aplicada.';
  END IF;
END
$$;

-- 6. Recarregar schema cache e privilégios no PostgREST
NOTIFY pgrst, 'reload schema';
