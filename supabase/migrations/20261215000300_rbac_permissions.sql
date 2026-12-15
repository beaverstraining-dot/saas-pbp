-- ============================================================================
-- Migration: 20261215000300_rbac_permissions.sql
-- Objetivo: Sistema RBAC multi-tenant com papéis, permissões granulares,
--           papéis customizáveis por organização (organization_roles) e memberships.
--           Inclui funções SECURITY DEFINER seguras para uso nas políticas RLS.
-- ============================================================================

-- Catálogo de papéis base da plataforma
CREATE TABLE public.roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z_]+$'),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  is_system_role BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

-- Catálogo de permissões granulares
CREATE TABLE public.permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_.]+$'),
  domain TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

-- Papéis habilitados/customizados no contexto de uma organização
CREATE TABLE public.organization_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  role_id UUID NOT NULL REFERENCES public.roles(id) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (organization_id, role_id),
  UNIQUE (organization_id, id)
);

CREATE INDEX idx_org_roles_org ON public.organization_roles (organization_id);

-- Matriz padrão de permissões por papel base da plataforma
CREATE TABLE public.role_permissions (
  role_id UUID NOT NULL REFERENCES public.roles(id) ON DELETE CASCADE,
  permission_id UUID NOT NULL REFERENCES public.permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE INDEX idx_role_permissions_role ON public.role_permissions (role_id);

-- Permissões customizadas por papel dentro de uma organização específica (sobrepõe role_permissions quando cadastrada)
CREATE TABLE public.organization_role_permissions (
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

CREATE INDEX idx_org_role_permissions_role ON public.organization_role_permissions (organization_id, organization_role_id);

-- Vínculos de acesso (memberships) entre usuário Supabase Auth e organização
CREATE TABLE public.memberships (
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

CREATE INDEX idx_memberships_user_active ON public.memberships (user_id, organization_id) WHERE status = 'active';
CREATE INDEX idx_memberships_org ON public.memberships (organization_id, status);

CREATE TRIGGER trg_memberships_updated_at
  BEFORE UPDATE ON public.memberships
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- Garante consistência entre memberships.role_id e organization_roles.role_id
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

CREATE TRIGGER trg_guard_membership_role_consistency
  BEFORE INSERT OR UPDATE ON public.memberships
  FOR EACH ROW EXECUTE FUNCTION private.guard_membership_role_consistency();

-- Seed mínimo e idempotente dos papéis e permissões previstos na Seção 2 da especificação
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

-- Mapeamento de permissões por papel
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

-- ============================================================================
-- Funções SECURITY DEFINER para verificação estrita de tenant e RBAC via auth.uid()
-- Nunca confiam em headers HTTP (x-tenant-id, x-actor-role) ou current_setting.
-- ============================================================================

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

-- Evita que usuário sem organization_role_permissions altere permissões do próprio papel ativo para escalar privilégio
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

CREATE TRIGGER trg_guard_org_role_perm_self_escalation
  BEFORE INSERT OR UPDATE OR DELETE ON public.organization_role_permissions
  FOR EACH ROW EXECUTE FUNCTION private.guard_org_role_perm_self_escalation();

CREATE OR REPLACE FUNCTION private.current_user_rider_ids()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT ral.rider_id
  FROM public.rider_auth_links ral
  WHERE ral.user_id = auth.uid();
$$;

REVOKE ALL ON FUNCTION private.current_user_rider_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_user_rider_ids() TO authenticated;

-- Verifica se auth.uid() pode vincular-se ao perfil de ciclista (e-mail verificado idêntico e sem vínculo anterior)
CREATE OR REPLACE FUNCTION private.can_self_link_rider(p_rider_id UUID)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM auth.users au
    JOIN public.riders r ON r.id = p_rider_id
    WHERE au.id = auth.uid()
      AND au.email IS NOT NULL
      AND au.email_confirmed_at IS NOT NULL
      AND lower(au.email) = lower(r.email)
      AND NOT EXISTS (
        SELECT 1 FROM public.rider_auth_links ral
        WHERE ral.rider_id = p_rider_id
          AND ral.user_id <> auth.uid()
      )
  );
$$;

REVOKE ALL ON FUNCTION private.can_self_link_rider(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.can_self_link_rider(UUID) TO authenticated;

-- Verifica se auth.uid() pode cadastrar perfil inicial de ciclista (próprio e-mail ou equipe com registration.write)
CREATE OR REPLACE FUNCTION private.can_insert_rider_profile(p_email TEXT)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    EXISTS (
      SELECT 1
      FROM auth.users au
      WHERE au.id = auth.uid()
        AND au.email IS NOT NULL
        AND lower(au.email) = lower(p_email)
        AND NOT EXISTS (
          SELECT 1 FROM public.rider_auth_links ral WHERE ral.user_id = auth.uid()
        )
    )
    OR EXISTS (
      SELECT 1
      FROM public.memberships m
      WHERE m.user_id = auth.uid()
        AND m.status = 'active'
        AND private.has_org_permission(m.organization_id, 'registration.write')
    );
$$;

REVOKE ALL ON FUNCTION private.can_insert_rider_profile(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.can_insert_rider_profile(TEXT) TO authenticated;

-- RPC segura para reivindicação de perfil de ciclista com token ou e-mail confirmado
CREATE OR REPLACE FUNCTION public.claim_rider_profile(p_rider_id UUID, p_claim_token TEXT DEFAULT NULL)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_token_hash TEXT;
  v_token_id UUID;
  v_link_id UUID;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Autenticação obrigatória para vincular perfil de ciclista.'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (SELECT 1 FROM public.rider_auth_links ral WHERE ral.user_id = v_uid AND ral.rider_id <> p_rider_id) THEN
    RAISE EXCEPTION 'Esta conta já está vinculada a outro perfil de ciclista.'
      USING ERRCODE = '23505';
  END IF;

  IF EXISTS (SELECT 1 FROM public.rider_auth_links ral WHERE ral.rider_id = p_rider_id AND ral.user_id <> v_uid) THEN
    RAISE EXCEPTION 'Este perfil de ciclista já pertence a outra conta autenticada.'
      USING ERRCODE = '42501';
  END IF;

  IF private.can_self_link_rider(p_rider_id) THEN
    INSERT INTO public.rider_auth_links (rider_id, user_id, verified_at)
    VALUES (p_rider_id, v_uid, timezone('utc', now()))
    ON CONFLICT (rider_id, user_id) DO UPDATE SET verified_at = EXCLUDED.verified_at
    RETURNING id INTO v_link_id;
    RETURN v_link_id;
  END IF;

  IF p_claim_token IS NOT NULL AND char_length(trim(p_claim_token)) >= 8 THEN
    v_token_hash := encode(extensions.digest(trim(p_claim_token), 'sha256'), 'hex');
    SELECT rct.id INTO v_token_id
    FROM public.rider_claim_tokens rct
    WHERE rct.rider_id = p_rider_id
      AND rct.token_hash = v_token_hash
      AND rct.claimed_at IS NULL
      AND rct.expires_at > timezone('utc', now())
    FOR UPDATE;

    IF v_token_id IS NOT NULL THEN
      UPDATE public.rider_claim_tokens
      SET claimed_by_user_id = v_uid,
          claimed_at = timezone('utc', now())
      WHERE id = v_token_id;

      INSERT INTO public.rider_auth_links (rider_id, user_id, verified_at)
      VALUES (p_rider_id, v_uid, timezone('utc', now()))
      ON CONFLICT (rider_id, user_id) DO UPDATE SET verified_at = EXCLUDED.verified_at
      RETURNING id INTO v_link_id;
      RETURN v_link_id;
    END IF;
  END IF;

  RAISE EXCEPTION 'Vinculação negada: e-mail confirmado não corresponde ao ciclista e nenhum token válido foi informado.'
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.claim_rider_profile(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_rider_profile(UUID, TEXT) TO authenticated;

-- Funções BEFORE INSERT seguras (sem serialização JSONB em tabelas com PostGIS) para impedir falsificação de ator
CREATE OR REPLACE FUNCTION private.enforce_created_by_uid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.created_by IS NOT NULL AND NEW.created_by IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Identidade operacional (created_by) não corresponde à sessão autenticada.'
      USING ERRCODE = '42501';
  END IF;
  NEW.created_by := v_uid;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_uploaded_by_uid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.uploaded_by_user_id IS NOT NULL AND NEW.uploaded_by_user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Identidade operacional (uploaded_by_user_id) não corresponde à sessão autenticada.'
      USING ERRCODE = '42501';
  END IF;
  NEW.uploaded_by_user_id := v_uid;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_operator_uid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.operator_user_id IS NOT NULL AND NEW.operator_user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Identidade operacional (operator_user_id) não corresponde à sessão autenticada.'
      USING ERRCODE = '42501';
  END IF;
  NEW.operator_user_id := v_uid;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_recorded_by_uid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.recorded_by_user_id IS NOT NULL AND NEW.recorded_by_user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Identidade operacional (recorded_by_user_id) não corresponde à sessão autenticada.'
      USING ERRCODE = '42501';
  END IF;
  NEW.recorded_by_user_id := v_uid;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_corrected_by_uid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.corrected_by_user_id IS NOT NULL AND NEW.corrected_by_user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Identidade operacional (corrected_by_user_id) não corresponde à sessão autenticada.'
      USING ERRCODE = '42501';
  END IF;
  NEW.corrected_by_user_id := v_uid;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_reviewed_by_uid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.reviewed_by_user_id IS NOT NULL AND NEW.reviewed_by_user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Identidade operacional (reviewed_by_user_id) não corresponde à sessão autenticada.'
      USING ERRCODE = '42501';
  END IF;
  NEW.reviewed_by_user_id := v_uid;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_exported_by_uid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.exported_by_user_id IS NOT NULL AND NEW.exported_by_user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Identidade operacional (exported_by_user_id) não corresponde à sessão autenticada.'
      USING ERRCODE = '42501';
  END IF;
  NEW.exported_by_user_id := v_uid;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_actor_log_uid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.actor_user_id IS NOT NULL AND NEW.actor_user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Identidade operacional (actor_user_id) não corresponde à sessão autenticada.'
      USING ERRCODE = '42501';
  END IF;
  NEW.actor_user_id := v_uid;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.enforce_submitted_by_uid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.submitted_by_user_id IS NOT NULL AND NEW.submitted_by_user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Identidade operacional (submitted_by_user_id) não corresponde à sessão autenticada.'
      USING ERRCODE = '42501';
  END IF;
  NEW.submitted_by_user_id := v_uid;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_created_by_uid() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.enforce_uploaded_by_uid() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.enforce_operator_uid() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.enforce_recorded_by_uid() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.enforce_corrected_by_uid() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.enforce_reviewed_by_uid() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.enforce_exported_by_uid() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.enforce_actor_log_uid() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.enforce_submitted_by_uid() FROM PUBLIC;
