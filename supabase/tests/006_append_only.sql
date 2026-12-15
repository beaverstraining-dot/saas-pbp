-- ============================================================================
-- Teste 006: Imutabilidade e Tabelas Append-Only (RN-008, RN-015, RF-007, Seção 6.1)
-- Executa dentro de transação com ROLLBACK ao final.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_rule_set UUID := gen_random_uuid();
  v_rule_ver UUID := gen_random_uuid();
  v_event UUID := gen_random_uuid();
  v_file UUID := gen_random_uuid();
  v_route UUID := gen_random_uuid();
  v_ctrl UUID := gen_random_uuid();
  v_rider UUID := gen_random_uuid();
  v_reg UUID := gen_random_uuid();
  v_passage UUID := gen_random_uuid();
  v_audit UUID := gen_random_uuid();
  v_fin_tx UUID := gen_random_uuid();
  v_blocked BOOLEAN;
BEGIN
  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES (v_org, 'org-append-test', 'Clube Imutável', 'SP', '554001', 'authorized_brm', TRUE, 'imp@test.br');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-IMP-BRM', 'Regra Imutável', 'Teste');
  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-IMP-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Admin', 'Fórmula original');

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id)
  VALUES (v_event, v_org, 'Evento Imutável', 'amateur', 'Gravel', 120, DATE '2026-12-01', TIME '07:00', 100, 'in_operation', v_rule_ver);

  INSERT INTO public.files (id, organization_id, file_category, storage_bucket, storage_object_path, original_file_name, mime_type, byte_size, sha256_checksum)
  VALUES (v_file, v_org, 'gpx_route', 'private-routes', 'org/route.gpx', 'route.gpx', 'application/gpx+xml', 1024, repeat('a', 64));

  INSERT INTO public.route_versions (id, organization_id, event_id, version_number, gpx_file_id, route_geometry, technical_distance_km, point_count, justification, is_frozen)
  VALUES (v_route, v_org, v_event, 1, v_file, extensions.ST_GeomFromText('LINESTRING(-46.6 -23.5, -46.5 -23.4)', 4326), 120, 2, 'Inicial', TRUE);

  INSERT INTO public.controls (id, organization_id, event_id, order_index, name, location_label, location_geog, cumulative_km, control_type, evidence_required)
  VALUES (v_ctrl, v_org, v_event, 1, 'PC1', 'Km 60', extensions.ST_SetSRID(extensions.ST_MakePoint(-46.55, -23.45), 4326)::extensions.geography, 60, 'controle_digital', 'qr_digital');

  INSERT INTO public.riders (id, full_name, email, birth_date, city_state, participation_consent_at, retention_policy_until)
  VALUES (v_rider, 'Ciclista Imutável', 'imp@rider.br', DATE '1990-01-01', 'SP', now(), DATE '2031-01-01');

  INSERT INTO public.registrations (id, organization_id, event_id, rider_id, bib_number, status, payment_status, fee_cents)
  VALUES (v_reg, v_org, v_event, v_rider, '101', 'confirmed', 'paid', 15000);

  INSERT INTO public.passage_records (
    id, idempotency_key, organization_id, event_id, control_id, rider_id, bib_number,
    device_timestamp_utc, event_timezone, origin, recorded_by_name, device_id_label, evidence_type
  ) VALUES (
    v_passage, 'append-pas-1', v_org, v_event, v_ctrl, v_rider, '101',
    now(), 'America/Sao_Paulo', 'online_panel', 'Fiscal', 'DEV-1', 'qr_digital'
  );

  INSERT INTO public.audit_logs (id, organization_id, actor_name, actor_role, action, entity_type, entity_id, reason)
  VALUES (v_audit, v_org, 'Sistema', 'organizer', 'TEST', 'event', v_event::text, 'Registro inicial');

  INSERT INTO public.financial_transactions (id, organization_id, event_id, registration_id, idempotency_key, transaction_type, amount_cents, description)
  VALUES (v_fin_tx, v_org, v_event, v_reg, 'append-fin-1', 'payment', 15000, 'Pagamento inscrição');

  -- 1. Bloquear UPDATE e DELETE em passage_records
  v_blocked := FALSE;
  BEGIN
    UPDATE public.passage_records SET evidence_note = 'Adulterado' WHERE id = v_passage;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.1: Permitiu UPDATE em passage_records.'; END IF;

  v_blocked := FALSE;
  BEGIN
    DELETE FROM public.passage_records WHERE id = v_passage;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.2: Permitiu DELETE em passage_records.'; END IF;

  -- 2. Bloquear UPDATE/DELETE em audit_logs e financial_transactions
  v_blocked := FALSE;
  BEGIN
    DELETE FROM public.audit_logs WHERE id = v_audit;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.3: Permitiu DELETE em audit_logs.'; END IF;

  v_blocked := FALSE;
  BEGIN
    UPDATE public.financial_transactions SET amount_cents = 1 WHERE id = v_fin_tx;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.4: Permitiu UPDATE em financial_transactions.'; END IF;

  -- 3. Bloquear alteração de rule_versions já confirmada
  v_blocked := FALSE;
  BEGIN
    UPDATE public.rule_versions SET formula_notes = 'Alterada silenciosamente' WHERE id = v_rule_ver;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.5: Permitiu alterar regra confirmada.'; END IF;

  -- 4. Bloquear alteração de route_versions congelada e de evento após encerramento
  v_blocked := FALSE;
  BEGIN
    UPDATE public.route_versions SET technical_distance_km = 999 WHERE id = v_route;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.6: Permitiu alterar rota congelada.'; END IF;

  UPDATE public.events SET status = 'closed', closed_at = now() WHERE id = v_event;
  v_blocked := FALSE;
  BEGIN
    UPDATE public.events SET nominal_distance_km = 200 WHERE id = v_event;
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := TRUE;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'FALHA 006.7: Permitiu alterar evento encerrado.'; END IF;

  RAISE NOTICE 'PASSOU 006: Todas as travas append-only e de imutabilidade funcionaram.';
END
$$;

ROLLBACK;
