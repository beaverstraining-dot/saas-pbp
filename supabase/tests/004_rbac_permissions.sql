-- ============================================================================
-- Teste 004: RBAC Base, Papéis Customizáveis (organization_role_permissions) e Anti-Spoofing
-- Executa dentro de transação com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_user_auditor UUID := gen_random_uuid();
  v_user_fiscal UUID := gen_random_uuid();
  v_user_results UUID := gen_random_uuid();
  v_user_custom_fiscal UUID := gen_random_uuid();
  v_org UUID := gen_random_uuid();
  v_role_auditor UUID;
  v_role_fiscal UUID;
  v_role_results UUID;
  v_org_role_custom UUID := gen_random_uuid();
  v_perm_event_read UUID;
  v_perm_event_write UUID;
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_event UUID := gen_random_uuid();
  v_ctrl UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_reg UUID := gen_random_uuid();
  v_blocked BOOLEAN;
  v_count INTEGER;
  v_recorded_uid UUID;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, created_at, updated_at)
  VALUES
    (v_user_auditor, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'auditor@rbac.test', now(), now()),
    (v_user_fiscal, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'fiscal@rbac.test', now(), now()),
    (v_user_results, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'results@rbac.test', now(), now()),
    (v_user_custom_fiscal, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'customfiscal@rbac.test', now(), now());

  SELECT id INTO v_role_auditor FROM public.roles WHERE code = 'auditor';
  SELECT id INTO v_role_fiscal FROM public.roles WHERE code = 'control_fiscal';
  SELECT id INTO v_role_results FROM public.roles WHERE code = 'results_officer';
  SELECT id INTO v_perm_event_read FROM public.permissions WHERE code = 'event.read';
  SELECT id INTO v_perm_event_write FROM public.permissions WHERE code = 'event.write';

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES (v_org, 'org-rbac-test', 'Clube RBAC', 'SP', '552001', 'authorized_brm', TRUE, 'rbac@test.br');

  -- Papel customizado que restringe um fiscal para apenas event.read (sobrepõe role_permissions)
  INSERT INTO public.organization_roles (id, organization_id, role_id, display_name, is_active)
  VALUES (v_org_role_custom, v_org, v_role_fiscal, 'Fiscal Somente Leitura', TRUE);

  INSERT INTO public.organization_role_permissions (organization_id, organization_role_id, permission_id)
  VALUES (v_org, v_org_role_custom, v_perm_event_read);

  INSERT INTO public.memberships (organization_id, user_id, role_id, organization_role_id, status)
  VALUES
    (v_org, v_user_auditor, v_role_auditor, NULL, 'active'),
    (v_org, v_user_fiscal, v_role_fiscal, NULL, 'active'),
    (v_org, v_user_results, v_role_results, NULL, 'active'),
    (v_org, v_user_custom_fiscal, v_role_fiscal, v_org_role_custom, 'active');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-RBAC-BRM', 'Regra RBAC', 'Teste');
  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-RBAC-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Admin', 'Teste');

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id)
  VALUES (v_event, v_org, 'BRM 200 RBAC', 'brm', 'BRM 200', 200, DATE '2027-01-15', TIME '06:00', 100, 'in_operation', v_rule_ver);

  INSERT INTO public.controls (id, organization_id, event_id, order_index, name, location_label, location_geog, cumulative_km, control_type, evidence_required)
  VALUES (v_ctrl, v_org, v_event, 1, 'PC1 RBAC', 'Km 80', extensions.ST_SetSRID(extensions.ST_MakePoint(-46.6, -23.5), 4326)::extensions.geography, 80, 'controle_humano', 'cartao_passaporte');

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, retention_policy_until)
  VALUES (v_rider, 'Ciclista RBAC', 'rider@rbac.test', DATE '1992-03-15', 'SP', now(), DATE '2032-03-15');

  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status)
  VALUES (v_reg, v_org, v_event, v_rider, '101', 'confirmed');

  -- 1. Auditor: pode ler eventos, NÃO pode registrar passagem
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_auditor::text, 'role', 'authenticated')::text, true);

  SELECT count(*) INTO v_count FROM public.events WHERE id = v_event;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FALHA 004.1: Auditor deveria ler eventos da sua organização.'; END IF;

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.passage_records (
      idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
      device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
    ) VALUES (
      'rbac-auditor-pas', v_org, v_event, v_ctrl, v_rider, '101',
      now(), 'America/Sao_Paulo', 'online_panel', 'Auditor', 'WEB', 'cartao_passaporte'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 004.2: Auditor conseguiu registrar passagem.'; END IF;

  -- 2. Fiscal de Controle padrão: pode registrar passagem e trigger força recorded_by_user_id = auth.uid()
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_fiscal::text, 'role', 'authenticated')::text, true);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.passage_records (
      idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
      device_timestamp_utc, event_timezone, origin, recorded_by_user_id, recorded_by_name, device_id_label, evidence_type
    ) VALUES (
      'rbac-spoof-pas', v_org, v_event, v_ctrl, v_rider, '101',
      now(), 'America/Sao_Paulo', 'qr_scan', v_user_results, 'Spoof', 'APP-01', 'qr_digital'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 004.2b: Fiscal conseguiu falsificar recorded_by_user_id.'; END IF;

  INSERT INTO public.passage_records (
    idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
    device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
  ) VALUES (
    'rbac-fiscal-pas', v_org, v_event, v_ctrl, v_rider, '101',
    now(), 'America/Sao_Paulo', 'qr_scan', 'Fiscal', 'APP-01', 'qr_digital'
  );

  SELECT recorded_by_user_id INTO v_recorded_uid
  FROM public.passage_records WHERE idempotency_key = 'rbac-fiscal-pas';
  IF v_recorded_uid IS DISTINCT FROM v_user_fiscal THEN
    RAISE EXCEPTION 'FALHA 004.2c: Trigger não preencheu recorded_by_user_id com auth.uid().';
  END IF;

  -- 3. Override organization_role_permissions impede fiscal customizado de operar passagens
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_custom_fiscal::text, 'role', 'authenticated')::text, true);
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.passage_records (
      idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
      device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
    ) VALUES (
      'rbac-custom-pas', v_org, v_event, v_ctrl, v_rider, '101',
      now(), 'America/Sao_Paulo', 'qr_scan', 'Custom', 'APP-02', 'qr_digital'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 004.3: Sobreposição organization_role_permissions não bloqueou operation.passage.'; END IF;

  -- 4. Responsável por Resultados: pode revisar resultado, NÃO pode criar membership
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_results::text, 'role', 'authenticated')::text, true);

  INSERT INTO public.result_versions (organization_id, event_id, rider_id, registration_id, version_number, rule_version_id, result_stage, operational_outcome, max_allowed_minutes)
  VALUES (v_org, v_event, v_rider, v_reg, 1, v_rule_ver, 'validated_by_organizer', 'finished', 810);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.memberships (organization_id, user_id, role_id, status)
    VALUES (v_org, v_user_auditor, v_role_results, 'active');
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 004.4: Responsável por resultados conseguiu gerenciar memberships.'; END IF;

  -- 5. Usuário não pode atribuir permissão superior ao próprio organization_role
  EXECUTE 'RESET ROLE';
  v_blocked := FALSE;
  BEGIN
    -- Simula member tentando inserir permissão incompatível via role_id inconsistente em memberships
    INSERT INTO public.memberships (organization_id, user_id, role_id, organization_role_id, status)
    VALUES (v_org, gen_random_uuid(), v_role_results, v_org_role_custom, 'active');
  EXCEPTION WHEN check_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 004.5: Permitiu inconsistência entre role_id e organization_role_id.'; END IF;

  -- 6. Organização suspensa revoga permissões mesmo com membership ativa
  UPDATE public.organizations SET authorization_status = 'suspended' WHERE id = v_org;
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_results::text, 'role', 'authenticated')::text, true);
  IF private.has_org_permission(v_org, 'result.review') THEN
    RAISE EXCEPTION 'FALHA 004.6: Organização suspensa manteve permissão RBAC ativa.';
  END IF;
  EXECUTE 'RESET ROLE';
  UPDATE public.organizations SET authorization_status = 'authorized_brm' WHERE id = v_org;

  -- 7. Usuário comum não pode se auto-promover em saas_platform_admins
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_auditor::text, 'role', 'authenticated')::text, true);
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.saas_platform_admins (user_id, is_active, reason)
    VALUES (v_user_auditor, TRUE, 'Auto-promoção indevida');
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 004.7: Usuário comum conseguiu inserir em saas_platform_admins.'; END IF;
  IF private.is_saas_admin() THEN RAISE EXCEPTION 'FALHA 004.7b: private.is_saas_admin() retornou TRUE para não-admin.'; END IF;

  -- 8. Superadmin ativo é reconhecido; revogação controlada funciona e DELETE físico é proibido
  EXECUTE 'RESET ROLE';
  INSERT INTO public.saas_platform_admins (user_id, is_active, granted_by, reason)
  VALUES
    (v_user_results, TRUE, v_user_results, 'Superadmin de teste RBAC 1'),
    (v_user_fiscal, TRUE, v_user_results, 'Superadmin de teste RBAC 2')
  ON CONFLICT (user_id) DO UPDATE SET is_active = TRUE, reason = EXCLUDED.reason;

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_results::text, 'role', 'authenticated')::text, true);
  IF NOT private.is_saas_admin() THEN
    RAISE EXCEPTION 'FALHA 004.8: private.is_saas_admin() deveria retornar TRUE para superadmin ativo.';
  END IF;

  -- Superadmin pode revogar outro superadmin secundário
  UPDATE public.saas_platform_admins
  SET is_active = FALSE, reason = 'Revogação controlada em teste RBAC'
  WHERE user_id = v_user_fiscal;

  -- Superadmin NÃO pode revogar a si próprio
  v_blocked := FALSE;
  BEGIN
    UPDATE public.saas_platform_admins
    SET is_active = FALSE, reason = 'Tentativa de auto-revogação'
    WHERE user_id = v_user_results;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 004.9: Superadmin conseguiu revogar a si mesmo.'; END IF;

  -- 10b. Remoção física de saas_platform_admins é proibida
  EXECUTE 'RESET ROLE';
  v_blocked := FALSE;
  BEGIN
    DELETE FROM public.saas_platform_admins WHERE user_id = v_user_fiscal;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 004.10: Permitiu exclusão física em saas_platform_admins.'; END IF;

  -- 11. Privilégios SQL mínimos de public.memberships: authenticated possui USAGE+SELECT, anon bloqueado, RLS ativo
  IF NOT has_schema_privilege('authenticated', 'public', 'USAGE') THEN
    RAISE EXCEPTION 'FALHA 004.11a: Role authenticated sem USAGE no schema public.';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.memberships', 'SELECT') THEN
    RAISE EXCEPTION 'FALHA 004.11b: Role authenticated sem SELECT em public.memberships.';
  END IF;
  IF has_table_privilege('anon', 'public.memberships', 'SELECT') THEN
    RAISE EXCEPTION 'FALHA 004.11c: Role anon não pode ter SELECT em public.memberships.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'memberships' AND c.relrowsecurity = TRUE
  ) THEN
    RAISE EXCEPTION 'FALHA 004.11d: RLS precisa permanecer habilitado em public.memberships.';
  END IF;

  -- 12. Cenário A & B: Usuário autenticado sem organização consulta memberships sem erro (0 linhas) e usuário comum vê somente o próprio vínculo
  DECLARE
    v_user_outsider UUID := gen_random_uuid();
    v_user_other_org_admin UUID := gen_random_uuid();
    v_org_other UUID := gen_random_uuid();
    v_role_org_admin UUID;
  BEGIN
    INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, created_at, updated_at)
    VALUES
      (v_user_outsider, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'semorg@rbac.test', now(), now(), now()),
      (v_user_other_org_admin, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'outroadmin@rbac.test', now(), now(), now());

    SELECT id INTO v_role_org_admin FROM public.roles WHERE code = 'org_admin';
    INSERT INTO public.organizations (id, slug, name, city_state, authorization_status, allow_brm, contact_email)
    VALUES (v_org_other, 'org-outra-rbac', 'Outra Org RBAC', 'MG', 'amateur_only', FALSE, 'outra@test.br');
    INSERT INTO public.memberships (organization_id, user_id, role_id, status)
    VALUES (v_org_other, v_user_other_org_admin, v_role_org_admin, 'active');

    -- Usuário sem organização não sofre permission denied
    EXECUTE 'SET LOCAL ROLE authenticated';
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_outsider::text, 'role', 'authenticated')::text, true);
    SELECT count(*) INTO v_count FROM public.memberships;
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'FALHA 004.12a: Usuário sem organização visualizou % vínculos alheios.', v_count;
    END IF;

    -- Usuário comum (auditor) vê apenas o próprio vínculo e NÃO vê os demais da mesma organização
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_auditor::text, 'role', 'authenticated')::text, true);
    SELECT count(*) INTO v_count FROM public.memberships;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'FALHA 004.12b: Usuário comum deveria enxergar exatamente 1 próprio membership, viu %.', v_count;
    END IF;
    SELECT count(*) INTO v_count FROM public.memberships WHERE user_id = v_user_fiscal;
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'FALHA 004.12c: Usuário comum visualizou membership de outro usuário.';
    END IF;

    -- Cenário C: Administrador da outra organização vê apenas sua organização, nunca v_org
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_other_org_admin::text, 'role', 'authenticated')::text, true);
    SELECT count(*) INTO v_count FROM public.memberships WHERE organization_id = v_org;
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'FALHA 004.12d: Admin da outra organização vazou memberships de v_org.';
    END IF;

    -- Cenário D: Superadmin sem membership ativo na outra organização mantém visão global controlada
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_results::text, 'role', 'authenticated')::text, true);
    SELECT count(*) INTO v_count FROM public.memberships WHERE organization_id = v_org_other;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'FALHA 004.12e: Superadmin ativo não acessou visibilidade global esperada em memberships.';
    END IF;

    EXECUTE 'RESET ROLE';
  END;

  RAISE NOTICE 'PASSOU 004: Permissões RBAC base, overrides customizados, privilégios/RLS de memberships, suspensão, superadmin e anti-spoofing validados.';
END
$$;

ROLLBACK;
