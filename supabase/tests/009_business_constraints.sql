-- ============================================================================
-- Teste 009: Regras de Negócio e Bloqueio de Fraude em Autoinscrição
--            (RN-001, RN-007, RN-009, RN-011, RN-018, trava tarifária amadora)
-- Executa dentro de transação com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_org_amateur UUID := gen_random_uuid();
  v_org_brm UUID := gen_random_uuid();
  v_user_rider UUID := gen_random_uuid();
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_ev_amateur UUID := gen_random_uuid();
  v_ev_brm UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_reg_brm UUID := gen_random_uuid();
  v_reg_amateur_self UUID := gen_random_uuid();
  v_res_prelim UUID := gen_random_uuid();
  v_sub_brm UUID := gen_random_uuid();
  v_qual_ed UUID := gen_random_uuid();
  v_rider_qual UUID := gen_random_uuid();
  v_self_fee INTEGER;
  v_self_pay_status TEXT;
  v_self_courtesy BOOLEAN;
  v_blocked BOOLEAN;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, email_confirmed_at, created_at, updated_at)
  VALUES (v_user_rider, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'rn@rider.br', now(), now(), now());

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, allow_amateur, contact_email)
  VALUES
    (v_org_amateur, 'clube-amador-rn', 'Clube Amador', 'RS', NULL, 'amateur_only', FALSE, TRUE, 'amador@test.br'),
    (v_org_brm, 'clube-brm-rn', 'Clube BRM', 'SP', '557001', 'authorized_brm', TRUE, TRUE, 'brm@test.br');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-RN', 'Regra RN', 'Teste');
  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-RN-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Admin', 'Teste');

  -- 1. RN-001: Organização sem autorização BRM NÃO pode criar evento BRM
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.events (organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, rule_version_id)
    VALUES (v_org_amateur, 'BRM Não Autorizado', 'brm', 'BRM 200', 200, DATE '2027-04-01', TIME '06:00', 100, v_rule_ver);
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 009.1 (RN-001): Organização amadora conseguiu criar BRM oficial.'; END IF;

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id, amateur_fee_cents)
  VALUES
    (v_ev_amateur, v_org_amateur, 'Gravel 200 Amador', 'amateur', 'Gravel', 200, DATE '2027-04-01', TIME '07:00', 100, 'published', v_rule_ver, 15000),
    (v_ev_brm, v_org_brm, 'BRM 200 Oficial', 'brm', 'BRM 200', 200, DATE '2027-04-01', TIME '06:00', 100, 'in_operation', v_rule_ver, 0);

  -- 2. RN-009: Prova amadora NÃO pode gerar submissão de homologação BRM
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.homologation_submissions (organization_id, event_id, rule_version_id, layout_version, rider_count, exported_by_name)
    VALUES (v_org_amateur, v_ev_amateur, v_rule_ver, 'ACP-2027', 1, 'Organizador');
  EXCEPTION WHEN check_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 009.2 (RN-009): Prova amadora gerou submissão de homologação BRM.'; END IF;

  -- 3. RN-018: Evento BRM NÃO pode ter taxa SaaS nem cobrança financeira comercial
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.payments (organization_id, event_id, idempotency_key, provider_name, provider_reference, gross_amount_cents)
    VALUES (v_org_brm, v_ev_brm, 'rn018-brm-pay', 'pix_gateway', 'PIX-999', 5000);
  EXCEPTION WHEN check_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 009.3 (RN-018): Permitiu pagamento comercial em evento BRM.'; END IF;

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, retention_policy_until)
  VALUES (v_rider, 'Ciclista RN', 'rn@rider.br', DATE '1990-01-01', 'SP', now(), DATE '2031-01-01');

  INSERT INTO public.rider_auth_links (rider_id, user_id, verified_at)
  VALUES (v_rider, v_user_rider, now());

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.registrations (organization_id, event_id, rider_id, bib_number, status, payment_status, fee_cents)
    VALUES (v_org_brm, v_ev_brm, v_rider, '101', 'confirmed', 'pending', 5000);
  EXCEPTION WHEN check_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 009.4 (RN-018): Permitiu taxa comercial em inscrição BRM.'; END IF;

  -- 4. Trava tarifária: autoinscrição do ciclista em prova amadora não consegue adulterar taxa/cortesia/status pago
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_rider::text, 'role', 'authenticated')::text, true);

  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status, payment_status, fee_cents, is_courtesy)
  VALUES (v_reg_amateur_self, v_org_amateur, v_ev_amateur, v_rider, '501', 'pre_registered', 'pending', 0, TRUE);

  SELECT fee_cents, payment_status, is_courtesy
    INTO v_self_fee, v_self_pay_status, v_self_courtesy
  FROM public.registrations
  WHERE id = v_reg_amateur_self;

  IF v_self_fee <> 15000 OR v_self_pay_status <> 'pending' OR v_self_courtesy <> FALSE THEN
    RAISE EXCEPTION 'FALHA 009.4b: Autoinscrição amadora adulterou taxa (%), status (%) ou cortesia (%).', v_self_fee, v_self_pay_status, v_self_courtesy;
  END IF;

  EXECUTE 'RESET ROLE';

  -- 5. RN-006 / RN-007: Resultado preliminar NÃO pode ser homologado externamente sem validação do organizador
  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status, payment_status, fee_cents)
  VALUES (v_reg_brm, v_org_brm, v_ev_brm, v_rider, '101', 'confirmed', 'not_applicable_brm', 0);

  INSERT INTO public.result_versions (id, organization_id, event_id, rider_id, registration_id, version_number, rule_version_id, result_stage, operational_outcome, max_allowed_minutes)
  VALUES (v_res_prelim, v_org_brm, v_ev_brm, v_rider, v_reg_brm, 1, v_rule_ver, 'preliminary_operational', 'finished', 810);

  INSERT INTO public.homologation_submissions (id, organization_id, event_id, rule_version_id, layout_version, rider_count, exported_by_name)
  VALUES (v_sub_brm, v_org_brm, v_ev_brm, v_rule_ver, 'ACP-2027', 1, 'Apurador');

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.homologation_confirmations (organization_id, event_id, submission_id, rider_id, result_version_id, confirmation_status, official_homologation_number, issuing_entity, external_protocol_ref, confirmed_at_utc)
    VALUES (v_org_brm, v_ev_brm, v_sub_brm, v_rider, v_res_prelim, 'homologated', 'ACP-BR-12345', 'ACP', 'PROT-1', now());
  EXCEPTION WHEN check_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 009.5 (RN-007): Permitiu homologar resultado ainda preliminar.'; END IF;

  -- 6. RN-011: Qualificação não permite reutilizar o mesmo evento para duas faixas nem marcar homologado sem confirmação
  INSERT INTO public.qualification_editions (id, edition_code, title, modality_scope, window_start_date, window_end_date, reference_event_date, rule_version_id)
  VALUES (v_qual_ed, 'PBP-TEST-RN', 'PBP Teste RN', 'PBP', DATE '2026-11-01', DATE '2027-06-30', DATE '2027-08-22', v_rule_ver);

  INSERT INTO public.rider_qualifications (id, rider_id, edition_id, rule_version_id, qualification_state, age_at_reference_date, eligible_age, justification)
  VALUES (v_rider_qual, v_rider, v_qual_ed, v_rule_ver, 'Qualificação em andamento', 37, TRUE, 'Teste RN');

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.qualification_items (rider_qualification_id, rider_id, edition_id, required_bucket_km, event_id, result_version_id, is_officially_homologated)
    VALUES (v_rider_qual, v_rider, v_qual_ed, 200, v_ev_brm, v_res_prelim, TRUE);
  EXCEPTION WHEN check_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 009.6 (RN-007): Permitiu marcar item de qualificação como homologado sem homologation_confirmation_id.'; END IF;

  INSERT INTO public.qualification_items (rider_qualification_id, rider_id, edition_id, required_bucket_km, event_id, result_version_id, is_officially_homologated)
  VALUES (v_rider_qual, v_rider, v_qual_ed, 200, v_ev_brm, v_res_prelim, FALSE);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.qualification_items (rider_qualification_id, rider_id, edition_id, required_bucket_km, event_id, result_version_id, is_officially_homologated)
    VALUES (v_rider_qual, v_rider, v_qual_ed, 300, v_ev_brm, v_res_prelim, FALSE);
  EXCEPTION WHEN unique_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 009.7 (RN-011): Permitiu reutilizar o mesmo evento em duas faixas da qualificação.'; END IF;

  RAISE NOTICE 'PASSOU 009: Todas as regras de negócio (RN-001, RN-007, RN-009, RN-011, RN-018) e trava tarifária validadas.';
END
$$;

ROLLBACK;
