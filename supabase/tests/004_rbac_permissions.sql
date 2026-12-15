-- ============================================================================
-- Teste 004: Verificação de Permissões RBAC por Papel Organizacional
-- Executa dentro de transação com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_user_auditor UUID := gen_random_uuid();
  v_user_fiscal UUID := gen_random_uuid();
  v_user_results UUID := gen_random_uuid();
  v_org UUID := gen_random_uuid();
  v_role_auditor UUID;
  v_role_fiscal UUID;
  v_role_results UUID;
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_event UUID := gen_random_uuid();
  v_ctrl UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_reg UUID := gen_random_uuid();
  v_blocked BOOLEAN;
  v_count INTEGER;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, created_at, updated_at)
  VALUES
    (v_user_auditor, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'auditor@rbac.test', now(), now()),
    (v_user_fiscal, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'fiscal@rbac.test', now(), now()),
    (v_user_results, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'results@rbac.test', now(), now());

  SELECT id INTO v_role_auditor FROM public.roles WHERE code = 'auditor';
  SELECT id INTO v_role_fiscal FROM public.roles WHERE code = 'control_fiscal';
  SELECT id INTO v_role_results FROM public.roles WHERE code = 'results_officer';

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES (v_org, 'org-rbac-test', 'Clube RBAC', 'SP', '552001', 'authorized_brm', TRUE, 'rbac@test.br');

  INSERT INTO public.memberships (organization_id, user_id, role_id, status)
  VALUES
    (v_org, v_user_auditor, v_role_auditor, 'active'),
    (v_org, v_user_fiscal, v_role_fiscal, 'active'),
    (v_org, v_user_results, v_role_results, 'active');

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

  -- 1. Auditor: pode ler eventos, NÃO pode criar evento nem registrar passagem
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

  -- 2. Fiscal de Controle: pode registrar passagem, NÃO pode confirmar homologação nem aprovar resultado
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_fiscal::text, 'role', 'authenticated')::text, true);

  INSERT INTO public.passage_records (
    idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
    device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
  ) VALUES (
    'rbac-fiscal-pas', v_org, v_event, v_ctrl, v_rider, '101',
    now(), 'America/Sao_Paulo', 'qr_scan', 'Fiscal', 'APP-01', 'qr_digital'
  );

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.result_versions (organization_id, event_id, rider_id, registration_id, version_number, rule_version_id, result_stage, operational_outcome, max_allowed_minutes)
    VALUES (v_org, v_event, v_rider, v_reg, 1, v_rule_ver, 'validated_by_organizer', 'finished', 810);
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 004.3: Fiscal conseguiu validar resultado.'; END IF;

  -- 3. Responsável por Resultados: pode revisar resultado, NÃO pode criar membership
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

  EXECUTE 'RESET ROLE';
  RAISE NOTICE 'PASSOU 004: Permissões RBAC por papel organizacional verificadas.';
END
$$;

ROLLBACK;
