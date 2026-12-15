-- ============================================================================
-- Teste 006: LGPD, Contatos de Emergência, Anti-Hijack de Perfil e Storage Privado
-- Executa dentro de transação com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_user_rider UUID := gen_random_uuid();
  v_user_attacker UUID := gen_random_uuid();
  v_user_unverified UUID := gen_random_uuid();
  v_user_auditor UUID := gen_random_uuid();
  v_user_fiscal UUID := gen_random_uuid();
  v_user_other_org UUID := gen_random_uuid();
  v_org UUID := gen_random_uuid();
  v_org_other UUID := gen_random_uuid();
  v_role_auditor UUID;
  v_role_fiscal UUID;
  v_role_admin UUID;
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_event UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_rider_token_target UUID := gen_random_uuid();
  v_reg UUID := gen_random_uuid();
  v_raw_token TEXT := 'TOKEN-REIVINDICACAO-SEGURO-2027';
  v_blocked BOOLEAN;
  v_count INTEGER;
  v_link_id UUID;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, created_at, updated_at)
  VALUES
    (v_user_rider, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'ciclista.lgpd@test.br', now(), now(), now()),
    (v_user_attacker, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'hijacker.lgpd@test.br', now(), now(), now()),
    (v_user_unverified, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'semtoken.lgpd@test.br', NULL, now(), now()),
    (v_user_auditor, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'auditor.lgpd@test.br', now(), now(), now()),
    (v_user_fiscal, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'fiscal.lgpd@test.br', now(), now(), now()),
    (v_user_other_org, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'other.lgpd@test.br', now(), now(), now());

  SELECT id INTO v_role_auditor FROM public.roles WHERE code = 'auditor';
  SELECT id INTO v_role_fiscal FROM public.roles WHERE code = 'control_fiscal';
  SELECT id INTO v_role_admin FROM public.roles WHERE code = 'org_admin';

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES
    (v_org, 'org-lgpd-test', 'Clube LGPD', 'SP', '558001', 'authorized_brm', TRUE, 'lgpd@test.br'),
    (v_org_other, 'org-lgpd-other', 'Outro Clube', 'PR', '558002', 'authorized_brm', TRUE, 'other@test.br');

  INSERT INTO public.memberships (organization_id, user_id, role_id, status)
  VALUES
    (v_org, v_user_auditor, v_role_auditor, 'active'),
    (v_org, v_user_fiscal, v_role_fiscal, 'active'),
    (v_org_other, v_user_other_org, v_role_admin, 'active');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-LGPD', 'Regra LGPD', 'Teste');
  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-LGPD-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Admin', 'Teste');

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id)
  VALUES (v_event, v_org, 'BRM 200 LGPD', 'brm', 'BRM 200', 200, DATE '2027-02-01', TIME '06:00', 100, 'in_operation', v_rule_ver);

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, marketing_opt_in, retention_policy_until)
  VALUES
    (v_rider, 'Ciclista LGPD', 'ciclista.lgpd@test.br', DATE '1990-01-01', 'SP', now(), FALSE, DATE '2032-01-01'),
    (v_rider_token_target, 'Ciclista Pré-Cadastrado', 'semtoken.lgpd@test.br', DATE '1985-06-15', 'SP', now(), FALSE, DATE '2032-01-01');

  INSERT INTO public.rider_auth_links (rider_id, user_id, verified_at)
  VALUES (v_rider, v_user_rider, now());

  INSERT INTO public.rider_emergency_contacts (rider_id, contact_name, contact_phone, relationship, medical_notes, retention_until)
  VALUES (v_rider, 'Maria Emergência', '(11) 98888-7777', 'Cônjuge', 'Tipo O+', DATE '2032-01-01');

  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status)
  VALUES (v_reg, v_org, v_event, v_rider, '101', 'confirmed');

  -- Consentimentos separados: participação obrigatória vs marketing opcional (Seção 12)
  INSERT INTO public.registration_consents (organization_id, event_id, registration_id, rider_id, consent_type, legal_basis, consent_version, accepted)
  VALUES
    (v_org, v_event, v_reg, v_rider, 'participation_terms', 'contract_execution', 'v1.0', TRUE),
    (v_org, v_event, v_reg, v_rider, 'marketing_optional', 'consent', 'v1.0', FALSE);

  -- Token de reivindicação válido para v_rider_token_target
  INSERT INTO public.rider_claim_tokens (organization_id, rider_id, token_hash, expires_at)
  VALUES (v_org, v_rider_token_target, encode(extensions.digest(v_raw_token, 'sha256'), 'hex'), now() + interval '1 day');

  -- 1. Atacante NÃO pode sequestrar perfil alheio em rider_auth_links
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_attacker::text, 'role', 'authenticated')::text, true);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.rider_auth_links (rider_id, user_id)
    VALUES (v_rider, v_user_attacker);
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.1: Atacante conseguiu sequestrar perfil de outro ciclista via rider_auth_links.'; END IF;

  -- 2. Usuário sem e-mail confirmado NÃO consegue auto-vincular diretamente sem token válido
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_unverified::text, 'role', 'authenticated')::text, true);
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.rider_auth_links (rider_id, user_id)
    VALUES (v_rider_token_target, v_user_unverified);
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.2: Usuário sem e-mail confirmado vinculou rider_auth_links sem token.'; END IF;

  -- 2b. Reivindicação segura via RPC claim_rider_profile com token válido funciona uma única vez
  SELECT public.claim_rider_profile(v_rider_token_target, v_raw_token) INTO v_link_id;
  IF v_link_id IS NULL THEN RAISE EXCEPTION 'FALHA 006.3: claim_rider_profile não retornou ID do vínculo.'; END IF;

  -- Reutilização do mesmo token por outro usuário deve ser bloqueada
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_attacker::text, 'role', 'authenticated')::text, true);
  v_blocked := FALSE;
  BEGIN
    PERFORM public.claim_rider_profile(v_rider_token_target, v_raw_token);
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.4: Token já utilizado pôde ser reaproveitado por terceiro.'; END IF;

  -- 3. Auditor (sem rider.read_emergency) e admin de outra org NÃO veem contato de emergência
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_auditor::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.rider_emergency_contacts WHERE rider_id = v_rider;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FALHA 006.5: Auditor leu contato de emergência sem rider.read_emergency.'; END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_other_org::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.rider_emergency_contacts WHERE rider_id = v_rider;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FALHA 006.6: Outra organização leu contato de emergência.'; END IF;

  -- 4. Fiscal da organização inscrita (com rider.read_emergency) e próprio ciclista veem contato de emergência
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_fiscal::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.rider_emergency_contacts WHERE rider_id = v_rider;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FALHA 006.7: Equipe operacional autorizada não leu contato de emergência.'; END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_rider::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.rider_emergency_contacts WHERE rider_id = v_rider;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FALHA 006.8: Próprio ciclista não leu seu contato de emergência.'; END IF;

  -- 5. Verificar isolamento de storage.objects quando schema storage estiver presente
  IF to_regclass('storage.objects') IS NOT NULL THEN
    EXECUTE 'RESET ROLE';
    INSERT INTO storage.objects (bucket_id, name, owner, metadata)
    VALUES ('control-evidences', v_org::text || '/' || v_event::text || '/recibo.jpg', v_user_fiscal, '{"mimetype":"image/jpeg"}'::jsonb)
    ON CONFLICT DO NOTHING;

    EXECUTE 'SET LOCAL ROLE authenticated';
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_other_org::text, 'role', 'authenticated')::text, true);
    SELECT count(*) INTO v_count
    FROM storage.objects
    WHERE bucket_id = 'control-evidences'
      AND name = v_org::text || '/' || v_event::text || '/recibo.jpg';
    IF v_count <> 0 THEN
      RAISE EXCEPTION 'FALHA 006.9: Usuário de outro tenant leu objeto privado em storage.objects.';
    END IF;
  END IF;

  EXECUTE 'RESET ROLE';
  RAISE NOTICE 'PASSOU 006: Contatos de emergência LGPD, reivindicação segura de ciclista e storage privado validados.';
END
$$;

ROLLBACK;
