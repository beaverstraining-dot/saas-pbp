-- ============================================================================
-- Teste 008: Idempotência Offline, Pagamentos, Alocações e Integridade Espacial PostGIS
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
  v_file UUID := gen_random_uuid();
  v_route UUID := gen_random_uuid();
  v_ctrl UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_reg UUID := gen_random_uuid();
  v_device UUID := gen_random_uuid();
  v_batch UUID := gen_random_uuid();
  v_pay UUID := gen_random_uuid();
  v_tx UUID := gen_random_uuid();
  v_count INTEGER;
  v_blocked BOOLEAN;
  v_route_km DOUBLE PRECISION;
  v_dist_m DOUBLE PRECISION;
  v_is_valid BOOLEAN;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, created_at, updated_at)
  VALUES (v_user, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'sync@test.br', now(), now());

  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES (v_org, 'org-idemp-geo', 'Clube Idempotente PostGIS', 'SP', '555001', 'authorized_brm', TRUE, 'idemp@test.br');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-IDEMP-GEO', 'Regra Idemp Geo', 'Teste');
  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-IDEMP-GEO-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Admin', 'Teste');

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id, amateur_fee_cents)
  VALUES (v_event, v_org, 'Gravel Idempotência & Geo', 'amateur', 'Gravel', 100, DATE '2027-01-10', TIME '07:00', 100, 'in_operation', v_rule_ver, 10000);

  INSERT INTO public.files (id, organization_id, file_category, storage_bucket, storage_object_path, original_file_name, mime_type, byte_size, sha256_checksum)
  VALUES (v_file, v_org, 'gpx_route', 'gpx-routes', v_org::text || '/brm200.gpx', 'brm200.gpx', 'application/gpx+xml', 2048, repeat('b', 64));

  -- Traçado real entre São Paulo (-46.6333, -23.5505) e Campos do Jordão (-45.5913, -22.7394)
  INSERT INTO public.route_versions (id, organization_id, event_id, version_number, gpx_file_id, route_geometry, technical_distance_km, point_count, justification)
  VALUES (
    v_route, v_org, v_event, 1, v_file,
    extensions.ST_GeomFromText('LINESTRING(-46.6333 -23.5505, -45.9000 -23.2000, -45.5913 -22.7394)', 4326),
    142.5, 3, 'Teste PostGIS'
  );

  INSERT INTO public.controls (id, organization_id, event_id, route_version_id, order_index, name, location_label, location_geog, cumulative_km, control_type, evidence_required)
  VALUES (
    v_ctrl, v_org, v_event, v_route, 1, 'PC1 São José', 'Km 78',
    extensions.ST_SetSRID(extensions.ST_MakePoint(-45.9000, -23.2000), 4326)::extensions.geography,
    78.0, 'controle_digital', 'qr_digital'
  );

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, retention_policy_until)
  VALUES (v_rider, 'Ciclista Idemp', 'idemp@rider.br', DATE '1991-01-01', 'SP', now(), DATE '2031-01-01');

  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status, payment_status, fee_cents)
  VALUES (v_reg, v_org, v_event, v_rider, '101', 'confirmed', 'paid', 10000);

  -- 1. Reenvio de passagem com mesma idempotency_key não duplica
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
  IF v_count <> 1 THEN RAISE EXCEPTION 'FALHA 008.1: Chave idempotente duplicou passagem.'; END IF;

  -- 2. Reenvio em sync_batches e sync_items com mesma chave é bloqueado
  INSERT INTO public.devices (id, organization_id, user_id, device_uuid, device_label, platform)
  VALUES (v_device, v_org, v_user, 'dev-uuid-01', 'Android Fiscal', 'android');

  INSERT INTO public.sync_batches (id, organization_id, event_id, device_id, idempotency_key, submitted_by_user_id, item_count)
  VALUES (v_batch, v_org, v_event, v_device, 'batch-key-01', v_user, 1);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.sync_batches (organization_id, event_id, device_id, idempotency_key, submitted_by_user_id, item_count)
    VALUES (v_org, v_event, v_device, 'batch-key-01', v_user, 1);
  EXCEPTION WHEN unique_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 008.2a: sync_batches permitiu idempotency_key duplicada.'; END IF;

  INSERT INTO public.sync_items (organization_id, event_id, batch_id, idempotency_key, operation_type, device_timestamp_utc, resolution_status, payload_snapshot)
  VALUES (v_org, v_event, v_batch, 'sync-item-01', 'passage', now(), 'applied', '{}'::jsonb);

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.sync_items (organization_id, event_id, batch_id, idempotency_key, operation_type, device_timestamp_utc, resolution_status, payload_snapshot)
    VALUES (v_org, v_event, v_batch, 'sync-item-01', 'passage', now(), 'applied', '{}'::jsonb);
  EXCEPTION WHEN unique_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 008.2b: sync_items permitiu chave idempotente duplicada.'; END IF;

  -- 3. Inscrição duplicada e pagamento duplicado bloqueados
  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.registrations (organization_id, event_id, rider_id, bib_number, status)
    VALUES (v_org, v_event, v_rider, '102', 'confirmed');
  EXCEPTION WHEN unique_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 008.3: Permitiu inscrição duplicada no mesmo evento.'; END IF;

  INSERT INTO public.payments (id, organization_id, event_id, idempotency_key, provider_name, provider_reference, gross_amount_cents, status)
  VALUES (v_pay, v_org, v_event, 'pix-key-01', 'pix_gateway', 'E2E-123', 10000, 'settled');

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.payments (organization_id, event_id, idempotency_key, provider_name, provider_reference, gross_amount_cents, status)
    VALUES (v_org, v_event, 'pix-key-01', 'pix_gateway', 'E2E-123', 10000, 'settled');
  EXCEPTION WHEN unique_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 008.4: Permitiu pagamento duplicado com mesma idempotency_key.'; END IF;

  -- 3b. Alocação acima do valor bruto do pagamento é bloqueada
  INSERT INTO public.financial_transactions (id, organization_id, event_id, registration_id, payment_id, idempotency_key, transaction_type, amount_cents, description)
  VALUES (v_tx, v_org, v_event, v_reg, v_pay, 'tx-alloc-overflow', 'payment', 10000, 'Pagamento');

  v_blocked := FALSE;
  BEGIN
    INSERT INTO public.financial_allocations (organization_id, event_id, payment_id, transaction_id, registration_id, allocated_cents)
    VALUES (v_org, v_event, v_pay, v_tx, v_reg, 12000);
  EXCEPTION WHEN check_violation THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 008.5: Permitiu alocação superior ao valor bruto do pagamento.'; END IF;

  -- 4. Verificação espacial PostGIS
  SELECT
    extensions.ST_IsValid(rv.route_geometry),
    extensions.ST_Length(rv.route_geometry::extensions.geography) / 1000.0
    INTO v_is_valid, v_route_km
  FROM public.route_versions rv
  WHERE rv.id = v_route;

  IF NOT v_is_valid OR v_route_km < 100 THEN
    RAISE EXCEPTION 'FALHA 008.6: Geometria inválida ou distância geodésica inesperada (% km).', v_route_km;
  END IF;

  SELECT extensions.ST_Distance(
    c.location_geog,
    extensions.ST_SetSRID(extensions.ST_MakePoint(-45.9010, -23.2000), 4326)::extensions.geography
  ) INTO v_dist_m
  FROM public.controls c
  WHERE c.id = v_ctrl;

  IF v_dist_m < 50 OR v_dist_m > 200 THEN
    RAISE EXCEPTION 'FALHA 008.7: Cálculo de distância PostGIS fora do intervalo esperado (% m).', v_dist_m;
  END IF;

  RAISE NOTICE 'PASSOU 008: Idempotência, alocações financeiras e PostGIS validados (extensão=% km, delta=% m).', round(v_route_km::numeric, 2), round(v_dist_m::numeric, 1);
END
$$;

ROLLBACK;
