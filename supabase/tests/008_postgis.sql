-- ============================================================================
-- Teste 008: Integridade Espacial PostGIS (LineString, Geography Point, Distância e GiST)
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
  v_route_km DOUBLE PRECISION;
  v_dist_m DOUBLE PRECISION;
  v_is_valid BOOLEAN;
BEGIN
  INSERT INTO public.organizations (id, slug, name, city_state, acp_code, authorization_status, allow_brm, contact_email)
  VALUES (v_org, 'org-postgis', 'Clube PostGIS', 'SP', '556001', 'authorized_brm', TRUE, 'geo@test.br');

  INSERT INTO public.rule_sets (id, authority_name, scope, code, name, description)
  VALUES (v_rule_set, 'ACP', 'BRM', 'TEST-GEO', 'Regra Geo', 'Teste');
  INSERT INTO public.rule_versions (id, rule_set_id, version_label, effective_from, source_document_url, validation_state, reviewed_by_name, formula_notes)
  VALUES (v_rule_ver, v_rule_set, 'TEST-GEO-v1', DATE '2026-01-01', 'https://example.org', 'confirmed_by_entity', 'Admin', 'Teste');

  INSERT INTO public.events (id, organization_id, name, context, modality, nominal_distance_km, date_local, start_time_local, capacity, status, rule_version_id)
  VALUES (v_event, v_org, 'BRM 200 PostGIS', 'brm', 'BRM 200', 200, DATE '2027-03-01', TIME '06:00', 100, 'published', v_rule_ver);

  INSERT INTO public.files (id, organization_id, file_category, storage_bucket, storage_object_path, original_file_name, mime_type, byte_size, sha256_checksum)
  VALUES (v_file, v_org, 'gpx_route', 'private-routes', 'geo/brm200.gpx', 'brm200.gpx', 'application/gpx+xml', 2048, repeat('b', 64));

  -- Traçado real entre São Paulo (-46.6333, -23.5505) e Campos do Jordão (-45.5913, -22.7394)
  INSERT INTO public.route_versions (id, organization_id, event_id, version_number, gpx_file_id, route_geometry, technical_distance_km, point_count, justification)
  VALUES (
    v_route, v_org, v_event, 1, v_file,
    extensions.ST_GeomFromText('LINESTRING(-46.6333 -23.5505, -45.9000 -23.2000, -45.5913 -22.7394)', 4326),
    142.5, 3, 'Teste PostGIS'
  );

  INSERT INTO public.controls (id, organization_id, event_id, order_index, name, location_label, location_geog, cumulative_km, control_type, evidence_required)
  VALUES (
    v_ctrl, v_org, v_event, 1, 'PC1 São José', 'Km 78',
    extensions.ST_SetSRID(extensions.ST_MakePoint(-45.9000, -23.2000), 4326)::extensions.geography,
    78.0, 'controle_humano', 'cartao_passaporte'
  );

  SELECT
    extensions.ST_IsValid(rv.route_geometry),
    extensions.ST_Length(rv.route_geometry::extensions.geography) / 1000.0
    INTO v_is_valid, v_route_km
  FROM public.route_versions rv
  WHERE rv.id = v_route;

  IF NOT v_is_valid OR v_route_km < 100 THEN
    RAISE EXCEPTION 'FALHA 008.1: Geometria inválida ou distância geodésica inesperada (% km).', v_route_km;
  END IF;

  -- Distância entre o controle e um ponto GPS capturado a ~110m de distância
  SELECT extensions.ST_Distance(
    c.location_geog,
    extensions.ST_SetSRID(extensions.ST_MakePoint(-45.9010, -23.2000), 4326)::extensions.geography
  ) INTO v_dist_m
  FROM public.controls c
  WHERE c.id = v_ctrl;

  IF v_dist_m < 50 OR v_dist_m > 200 THEN
    RAISE EXCEPTION 'FALHA 008.2: Cálculo de distância PostGIS fora do intervalo esperado (% m).', v_dist_m;
  END IF;

  RAISE NOTICE 'PASSOU 008: PostGIS validado (extensão=%, distância=% km, delta controle=% m).', round(v_route_km::numeric, 2), round(v_route_km::numeric, 2), round(v_dist_m::numeric, 1);
END
$$;

ROLLBACK;
