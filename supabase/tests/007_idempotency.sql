-- ============================================================================
-- Teste 007: Idempotência de Passagens Offline, Sync, Pagamentos e Inscrições
-- Executa dentro de transação com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_user UUID := gen_random_uuid();
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_event UUID := gen_random_uuid();
  v_ctrl UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_reg UUID := gen_random_uuid();
  v_device UUID := gen_random_uuid();
  v_batch UUID := gen_random_uuid();
  v_count INTEGER;
  v_blocked BOOLEAN;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, created_at, updated_at)
  VALUES (v_user, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'sync@test.br', now(), now());

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES (v_org, 'org-idemp', 'Clube Idempotente', 'SP', '555001', 'authorized_brm', TRUE, 'idemp@test.br');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-IDEMP', 'Regra Idemp', 'Teste');
  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-IDEMP-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Admin', 'Teste');

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id)
  VALUES (v_event, v_org, 'Gravel Idempotência', 'amateur', 'Gravel', 100, DATE '2027-01-10', TIME '07:00', 100, 'in_operation', v_rule_ver);

  INSERT INTO public.controls (id, organization_id, event_id, order_index, name, location_label, location_geog, cumulative_km, control_type, evidence_required)
  VALUES (v_ctrl, v_org, v_event, 1, 'PC1', 'Km 50', extensions.ST_SetSRID(extensions.ST_MakePoint(-46.6, -23.5), 4326)::extensions.geography, 50, 'controle_digital', 'qr_digital');

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, retention_policy_until)
  VALUES (v_rider, 'Ciclista Idemp', 'idemp@rider.br', DATE '1991-01-01', 'SP', now(), DATE '2031-01-01');

  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status, payment_status, fee_cents)
  VALUES (v_reg, v_org, v_event, v_rider, '101', 'confirmed', 'paid', 10000);

  -- 1. Reenvio de passagem com mesma chave idempotente via ON CONFLICT DO NOTHING não duplica
  INSERT INTO public.passage_records (
    idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
    device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
  ) VALUES (
    'uuid-key-0001', v_org, v_event, v_ctrl, v_rider, '101',
    now(), 'America/Sao_Paulo', 'mobile_offline_sync', 'Fiscal', 'APP-01', 'qr_digital'
  );

  INSERT INTO public.passage_records (
    idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
    device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
  ) VALUES (
    'uuid-key-0001', v_org, v_event, v_ctrl, v_rider, '101',
    now(), 'America/Sao_Paulo', 'mobile_offline_sync', 'Fiscal', 'APP-01', 'qr_digital'
  ) ON CONFLICT (idempotency_key) DO NOTHING;

  SELECT count(*) INTO v_count FROM public.passage_records WHERE idempotency_key = 'uuid-key-0001';
  IF v_count <> 1 THEN RAISE EXCEPTION 'FALHA 007.1: Chave idempotente duplicou passagem.'; END IF;

  -- 2. Reenvio em sync_items com mesma chave deve ser bloqueado pela constraint UNIQUE
  INSERT INTO public.devices (id, organization_id, user_id, device_uuid, device_label, platform)
  VALUES (v_device, v_org, v_user, 'dev-uuid-01', 'Android Fiscal', 'android');

  INSERT INTO public.sync_batches (id, organization_id, event_id, device_id, submitted_by_user_id, item_count)
  VALUES (v_batch, v_org, v_event, v_device, v_user, 1);

  INSERT INTO public.sync_items (organization_id, event_id, batch_id, idempotency_key, operation_type, device_timestamp_utc, resolution_status, payload_snapshot)
  VALUES (v_org, v_event, v_batch, 'sync-item-01', 'passage', now(), 'applied', '{}'::jsonb);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.sync_items (organization_id, event_id, batch_id, idempotency_key, operation_type, device_timestamp_utc, resolution_status, payload_snapshot)
    VALUES (v_org, v_event, v_batch, 'sync-item-01', 'passage', now(), 'applied', '{}'::jsonb);
  EXCEPTION WHEN unique_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 007.2: sync_items permitiu chave idempotente duplicada.'; END IF;

  -- 3. Inscrição duplicada do mesmo ciclista no mesmo evento é bloqueada
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.registrations (organization_id, event_id, rider_id, bib_number, status)
    VALUES (v_org, v_event, v_rider, '102', 'confirmed');
  EXCEPTION WHEN unique_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 007.3: Permitiu inscrição duplicada no mesmo evento.'; END IF;

  -- 4. Webhook de pagamento duplicado é bloqueado pela chave idempotente
  INSERT INTO public.payments (organization_id, event_id, idempotency_key, provider_name, provider_reference, gross_amount_cents, status)
  VALUES (v_org, v_event, 'pix-key-01', 'pix_gateway', 'E2E-123', 10000, 'settled');

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.payments (organization_id, event_id, idempotency_key, provider_name, provider_reference, gross_amount_cents, status)
    VALUES (v_org, v_event, 'pix-key-01', 'pix_gateway', 'E2E-123', 10000, 'settled');
  EXCEPTION WHEN unique_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 007.4: Permitiu pagamento duplicado com mesma idempotency_key.'; END IF;

  RAISE NOTICE 'PASSOU 007: Idempotência garantida em passagens, sincronização offline, inscrições e pagamentos.';
END
$$;

ROLLBACK;
