-- ============================================================================
-- Teste 002: Integridade Referencial e Chaves Estrangeiras Compostas
-- Executa dentro de transação com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_org_a UUID := gen_random_uuid();
  v_org_b UUID := gen_random_uuid();
  v_user_a UUID := gen_random_uuid();
  v_role_fiscal UUID;
  v_mem_a UUID := gen_random_uuid();
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_event_a UUID := gen_random_uuid();
  v_event_b UUID := gen_random_uuid();
  v_ctrl_b UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_reg_a UUID := gen_random_uuid();
  v_qual_ed UUID := gen_random_uuid();
  v_rider_qual UUID := gen_random_uuid();
  v_res_a UUID := gen_random_uuid();
  v_device_a UUID := gen_random_uuid();
  v_batch_a UUID := gen_random_uuid();
  v_blocked BOOLEAN;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, created_at, updated_at)
  VALUES (v_user_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'fk.user@rotabrevet.test', now(), now());

  SELECT id INTO v_role_fiscal FROM public.roles WHERE code = 'control_fiscal';

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES
    (v_org_a, 'org-a-fk', 'Org A', 'SP', '550001', 'authorized_brm', TRUE, 'a@org.br'),
    (v_org_b, 'org-b-fk', 'Org B', 'SC', '550002', 'authorized_brm', TRUE, 'b@org.br');

  INSERT INTO public.memberships (id, organization_id, user_id, role_id, status)
  VALUES (v_mem_a, v_org_a, v_user_a, v_role_fiscal, 'active');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-BRM-FK', 'Teste BRM', 'Regra de teste');

  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-BRM-FK-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Tester', 'Teste');

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id)
  VALUES
    (v_event_a, v_org_a, 'BRM 200 Org A', 'brm', 'BRM 200', 200, DATE '2026-12-01', TIME '06:00', 100, 'in_operation', v_rule_ver),
    (v_event_b, v_org_b, 'BRM 200 Org B', 'brm', 'BRM 200', 200, DATE '2026-12-01', TIME '06:00', 100, 'in_operation', v_rule_ver);

  INSERT INTO public.controls (id, organization_id, event_id, order_index, name, location_label, location_geog, cumulative_km, control_type, evidence_required)
  VALUES (v_ctrl_b, v_org_b, v_event_b, 1, 'PC1 Org B', 'Km 100', extensions.ST_SetSRID(extensions.ST_MakePoint(-48.5, -27.5), 4326)::extensions.geography, 100, 'controle_humano', 'cartao_passaporte');

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, retention_policy_until)
  VALUES (v_rider, 'Ciclista Teste FK', 'fk@rider.br', DATE '1990-01-01', 'SP', now(), DATE '2031-01-01');

  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status, payment_status, fee_cents)
  VALUES (v_reg_a, v_org_a, v_event_a, v_rider, '101', 'confirmed', 'not_applicable_brm', 0);

  -- 1. Impedir evento sem organização válida
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.events (organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, rule_version_id)
    VALUES (gen_random_uuid(), 'Evento Órfão', 'amateur', 'Gravel', 100, DATE '2026-12-01', TIME '07:00', 50, v_rule_ver);
  EXCEPTION WHEN foreign_key_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 002.1: Permitiu evento sem organização válida.'; END IF;

  -- 2. Impedir inscrição em evento inexistente
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.registrations (organization_id, event_id, rider_id, bib_number, status)
    VALUES (v_org_a, gen_random_uuid(), v_rider, '999', 'confirmed');
  EXCEPTION WHEN foreign_key_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 002.2: Permitiu inscrição em evento inexistente.'; END IF;

  -- 3. Impedir passagem no evento A apontando para controle do evento B (FK composta)
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.passage_records (
      idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
      device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
    ) VALUES (
      'fk-cross-ctrl', v_org_a, v_event_a, v_ctrl_b, v_rider, '101',
      now(), 'America/Sao_Paulo', 'online_panel', 'Fiscal', 'DEV-1', 'cartao_passaporte'
    );
  EXCEPTION WHEN foreign_key_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 002.3: Permitiu passagem para controle de outro evento/organização.'; END IF;

  -- 4. Impedir atribuição de membro da Org A em controle da Org B
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.control_assignments (organization_id, event_id, control_id, membership_id)
    VALUES (v_org_b, v_event_b, v_ctrl_b, v_mem_a);
  EXCEPTION WHEN foreign_key_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 002.4: Permitiu atribuir membership da Org A a controle da Org B.'; END IF;

  -- 5. Impedir revisão de resultado com reviewer_membership_id de outra organização
  INSERT INTO public.result_versions (id, organization_id, event_id, rider_id, registration_id, version_number, rule_version_id, result_stage, operational_outcome, max_allowed_minutes)
  VALUES (v_res_a, v_org_a, v_event_a, v_rider, v_reg_a, 1, v_rule_ver, 'preliminary_operational', 'finished', 810);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.result_reviews (
      organization_id, event_id, rider_id, result_version_id, reviewer_membership_id,
      previous_stage, new_stage, previous_outcome, new_outcome, justification, reviewed_by_name
    ) VALUES (
      v_org_b, v_event_b, v_rider, v_res_a, v_mem_a,
      'preliminary_operational', 'validated_by_organizer', 'finished', 'finished', 'Tentativa cruzada', 'Revisor'
    );
  EXCEPTION WHEN foreign_key_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 002.5: Permitiu revisão cruzada entre organizações.'; END IF;

  -- 6. Impedir sync_item apontando para lote de outra organização/evento
  INSERT INTO public.devices (id, organization_id, user_id, device_uuid, device_label, platform)
  VALUES (v_device_a, v_org_a, v_user_a, 'fk-dev-01', 'Android FK', 'android');

  INSERT INTO public.sync_batches (id, organization_id, event_id, device_id, submitted_by_user_id, item_count)
  VALUES (v_batch_a, v_org_a, v_event_a, v_device_a, v_user_a, 1);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.sync_items (
      organization_id, event_id, batch_id, idempotency_key, operation_type, device_timestamp_utc, resolution_status, payload_snapshot
    ) VALUES (
      v_org_b, v_event_b, v_batch_a, 'fk-sync-cross', 'passage', now(), 'applied', '{}'::jsonb
    );
  EXCEPTION WHEN foreign_key_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 002.6: Permitiu sync_item cruzando organização/evento do lote.'; END IF;

  -- 7. Impedir qualificação vinculada a resultado inexistente
  INSERT INTO public.qualification_editions (id, edition_code, title, modality_scope, window_start_date, window_end_date, reference_event_date, rule_version_id)
  VALUES (v_qual_ed, 'PBP-TEST-FK', 'PBP Teste', 'PBP', DATE '2026-11-01', DATE '2027-06-30', DATE '2027-08-22', v_rule_ver);

  INSERT INTO public.rider_qualifications (id, rider_id, edition_id, rule_version_id, qualification_state, age_at_reference_date, eligible_age, justification)
  VALUES (v_rider_qual, v_rider, v_qual_ed, v_rule_ver, 'Qualificação em andamento', 37, TRUE, 'Teste FK');

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.qualification_items (rider_qualification_id, rider_id, edition_id, required_bucket_km, event_id, result_version_id)
    VALUES (v_rider_qual, v_rider, v_qual_ed, 200, v_event_a, gen_random_uuid());
  EXCEPTION WHEN foreign_key_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 002.7: Permitiu item de qualificação para resultado inexistente.'; END IF;

  RAISE NOTICE 'PASSOU 002: Todas as FKs simples e compostas impediram referências inválidas e cruzadas.';
END
$$;

ROLLBACK;
