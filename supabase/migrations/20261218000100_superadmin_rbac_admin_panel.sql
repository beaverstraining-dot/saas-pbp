-- ============================================================================
-- Migration: 20261218000100_superadmin_rbac_admin_panel.sql
-- Projeto: RotaBrevet (SaaS Gestão de Brevets e Eventos Ciclísticos)
-- Objetivo (Etapa 1 - Identidade, RBAC e Superadmin Global):
--   1. Reforçar isolamento para organizações suspensas em is_org_member e has_org_permission.
--   2. Proteger public.saas_platform_admins contra auto-promoção e remoção do último superadmin.
--   3. Conceder de forma idempotente o papel de administrador global fundador para
--      beaverstraining@gmail.com caso já exista em auth.users (sem criar contas fictícias).
--   4. Solicitar recarregamento do cache de schema do PostgREST.
-- ============================================================================

-- 1. Organizações suspensas (authorization_status = 'suspended') também revogam acesso ativo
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

-- 2. Governança, proteção anti-escalonamento e preservação do último superadmin em saas_platform_admins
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

-- Políticas RLS explícitas para gestão controlada por administradores globais ativos
DROP POLICY IF EXISTS saas_admins_insert_superadmin ON public.saas_platform_admins;
CREATE POLICY saas_admins_insert_superadmin ON public.saas_platform_admins
  FOR INSERT TO authenticated
  WITH CHECK (private.is_saas_admin());

DROP POLICY IF EXISTS saas_admins_update_superadmin ON public.saas_platform_admins;
CREATE POLICY saas_admins_update_superadmin ON public.saas_platform_admins
  FOR UPDATE TO authenticated
  USING (private.is_saas_admin())
  WITH CHECK (private.is_saas_admin());

-- 3. Atribuição idempotente do administrador global fundador (beaverstraining@gmail.com)
--    Não cria contas fictícias nem altera auth.users. Caso a conta já exista em auth.users,
--    promove com segurança; caso contrário, registra aviso orientando cadastro/confirmação.
DO $$
DECLARE
  v_founder_id UUID;
BEGIN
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
          updated_at = timezone('utc', now());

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

    RAISE NOTICE 'Superadmin global atribuído com sucesso para beaverstraining@gmail.com (user_id=%).', v_founder_id;
  ELSE
    RAISE NOTICE 'Conta beaverstraining@gmail.com ainda não cadastrada em auth.users. Após criar e confirmar a conta via Supabase Auth, execute scripts/grant-superadmin.ts ou promova via SQL controlado.';
  END IF;
END
$$;

-- 4. Recarregar schema cache do PostgREST após alterações de políticas/funções
NOTIFY pgrst, 'reload schema';
