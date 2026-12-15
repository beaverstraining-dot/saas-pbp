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

-- Matriz de permissões por papel (global ou vinculada ao papel organizacional)
CREATE TABLE public.role_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role_id UUID NOT NULL REFERENCES public.roles(id) ON DELETE CASCADE,
  permission_id UUID NOT NULL REFERENCES public.permissions(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (role_id, permission_id)
);

CREATE INDEX idx_role_permissions_role ON public.role_permissions (role_id);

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
    WHERE m.organization_id = p_organization_id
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
    JOIN public.role_permissions rp ON rp.role_id = m.role_id
    JOIN public.permissions p ON p.id = rp.permission_id
    WHERE m.organization_id = p_organization_id
      AND m.user_id = auth.uid()
      AND m.status = 'active'
      AND p.code = p_permission_code
  );
$$;

REVOKE ALL ON FUNCTION private.has_org_permission(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.has_org_permission(UUID, TEXT) TO authenticated;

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
