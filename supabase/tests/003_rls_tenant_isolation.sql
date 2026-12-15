-- ============================================================================
-- Teste 003: Isolamento Multi-Tenant via RLS + auth.uid() + Memberships + Anon Denial
-- Simula sessões Supabase Auth ('authenticated' e 'anon') com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_user_a UUID := gen_random_uuid();
  v_user_b UUID := gen_random_uuid();
  v_user_none UUID := gen_random_uuid();
  v_org_a UUID := gen_random_uuid();
  v_org_b UUID := gen_random_uuid();
  v_role_admin UUID;
  v_mem_a UUID := gen_random_uuid();
  v_mem_b UUID := gen_random_uuid();
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_event_b_draft UUID := gen_random_uuid();
  v_rider_b UUID := gen_random_uuid();
  v_reg_b UUID := gen_random_uuid();
  v_count INTEGER;
  v_blocked BOOLEAN;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, created_at, updated_at)
  VALUES
    (v_user_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'user.a@rotabrevet.test', now(), now()),
    (v_user_b, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'user.b@rotabrevet.test', now(), now()),
    (v_user_none, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'outsider@rotabrevet.test', now(), now());

  SELECT id INTO v_role_admin FROM public.roles WHERE code = 'org_admin';

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES
    (v_org_a, 'tenant-a-rls', 'Clube Alpha', 'SP', '551001', 'authorized_brm', TRUE, 'alpha@test.br'),
    (v_org_b, 'tenant-b-rls', 'Clube Beta', 'RJ', '551002', 'authorized_brm', TRUE, 'beta@test.br');

  INSERT INTO public.memberships (id, organization_id, user_id, role_id, status)
  VALUES
    (v_mem_a, v_org_a, v_user_a, v_role_admin, 'active'),
    (v_mem_b, v_org_b, v_user_b, v_role_admin, 'active');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-RLS-BRM', 'Regra RLS', 'Teste');
  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-RLS-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Admin', 'Teste');

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id)
  VALUES (v_event_b_draft, v_org_b, 'Rascunho Privado Beta', 'brm', 'BRM 300', 300, DATE '2027-03-01', TIME '05:00', 80, 'draft', v_rule_ver);

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, retention_policy_until)
  VALUES (v_rider_b, 'Ciclista Beta', 'ciclista.beta@test.br', DATE '1988-05-10', 'RJ', now(), DATE '2032-05-10');

  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status)
  VALUES (v_reg_b, v_org_b, v_event_b_draft, v_rider_b, '301', 'confirmed');

  -- 1. Role anon não possui acesso às tabelas de public
  EXECUTE 'SET LOCAL ROLE anon';
  v_blocked := FALSE;
  BEGIN
    SELECT count(*) INTO v_count FROM public.organizations;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 003.0: Role anon conseguiu consultar public.organizations.'; END IF;
  EXECUTE 'RESET ROLE';

  -- 2. Assumir sessão do Usuário A (Org Alpha)
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_a::text, 'role', 'authenticated')::text, true);

  SELECT count(*) INTO v_count FROM public.events WHERE id = v_event_b_draft;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FALHA 003.1: Org A visualizou evento draft privado de Org B.'; END IF;

  SELECT count(*) INTO v_count FROM public.registrations WHERE organization_id = v_org_b;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FALHA 003.2: Org A visualizou inscrições de Org B.'; END IF;

  UPDATE public.events SET name = 'Invadido' WHERE id = v_event_b_draft;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FALHA 003.3: Org A alterou evento de Org B.'; END IF;

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.events (organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, rule_version_id)
    VALUES (v_org_b, 'Injeção em Org B', 'amateur', 'Gravel', 100, DATE '2027-04-01', TIME '07:00', 50, v_rule_ver);
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 003.4: Org A inseriu registro em Org B.'; END IF;

  -- 3. Usuário sem membership não possui acesso organizacional
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_none::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.events WHERE id = v_event_b_draft;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FALHA 003.5: Usuário sem membership acessou evento privado.'; END IF;

  -- 4. Suspender membership do Usuário A revoga acesso imediatamente
  EXECUTE 'RESET ROLE';
  UPDATE public.memberships SET status = 'suspended' WHERE id = v_mem_a;

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_a::text, 'role', 'authenticated')::text, true);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.events (organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, rule_version_id)
    VALUES (v_org_a, 'Tentativa Pós-Suspensão', 'brm', 'BRM 200', 200, DATE '2027-05-01', TIME '06:00', 100, v_rule_ver);
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 003.6: Usuário com membership suspensa manteve acesso de escrita.'; END IF;

  -- 5. Desativar organização revoga permissões mesmo para membership ativa
  EXECUTE 'RESET ROLE';
  UPDATE public.memberships SET status = 'active' WHERE id = v_mem_a;
  UPDATE public.organizations SET is_active = FALSE WHERE id = v_org_a;

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_a::text, 'role', 'authenticated')::text, true);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.events (organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, rule_version_id)
    VALUES (v_org_a, 'Tentativa Org Inativa', 'brm', 'BRM 200', 200, DATE '2027-05-01', TIME '06:00', 100, v_rule_ver);
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 003.7: Organização inativa manteve permissão de escrita.'; END IF;

  EXECUTE 'RESET ROLE';
  RAISE NOTICE 'PASSOU 003: Isolamento multi-tenant, anon denial, suspensão e desativação de organização verificados.';
END
$$;

ROLLBACK;
