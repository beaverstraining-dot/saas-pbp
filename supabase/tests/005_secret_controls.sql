-- ============================================================================
-- Teste 005: Controles Secretos (RF-014), Atribuição Granular e Anti-Escalonamento
-- Executa dentro de transação com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_user_rider UUID := gen_random_uuid();
  v_user_fiscal_assigned UUID := gen_random_uuid();
  v_user_fiscal_unassigned UUID := gen_random_uuid();
  v_user_director UUID := gen_random_uuid();
  v_user_org_admin UUID := gen_random_uuid();
  v_user_attacker UUID := gen_random_uuid();
  v_org UUID := gen_random_uuid();
  v_org_amateur UUID := gen_random_uuid();
  v_role_admin UUID;
  v_role_director UUID;
  v_role_fiscal UUID;
  v_mem_fiscal_assigned UUID := gen_random_uuid();
  v_mem_fiscal_unassigned UUID := gen_random_uuid();
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_event UUID := gen_random_uuid();
  v_ctrl_public UUID := gen_random_uuid();
  v_ctrl_secret UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_reg UUID := gen_random_uuid();
  v_blocked BOOLEAN;
  v_count INTEGER;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, created_at, updated_at)
  VALUES
    (v_user_rider, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'ciclista.sec@test.br', now(), now(), now()),
    (v_user_fiscal_assigned, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'fiscal.alocado@test.br', now(), now(), now()),
    (v_user_fiscal_unassigned, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'fiscal.naoalocado@test.br', now(), now(), now()),
    (v_user_director, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'diretor.sec@test.br', now(), now(), now()),
    (v_user_org_admin, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'orgadmin.sec@test.br', now(), now(), now()),
    (v_user_attacker, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'atacante.sec@test.br', now(), now(), now());

  SELECT id INTO v_role_admin FROM public.roles WHERE code = 'org_admin';
  SELECT id INTO v_role_director FROM public.roles WHERE code = 'event_director';
  SELECT id INTO v_role_fiscal FROM public.roles WHERE code = 'control_fiscal';

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES
    (v_org, 'org-sec-rls', 'Clube Seguro', 'SP', '553001', 'authorized_brm', TRUE, 'sec@test.br'),
    (v_org_amateur, 'org-sec-amateur', 'Clube Amador Sec', 'MG', NULL, 'amateur_only', FALSE, 'amador@test.br');

  INSERT INTO public.memberships (id, organization_id, user_id, role_id, status)
  VALUES
    (v_mem_fiscal_assigned, v_org, v_user_fiscal_assigned, v_role_fiscal, 'active'),
    (v_mem_fiscal_unassigned, v_org, v_user_fiscal_unassigned, v_role_fiscal, 'active'),
    (gen_random_uuid(), v_org, v_user_director, v_role_director, 'active'),
    (gen_random_uuid(), v_org_amateur, v_user_org_admin, v_role_admin, 'active');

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

  -- Apenas o fiscal alocado tem acesso ao controle secreto
  INSERT INTO public.control_assignments (organization_id, event_id, control_id, membership_id, is_active)
  VALUES (v_org, v_event, v_ctrl_secret, v_mem_fiscal_assigned, TRUE);

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, retention_policy_until)
  VALUES (v_rider, 'Ciclista Protegido', 'ciclista.sec@test.br', DATE '1990-01-01', 'SP', now(), DATE '2032-01-01');

  INSERT INTO public.rider_auth_links (rider_id, user_id, verified_at)
  VALUES (v_rider, v_user_rider, now());

  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status)
  VALUES (v_reg, v_org, v_event, v_rider, '101', 'confirmed');

  -- 1. Ciclista vê controle público, mas NÃO vê controle secreto (RF-014)
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_rider::text, 'role', 'authenticated')::text, true);

  SELECT count(*) INTO v_count FROM public.controls WHERE event_id = v_event;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FALHA 005.1: Ciclista deveria ver apenas 1 controle público, viu %.', v_count;
  END IF;

  -- 2. Fiscal NÃO atribuído ao controle secreto vê apenas 1 controle e NÃO pode registrar passagem nele
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_fiscal_unassigned::text, 'role', 'authenticated')::text, true);

  SELECT count(*) INTO v_count FROM public.controls WHERE event_id = v_event;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FALHA 005.2: Fiscal não atribuído deveria ver apenas 1 controle público, viu %.', v_count;
  END IF;

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.passage_records (
      idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
      device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
    ) VALUES (
      'sec-unassigned-fiscal', v_org, v_event, v_ctrl_secret, v_rider, '101',
      now(), 'America/Sao_Paulo', 'qr_scan', 'Fiscal Não Alocado', 'APP-9', 'assinatura_fiscal'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'FALHA 005.3: Fiscal não atribuído conseguiu registrar passagem em controle secreto.';
  END IF;

  -- 3. Fiscal atribuído ao controle secreto vê ambos controles e consegue registrar passagem
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_fiscal_assigned::text, 'role', 'authenticated')::text, true);

  SELECT count(*) INTO v_count FROM public.controls WHERE event_id = v_event;
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'FALHA 005.4: Fiscal atribuído deveria ver 2 controles, viu %.', v_count;
  END IF;

  INSERT INTO public.passage_records (
    idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
    device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
  ) VALUES (
    'sec-assigned-fiscal', v_org, v_event, v_ctrl_secret, v_rider, '101',
    now(), 'America/Sao_Paulo', 'qr_scan', 'Fiscal Alocado', 'APP-1', 'assinatura_fiscal'
  );

  -- 4. Ciclista não enxerga passagem registrada no controle secreto nem após gravação
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_rider::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.passage_records WHERE event_id = v_event AND control_id = v_ctrl_secret;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FALHA 005.5: Ciclista visualizou passagem do controle secreto.';
  END IF;

  -- 5. Diretor do evento vê ambos controles
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_director::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.controls WHERE event_id = v_event;
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'FALHA 005.6: Diretor deveria ver ambos os controles, viu %.', v_count;
  END IF;

  -- 6. Proteção contra escalonamento (membership, saas_platform_admins e allow_brm)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_attacker::text, 'role', 'authenticated')::text, true);
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.memberships (organization_id, user_id, role_id, status)
    VALUES (v_org, v_user_attacker, v_role_admin, 'active');
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 005.7: Usuário conseguiu auto-conceder membership.'; END IF;

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.saas_platform_admins (user_id, reason)
    VALUES (v_user_attacker, 'Escalonamento indevido');
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 005.8: Usuário conseguiu se cadastrar como SaaS Admin.'; END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_org_admin::text, 'role', 'authenticated')::text, true);
  v_blocked := FALSE;
  BEGIN
    UPDATE public.organizations
    SET allow_brm = TRUE, authorization_status = 'authorized_brm', acp_code = '999999'
    WHERE id = v_org_amateur;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 005.9: Admin da organização conseguiu auto-aprovar autorização BRM.'; END IF;

  EXECUTE 'RESET ROLE';
  RAISE NOTICE 'PASSOU 005: Controles secretos (atribuição granular), ocultação ao ciclista e anti-escalonamento validados.';
END
$$;

ROLLBACK;
