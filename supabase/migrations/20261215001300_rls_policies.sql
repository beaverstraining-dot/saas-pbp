-- ============================================================================
-- Migration: 20261215001300_rls_policies.sql
-- Objetivo: Habilitar Row Level Security (RLS) em TODAS as tabelas do schema public,
--           proteger PII/LGPD (contatos de emergência), ocultar controles secretos,
--           impedir auto-escalonamento de privilégios e garantir isolamento estrito
--           via auth.uid() + memberships + role_permissions.
-- ============================================================================

-- Habilitação obrigatória de RLS em todas as tabelas
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.riders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_emergency_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_auth_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_claim_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_riders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rule_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rule_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rule_parameters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.route_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.controls ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.control_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.control_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.registrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.registration_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.checkins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.start_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.passage_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.passage_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.abandonments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.result_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.result_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.homologation_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.homologation_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qualification_editions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qualification_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_qualifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qualification_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.financial_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.financial_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_items ENABLE ROW LEVEL SECURITY;

-- Privilégios base controlados por RLS (authenticated exige políticas; anon sem acesso direto)
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;

-- ============================================================================
-- 1. Organizações, Papéis e Memberships (Anti-escalonamento de privilégios)
-- ============================================================================

-- Membros ativos veem sua organização; usuários autenticados veem organizações ativas com eventos publicados
CREATE POLICY org_select_member_or_public ON public.organizations
  FOR SELECT TO authenticated
  USING (
    private.is_org_member(id)
    OR private.is_saas_admin()
    OR (is_active = TRUE AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.organization_id = organizations.id AND e.status IN ('published', 'in_operation', 'closed')
    ))
  );

CREATE POLICY org_insert_saas_admin ON public.organizations
  FOR INSERT TO authenticated
  WITH CHECK (private.is_saas_admin());

CREATE POLICY org_update_admin ON public.organizations
  FOR UPDATE TO authenticated
  USING (private.has_org_permission(id, 'org.manage_settings') OR private.is_saas_admin())
  WITH CHECK (
    -- Somente SaaS admin pode alterar atributos de autorização BRM (allow_brm / authorization_status)
    private.is_saas_admin()
    OR private.has_org_permission(id, 'org.manage_settings')
  );

-- Impede que admin da organização conceda autorização BRM a si mesmo via UPDATE
CREATE OR REPLACE FUNCTION private.guard_org_brm_authorization_escalation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (NEW.allow_brm IS DISTINCT FROM OLD.allow_brm
      OR NEW.authorization_status IS DISTINCT FROM OLD.authorization_status
      OR NEW.acp_code IS DISTINCT FROM OLD.acp_code)
     AND NOT private.is_saas_admin()
     AND current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'Somente governança da plataforma pode alterar autorização BRM e código ACP.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_org_brm_authorization_escalation() FROM PUBLIC;

CREATE TRIGGER trg_guard_org_brm_escalation
  BEFORE UPDATE ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION private.guard_org_brm_authorization_escalation();

-- Catálogos RBAC somente leitura para autenticados; alteração apenas SaaS Admin
CREATE POLICY roles_select_auth ON public.roles FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY permissions_select_auth ON public.permissions FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY role_permissions_select_auth ON public.role_permissions FOR SELECT TO authenticated USING (TRUE);

CREATE POLICY org_roles_select_member ON public.organization_roles
  FOR SELECT TO authenticated
  USING (private.is_org_member(organization_id));

CREATE POLICY org_roles_manage ON public.organization_roles
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin())
  WITH CHECK (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin());

CREATE POLICY org_role_perms_select ON public.organization_role_permissions
  FOR SELECT TO authenticated
  USING (private.is_org_member(organization_id) OR private.is_saas_admin());

CREATE POLICY org_role_perms_manage ON public.organization_role_permissions
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin())
  WITH CHECK (private.has_org_permission(organization_id, 'org.manage_members') OR private.is_saas_admin());

-- Memberships: usuário vê seu próprio vínculo ou membros da org se tiver org.manage_members
CREATE POLICY memberships_select ON public.memberships
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR private.has_org_permission(organization_id, 'org.manage_members')
    OR private.is_saas_admin()
  );

-- Inserção/edição/remoção de membership exige org.manage_members na org ou SaaS admin; usuário NUNCA pode auto-promover
CREATE POLICY memberships_insert ON public.memberships
  FOR INSERT TO authenticated
  WITH CHECK (
    (private.has_org_permission(organization_id, 'org.manage_members') AND user_id <> auth.uid())
    OR private.is_saas_admin()
  );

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

CREATE POLICY memberships_delete ON public.memberships
  FOR DELETE TO authenticated
  USING (
    private.has_org_permission(organization_id, 'org.manage_members')
    OR private.is_saas_admin()
  );

-- saas_platform_admins: apenas leitura do próprio registro; nenhum usuário comum pode inserir/alterar
CREATE POLICY saas_admins_select_self ON public.saas_platform_admins
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR private.is_saas_admin());

-- ============================================================================
-- 2. Ciclistas e Contatos de Emergência (LGPD)
-- ============================================================================

CREATE POLICY riders_select ON public.riders
  FOR SELECT TO authenticated
  USING (
    id IN (SELECT private.current_user_rider_ids())
    OR EXISTS (
      SELECT 1 FROM public.registrations reg
      WHERE reg.rider_id = riders.id
        AND private.has_org_permission(reg.organization_id, 'registration.read')
    )
    OR EXISTS (
      SELECT 1 FROM public.organization_riders org_r
      WHERE org_r.rider_id = riders.id
        AND private.has_org_permission(org_r.organization_id, 'registration.read')
    )
  );

CREATE POLICY riders_insert_self_or_staff ON public.riders
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.can_insert_rider_profile(email)
  );

CREATE POLICY riders_update_self ON public.riders
  FOR UPDATE TO authenticated
  USING (id IN (SELECT private.current_user_rider_ids()))
  WITH CHECK (id IN (SELECT private.current_user_rider_ids()));

CREATE POLICY rider_auth_links_select_self ON public.rider_auth_links
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

CREATE POLICY rider_auth_links_insert_self ON public.rider_auth_links
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND private.can_self_link_rider(rider_id)
  );

CREATE POLICY rider_claim_tokens_select ON public.rider_claim_tokens
  FOR SELECT TO authenticated
  USING (private.has_org_permission(organization_id, 'registration.write'));

CREATE POLICY rider_claim_tokens_write ON public.rider_claim_tokens
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'registration.write'))
  WITH CHECK (private.has_org_permission(organization_id, 'registration.write'));

-- Contatos de emergência: estritamente o próprio ciclista OU equipe operacional com rider.read_emergency no evento/clube
CREATE POLICY rider_emergency_select ON public.rider_emergency_contacts
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR EXISTS (
      SELECT 1 FROM public.registrations reg
      WHERE reg.rider_id = rider_emergency_contacts.rider_id
        AND reg.status IN ('pre_registered', 'confirmed')
        AND private.has_org_permission(reg.organization_id, 'rider.read_emergency')
    )
  );

CREATE POLICY rider_emergency_write_self ON public.rider_emergency_contacts
  FOR ALL TO authenticated
  USING (rider_id IN (SELECT private.current_user_rider_ids()))
  WITH CHECK (rider_id IN (SELECT private.current_user_rider_ids()));

CREATE POLICY org_riders_select ON public.organization_riders
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR private.has_org_permission(organization_id, 'registration.read')
  );

CREATE POLICY org_riders_write ON public.organization_riders
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'registration.write'))
  WITH CHECK (private.has_org_permission(organization_id, 'registration.write'));

-- ============================================================================
-- 3. Regras Normativas e Qualificação (Leitura pública autenticada; escrita governada)
-- ============================================================================

CREATE POLICY rule_sets_select ON public.rule_sets FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY rule_versions_select ON public.rule_versions FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY rule_parameters_select ON public.rule_parameters FOR SELECT TO authenticated USING (TRUE);

CREATE POLICY rule_sets_admin_write ON public.rule_sets
  FOR ALL TO authenticated
  USING (private.is_saas_admin())
  WITH CHECK (private.is_saas_admin());

CREATE POLICY rule_versions_admin_write ON public.rule_versions
  FOR ALL TO authenticated
  USING (private.is_saas_admin())
  WITH CHECK (private.is_saas_admin());

CREATE POLICY rule_parameters_admin_write ON public.rule_parameters
  FOR ALL TO authenticated
  USING (private.is_saas_admin())
  WITH CHECK (private.is_saas_admin());

CREATE POLICY qual_editions_select ON public.qualification_editions FOR SELECT TO authenticated USING (TRUE);
CREATE POLICY qual_rules_select ON public.qualification_rules FOR SELECT TO authenticated USING (TRUE);

CREATE POLICY qual_editions_admin_write ON public.qualification_editions
  FOR ALL TO authenticated
  USING (private.is_saas_admin())
  WITH CHECK (private.is_saas_admin());

CREATE POLICY qual_rules_admin_write ON public.qualification_rules
  FOR ALL TO authenticated
  USING (private.is_saas_admin())
  WITH CHECK (private.is_saas_admin());

-- ============================================================================
-- 4. Eventos, Autorizações, Equipe, Arquivos, Percursos e Controles
-- ============================================================================

CREATE POLICY events_select ON public.events
  FOR SELECT TO authenticated
  USING (
    private.has_org_permission(organization_id, 'event.read')
    OR status IN ('published', 'in_operation', 'closed')
  );

CREATE POLICY events_insert ON public.events
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'event.write'));

CREATE POLICY events_update ON public.events
  FOR UPDATE TO authenticated
  USING (private.has_org_permission(organization_id, 'event.write'))
  WITH CHECK (private.has_org_permission(organization_id, 'event.write'));

CREATE POLICY event_auth_select ON public.event_authorizations
  FOR SELECT TO authenticated
  USING (
    private.has_org_permission(organization_id, 'event.read')
    OR sanction_status = 'verified_official'
  );

CREATE POLICY event_auth_write ON public.event_authorizations
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'event.write') OR private.is_saas_admin())
  WITH CHECK (private.has_org_permission(organization_id, 'event.write') OR private.is_saas_admin());

CREATE POLICY event_staff_select ON public.event_staff
  FOR SELECT TO authenticated
  USING (private.is_org_member(organization_id));

CREATE POLICY event_staff_write ON public.event_staff
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'event.write'))
  WITH CHECK (private.has_org_permission(organization_id, 'event.write'));

CREATE POLICY files_select ON public.files
  FOR SELECT TO authenticated
  USING (
    private.is_org_member(organization_id)
    OR (file_category = 'gpx_route' AND EXISTS (
      SELECT 1 FROM public.route_versions rv
      JOIN public.events e ON e.id = rv.event_id
      WHERE rv.gpx_file_id = files.id AND e.status IN ('published', 'in_operation', 'closed')
    ))
  );

CREATE POLICY files_insert ON public.files
  FOR INSERT TO authenticated
  WITH CHECK (
    private.has_org_permission(organization_id, 'route.write')
    OR private.has_org_permission(organization_id, 'operation.passage')
    OR private.has_org_permission(organization_id, 'homologation.export')
  );

CREATE POLICY route_versions_select ON public.route_versions
  FOR SELECT TO authenticated
  USING (
    private.has_org_permission(organization_id, 'event.read')
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = route_versions.event_id AND e.status IN ('published', 'in_operation', 'closed')
    )
  );

CREATE POLICY route_versions_write ON public.route_versions
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'route.write'))
  WITH CHECK (private.has_org_permission(organization_id, 'route.write'));

-- RF-014: Controles secretos visíveis EXCLUSIVAMENTE para governança do evento ou fiscal atribuído em control_assignments
CREATE POLICY controls_select ON public.controls
  FOR SELECT TO authenticated
  USING (
    (is_secret = TRUE AND private.can_access_secret_control(organization_id, event_id, id))
    OR (is_secret = FALSE AND (
      private.has_org_permission(organization_id, 'event.read')
      OR EXISTS (
        SELECT 1 FROM public.events e
        WHERE e.id = controls.event_id AND e.status IN ('published', 'in_operation', 'closed')
      )
    ))
  );

CREATE POLICY controls_write ON public.controls
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'route.write'))
  WITH CHECK (private.has_org_permission(organization_id, 'route.write'));

CREATE POLICY control_assignments_select ON public.control_assignments
  FOR SELECT TO authenticated
  USING (private.is_org_member(organization_id));

CREATE POLICY control_assignments_write ON public.control_assignments
  FOR ALL TO authenticated
  USING (
    private.has_org_permission(organization_id, 'route.write')
    OR private.has_org_permission(organization_id, 'event.write')
  )
  WITH CHECK (
    private.has_org_permission(organization_id, 'route.write')
    OR private.has_org_permission(organization_id, 'event.write')
  );

CREATE POLICY control_windows_select ON public.control_windows
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.controls c
      WHERE c.id = control_windows.control_id
        AND (
          (c.is_secret = TRUE AND private.can_access_secret_control(control_windows.organization_id, control_windows.event_id, c.id))
          OR (c.is_secret = FALSE AND (
            private.has_org_permission(control_windows.organization_id, 'event.read')
            OR EXISTS (
              SELECT 1 FROM public.events e
              WHERE e.id = control_windows.event_id AND e.status IN ('published', 'in_operation', 'closed')
            )
          ))
        )
    )
  );

CREATE POLICY control_windows_write ON public.control_windows
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'route.write'))
  WITH CHECK (private.has_org_permission(organization_id, 'route.write'));

-- ============================================================================
-- 5. Inscrições, Consentimentos, Check-in e Largada
-- ============================================================================

CREATE POLICY registrations_select ON public.registrations
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR private.has_org_permission(organization_id, 'registration.read')
  );

CREATE POLICY registrations_insert ON public.registrations
  FOR INSERT TO authenticated
  WITH CHECK (
    private.has_org_permission(organization_id, 'registration.write')
    OR (
      rider_id IN (SELECT private.current_user_rider_ids())
      AND payment_status IN ('not_applicable_brm', 'pending')
      AND status IN ('pre_registered', 'waitlist')
      AND EXISTS (
        SELECT 1 FROM public.events e
        WHERE e.id = registrations.event_id
          AND e.organization_id = registrations.organization_id
          AND e.status = 'published'
      )
    )
  );

CREATE POLICY registrations_update ON public.registrations
  FOR UPDATE TO authenticated
  USING (private.has_org_permission(organization_id, 'registration.write'))
  WITH CHECK (private.has_org_permission(organization_id, 'registration.write'));

CREATE POLICY reg_consents_select ON public.registration_consents
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR private.has_org_permission(organization_id, 'registration.read')
  );

CREATE POLICY reg_consents_write ON public.registration_consents
  FOR INSERT TO authenticated
  WITH CHECK (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR private.has_org_permission(organization_id, 'registration.write')
  );

CREATE POLICY checkins_select ON public.checkins
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR private.has_org_permission(organization_id, 'operation.checkin')
    OR private.has_org_permission(organization_id, 'event.read')
  );

CREATE POLICY checkins_insert ON public.checkins
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'operation.checkin'));

CREATE POLICY starts_select ON public.start_records
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR private.has_org_permission(organization_id, 'event.read')
  );

CREATE POLICY starts_insert ON public.start_records
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'operation.checkin'));

-- ============================================================================
-- 6. Operação de Prova (Passagens, Correções, Ocorrências, Abandonos)
-- ============================================================================

CREATE POLICY passages_select ON public.passage_records
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.controls c
      WHERE c.id = passage_records.control_id
        AND (
          (c.is_secret = TRUE AND private.can_access_secret_control(passage_records.organization_id, passage_records.event_id, c.id))
          OR (c.is_secret = FALSE AND (
            private.has_org_permission(passage_records.organization_id, 'event.read')
            OR passage_records.rider_id IN (SELECT private.current_user_rider_ids())
          ))
        )
    )
  );

CREATE POLICY passages_insert ON public.passage_records
  FOR INSERT TO authenticated
  WITH CHECK (
    private.has_org_permission(organization_id, 'operation.passage')
    AND EXISTS (
      SELECT 1 FROM public.controls c
      WHERE c.id = passage_records.control_id
        AND c.event_id = passage_records.event_id
        AND c.organization_id = passage_records.organization_id
        AND (
          c.is_secret = FALSE
          OR private.can_access_secret_control(passage_records.organization_id, passage_records.event_id, c.id)
        )
    )
  );

CREATE POLICY passage_corrections_select ON public.passage_corrections
  FOR SELECT TO authenticated
  USING (
    private.has_org_permission(organization_id, 'result.read')
    OR private.has_org_permission(organization_id, 'audit.read')
  );

CREATE POLICY passage_corrections_insert ON public.passage_corrections
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'operation.correct_passage'));

CREATE POLICY incidents_select ON public.incidents
  FOR SELECT TO authenticated
  USING (private.has_org_permission(organization_id, 'event.read'));

CREATE POLICY incidents_insert ON public.incidents
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'operation.passage'));

CREATE POLICY abandonments_select ON public.abandonments
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR private.has_org_permission(organization_id, 'event.read')
  );

CREATE POLICY abandonments_insert ON public.abandonments
  FOR INSERT TO authenticated
  WITH CHECK (
    private.has_org_permission(organization_id, 'operation.passage')
    OR private.has_org_permission(organization_id, 'operation.checkin')
  );

-- ============================================================================
-- 7. Resultados, Homologações e Qualificações
-- ============================================================================

CREATE POLICY result_versions_select ON public.result_versions
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR private.has_org_permission(organization_id, 'result.read')
  );

CREATE POLICY result_versions_write ON public.result_versions
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'result.review'))
  WITH CHECK (private.has_org_permission(organization_id, 'result.review'));

CREATE POLICY result_reviews_select ON public.result_reviews
  FOR SELECT TO authenticated
  USING (
    private.has_org_permission(organization_id, 'result.read')
    OR private.has_org_permission(organization_id, 'audit.read')
  );

CREATE POLICY result_reviews_insert ON public.result_reviews
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'result.review'));

CREATE POLICY homologation_submissions_select ON public.homologation_submissions
  FOR SELECT TO authenticated
  USING (
    private.has_org_permission(organization_id, 'homologation.export')
    OR private.has_org_permission(organization_id, 'result.read')
  );

CREATE POLICY homologation_submissions_write ON public.homologation_submissions
  FOR ALL TO authenticated
  USING (private.has_org_permission(organization_id, 'homologation.export'))
  WITH CHECK (private.has_org_permission(organization_id, 'homologation.export'));

CREATE POLICY homologation_confirmations_select ON public.homologation_confirmations
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR private.has_org_permission(organization_id, 'result.read')
  );

CREATE POLICY homologation_confirmations_insert ON public.homologation_confirmations
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'homologation.confirm'));

-- Qualificações consolidadas são calculadas exclusivamente no servidor (Edge Functions / service_role);
-- usuários autenticados possuem apenas leitura controlada por RLS.
CREATE POLICY rider_qualifications_select ON public.rider_qualifications
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR EXISTS (
      SELECT 1 FROM public.organization_riders org_r
      WHERE org_r.rider_id = rider_qualifications.rider_id
        AND private.has_org_permission(org_r.organization_id, 'result.read')
    )
  );

CREATE POLICY qualification_items_select ON public.qualification_items
  FOR SELECT TO authenticated
  USING (
    rider_id IN (SELECT private.current_user_rider_ids())
    OR EXISTS (
      SELECT 1 FROM public.organization_riders org_r
      WHERE org_r.rider_id = qualification_items.rider_id
        AND private.has_org_permission(org_r.organization_id, 'result.read')
    )
  );

-- ============================================================================
-- 8. Financeiro, Auditoria e Sincronização Offline
-- ============================================================================

CREATE POLICY payments_select ON public.payments
  FOR SELECT TO authenticated
  USING (private.has_org_permission(organization_id, 'finance.read'));

CREATE POLICY payments_insert ON public.payments
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'finance.write'));

CREATE POLICY payments_update ON public.payments
  FOR UPDATE TO authenticated
  USING (private.has_org_permission(organization_id, 'finance.write'))
  WITH CHECK (private.has_org_permission(organization_id, 'finance.write'));

CREATE POLICY fin_tx_select ON public.financial_transactions
  FOR SELECT TO authenticated
  USING (
    private.has_org_permission(organization_id, 'finance.read')
    OR EXISTS (
      SELECT 1 FROM public.registrations reg
      WHERE reg.id = financial_transactions.registration_id
        AND reg.rider_id IN (SELECT private.current_user_rider_ids())
    )
  );

CREATE POLICY fin_tx_insert ON public.financial_transactions
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'finance.write'));

CREATE POLICY fin_alloc_select ON public.financial_allocations
  FOR SELECT TO authenticated
  USING (private.has_org_permission(organization_id, 'finance.read'));

CREATE POLICY fin_alloc_insert ON public.financial_allocations
  FOR INSERT TO authenticated
  WITH CHECK (private.has_org_permission(organization_id, 'finance.write'));

CREATE POLICY audit_logs_select ON public.audit_logs
  FOR SELECT TO authenticated
  USING (
    (organization_id IS NOT NULL AND private.has_org_permission(organization_id, 'audit.read'))
    OR private.is_saas_admin()
  );

CREATE POLICY audit_logs_insert ON public.audit_logs
  FOR INSERT TO authenticated
  WITH CHECK (
    (organization_id IS NOT NULL AND private.is_org_member(organization_id))
    OR private.is_saas_admin()
  );

CREATE POLICY devices_select ON public.devices
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR private.has_org_permission(organization_id, 'audit.read')
    OR private.has_org_permission(organization_id, 'org.manage_members')
  );

CREATE POLICY devices_write ON public.devices
  FOR ALL TO authenticated
  USING (
    (user_id = auth.uid() AND private.has_org_permission(organization_id, 'operation.passage'))
    OR private.has_org_permission(organization_id, 'org.manage_members')
  )
  WITH CHECK (
    (user_id = auth.uid() AND private.has_org_permission(organization_id, 'operation.passage'))
    OR private.has_org_permission(organization_id, 'org.manage_members')
  );

CREATE POLICY sync_batches_select ON public.sync_batches
  FOR SELECT TO authenticated
  USING (
    submitted_by_user_id = auth.uid()
    OR private.has_org_permission(organization_id, 'audit.read')
  );

CREATE POLICY sync_batches_insert ON public.sync_batches
  FOR INSERT TO authenticated
  WITH CHECK (
    submitted_by_user_id = auth.uid()
    AND private.has_org_permission(organization_id, 'operation.passage')
  );

CREATE POLICY sync_items_select ON public.sync_items
  FOR SELECT TO authenticated
  USING (
    private.has_org_permission(organization_id, 'audit.read')
    OR EXISTS (
      SELECT 1 FROM public.sync_batches sb
      WHERE sb.id = sync_items.batch_id AND sb.submitted_by_user_id = auth.uid()
    )
  );

CREATE POLICY sync_items_insert ON public.sync_items
  FOR INSERT TO authenticated
  WITH CHECK (
    private.has_org_permission(organization_id, 'operation.passage')
    AND EXISTS (
      SELECT 1 FROM public.sync_batches sb
      WHERE sb.id = sync_items.batch_id
        AND sb.organization_id = sync_items.organization_id
        AND sb.event_id = sync_items.event_id
        AND sb.submitted_by_user_id = auth.uid()
    )
  );

-- ============================================================================
-- 9. Políticas RLS para Buckets Privados no Supabase Storage (storage.objects)
--    Convenção obrigatória de path: {organization_id}/{entity_or_event_id}/{filename}
-- ============================================================================

DO $$
BEGIN
  IF to_regclass('storage.objects') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_gpx_select ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_gpx_write ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_evidence_select ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_evidence_write ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_sanction_select ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_sanction_write ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_financial_select ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_financial_write ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_homolog_select ON storage.objects';
    EXECUTE 'DROP POLICY IF EXISTS rb_storage_homolog_write ON storage.objects';

    EXECUTE $pol$
      CREATE POLICY rb_storage_gpx_select ON storage.objects
        FOR SELECT TO authenticated
        USING (
          bucket_id = 'gpx-routes'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND (
            private.is_org_member(((storage.foldername(name))[1])::uuid)
            OR EXISTS (
              SELECT 1 FROM public.files f
              JOIN public.route_versions rv ON rv.gpx_file_id = f.id
              JOIN public.events e ON e.id = rv.event_id
              WHERE f.storage_bucket = 'gpx-routes'
                AND f.storage_object_path = storage.objects.name
                AND e.status IN ('published', 'in_operation', 'closed')
            )
          )
        );
    $pol$;

    EXECUTE $pol$
      CREATE POLICY rb_storage_gpx_write ON storage.objects
        FOR INSERT TO authenticated
        WITH CHECK (
          bucket_id = 'gpx-routes'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND private.has_org_permission(((storage.foldername(name))[1])::uuid, 'route.write')
        );
    $pol$;

    EXECUTE $pol$
      CREATE POLICY rb_storage_evidence_select ON storage.objects
        FOR SELECT TO authenticated
        USING (
          bucket_id = 'control-evidences'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND private.has_org_permission(((storage.foldername(name))[1])::uuid, 'event.read')
        );
    $pol$;

    EXECUTE $pol$
      CREATE POLICY rb_storage_evidence_write ON storage.objects
        FOR INSERT TO authenticated
        WITH CHECK (
          bucket_id = 'control-evidences'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND (
            private.has_org_permission(((storage.foldername(name))[1])::uuid, 'operation.passage')
            OR private.has_org_permission(((storage.foldername(name))[1])::uuid, 'homologation.confirm')
          )
        );
    $pol$;

    EXECUTE $pol$
      CREATE POLICY rb_storage_sanction_select ON storage.objects
        FOR SELECT TO authenticated
        USING (
          bucket_id = 'sanction-proofs'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND private.has_org_permission(((storage.foldername(name))[1])::uuid, 'event.read')
        );
    $pol$;

    EXECUTE $pol$
      CREATE POLICY rb_storage_sanction_write ON storage.objects
        FOR INSERT TO authenticated
        WITH CHECK (
          bucket_id = 'sanction-proofs'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND (
            private.has_org_permission(((storage.foldername(name))[1])::uuid, 'event.write')
            OR private.is_saas_admin()
          )
        );
    $pol$;

    EXECUTE $pol$
      CREATE POLICY rb_storage_financial_select ON storage.objects
        FOR SELECT TO authenticated
        USING (
          bucket_id = 'financial-receipts'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND private.has_org_permission(((storage.foldername(name))[1])::uuid, 'finance.read')
        );
    $pol$;

    EXECUTE $pol$
      CREATE POLICY rb_storage_financial_write ON storage.objects
        FOR INSERT TO authenticated
        WITH CHECK (
          bucket_id = 'financial-receipts'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND private.has_org_permission(((storage.foldername(name))[1])::uuid, 'finance.write')
        );
    $pol$;

    EXECUTE $pol$
      CREATE POLICY rb_storage_homolog_select ON storage.objects
        FOR SELECT TO authenticated
        USING (
          bucket_id = 'homologation-exports'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND (
            private.has_org_permission(((storage.foldername(name))[1])::uuid, 'homologation.export')
            OR private.has_org_permission(((storage.foldername(name))[1])::uuid, 'result.read')
          )
        );
    $pol$;

    EXECUTE $pol$
      CREATE POLICY rb_storage_homolog_write ON storage.objects
        FOR INSERT TO authenticated
        WITH CHECK (
          bucket_id = 'homologation-exports'
          AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
          AND private.has_org_permission(((storage.foldername(name))[1])::uuid, 'homologation.export')
        );
    $pol$;
  END IF;
END
$$;
