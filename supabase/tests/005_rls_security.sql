-- ============================================================================
-- Teste 005: Segurança RLS, Anti-Escalonamento, Controles Secretos e LGPD
-- Executa dentro de transação com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_user_rider UUID := gen_random_uuid();
  v_user_fiscal UUID := gen_random_uuid();
  v_user_org_admin UUID := gen_random_uuid();
  v_user_attacker UUID := gen_random_uuid();
  v_org UUID := gen_random_uuid();
  v_org_amateur UUID := gen_random_uuid();
  v_role_admin UUID;
  v_role_fiscal UUID;
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_event UUID := gen_random_uuid();
  v_ctrl_public UUID := gen_random_uuid();
  v_ctrl_secret UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_blocked BOOLEAN;
  v_count INTEGER;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, created_at, updated_at)
  VALUES
    (v_user_rider, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'ciclista.seg@test.br', now(), now()),
    (v_user_fiscal, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'fiscal.seg@test.br', now(), now()),
    (v_user_org_admin, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'orgadmin.seg@test.br', now(), now()),
    (v_user_attacker, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'atacante@test.br', now(), now());

  SELECT id INTO v_role_admin FROM public.roles WHERE code = 'org_admin';
  SELECT id INTO v_role_fiscal FROM public.roles WHERE code = 'control_fiscal';

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES
    (v_org, 'org-sec-rls', 'Clube Seguro', 'SP', '553001', 'authorized_brm', TRUE, 'sec@test.br'),
    (v_org_amateur, 'org-sec-amateur', 'Clube Amador Sec', 'MG', NULL, 'amateur_only', FALSE, 'amador@test.br');

  INSERT INTO public.memberships (organization_id, user_id, role_id, status)
  VALUES
    (v_org, v_user_fiscal, v_role_fiscal, 'active'),
    (v_org_amateur, v_user_org_admin, v_role_admin, 'active');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-SEC-BRM', 'Regra Sec', 'Teste');
  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-SEC-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Admin', 'Teste');

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id)
  VALUES (v_event, v_org, 'BRM 200 Seguro', 'brm', 'BRM 200', 200, DATE '2027-02-01', TIME '06:00', 100, 'in_operation', v_rule_ver);

  INSERT INTO public.controls (id, organization_id, event_id, order_index, name, location_label, location_geog, cumulative_km, control_type, is_secret, evidence_required)
  VALUES
    (v_ctrl_public, v_org, v_event, 1, 'PC1 Público', 'Km 60', extensions.ST_SetSRID(extensions.ST_MakePoint(-46.6, -23.5), 4326)::extensions.geography, 60, 'controle_humano', FALSE, 'cartao_passaporte'),
    (v_ctrl_secret, v_org, v_event, 2, 'PC Secreto Surpresa', 'Km 115', extensions.ST_SetSRID(extensions.ST_MakePoint(-46.7, -23.6), 4326)::extensions.geography, 115, 'controle_secreto', TRUE, 'assinatura_fiscal');

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, retention_policy_until)
  VALUES (v_rider, 'Ciclista Protegido', 'ciclista.seg@test.br', DATE '1990-01-01', 'SP', now(), DATE '2032-01-01');

  INSERT INTO public.rider_auth_links (rider_id, user_id, verified_at)
  VALUES (v_rider, v_user_rider, now());

  INSERT INTO public.rider_emergency_contacts (rider_id, contact_name, contact_phone, medical_notes, retention_until)
  VALUES (v_rider, 'Contato LGPD', '(11) 99999-0000', 'Alergia teste', DATE '2032-01-01');

  -- 1. Ciclista vê controle público, mas NÃO vê controle secreto (RF-014)
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_rider::text, 'role', 'authenticated')::text, true);

  SELECT count(*) INTO v_count FROM public.controls WHERE event_id = v_event;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FALHA 005.1: Ciclista deveria ver apenas 1 controle público, viu %.', v_count;
  END IF;

  -- 1b. Fiscal autorizado vê tanto controle público quanto secreto (2 controles)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_fiscal::text, 'role', 'authenticated')::text, true);

  SELECT count(*) INTO v_count FROM public.controls WHERE event_id = v_event;
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'FALHA 005.1b: Fiscal autorizado deveria ver 2 controles (incluindo secreto), viu %.', v_count;
  END IF;

  -- 2. Atacante sem vínculo NÃO pode ler contato de emergência nem forjar app.current_tenant_id
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_attacker::text, 'role', 'authenticated')::text, true);
  PERFORM set_config('app.current_tenant_id', v_org::text, true);

  SELECT count(*) INTO v_count FROM public.rider_emergency_contacts WHERE rider_id = v_rider;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FALHA 005.2: Atacante leu contato de emergência protegido por LGPD.';
  END IF;

  -- 3. Atacante NÃO pode auto-conceder membership de org_admin
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.memberships (organization_id, user_id, role_id, status)
    VALUES (v_org, v_user_attacker, v_role_admin, 'active');
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 005.3: Usuário conseguiu auto-conceder membership.'; END IF;

  -- 4. Atacante NÃO pode inserir a si mesmo em saas_platform_admins
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.saas_platform_admins (user_id, reason)
    VALUES (v_user_attacker, 'Escalonamento indevido');
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 005.4: Usuário conseguiu se cadastrar como SaaS Admin.'; END IF;

  -- 5. Admin da organização NÃO pode auto-conceder autorização BRM / código ACP
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_org_admin::text, 'role', 'authenticated')::text, true);
  v_blocked := FALSE;
  BEGIN
    UPDATE public.organizations
    SET allow_brm = TRUE, authorization_status = 'authorized_brm', acp_code = '999999'
    WHERE id = v_org_amateur;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 005.5: Admin da organização conseguiu auto-aprovar autorização BRM.'; END IF;

  EXECUTE 'RESET ROLE';
  RAISE NOTICE 'PASSOU 005: Controles secretos, LGPD e proteção contra escalonamento validados.';
END
$$;

ROLLBACK;
