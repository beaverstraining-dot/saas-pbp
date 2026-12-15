-- ============================================================================
-- Teste 001: Integridade Estrutural do Schema (47 Tabelas, Extensões, PKs, RLS, GiST e Buckets)
-- Execução controlada (somente leitura; não altera dados).
-- ============================================================================

DO $$
DECLARE
  v_expected_tables TEXT[] := ARRAY[
    'organizations', 'riders', 'rider_emergency_contacts', 'rider_auth_links', 'rider_claim_tokens',
    'organization_riders', 'saas_platform_admins',
    'roles', 'permissions', 'organization_roles', 'role_permissions', 'organization_role_permissions', 'memberships',
    'rule_sets', 'rule_versions', 'rule_parameters',
    'events', 'event_authorizations', 'event_staff',
    'files', 'route_versions', 'controls', 'control_assignments', 'control_windows',
    'registrations', 'registration_consents', 'checkins', 'start_records',
    'passage_records', 'passage_corrections', 'incidents', 'abandonments',
    'result_versions', 'result_reviews', 'homologation_submissions', 'homologation_confirmations',
    'qualification_editions', 'qualification_rules', 'rider_qualifications', 'qualification_items',
    'payments', 'financial_transactions', 'financial_allocations',
    'audit_logs', 'devices', 'sync_batches', 'sync_items'
  ];
  v_expected_buckets TEXT[] := ARRAY[
    'gpx-routes', 'control-evidences', 'sanction-proofs', 'financial-receipts', 'homologation-exports'
  ];
  v_tbl TEXT;
  v_bkt TEXT;
  v_missing TEXT[] := '{}';
  v_no_rls TEXT[] := '{}';
  v_no_pk TEXT[] := '{}';
  v_rls BOOLEAN;
  v_has_pk BOOLEAN;
  v_gist_count INTEGER;
  v_bkt_public BOOLEAN;
BEGIN
  -- 1. Verificar extensões obrigatórias
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis') THEN
    RAISE EXCEPTION 'FALHA 001: Extensão postgis não encontrada.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto') THEN
    RAISE EXCEPTION 'FALHA 001: Extensão pgcrypto não encontrada.';
  END IF;

  -- 2. Verificar existência, PK e RLS em todas as 47 tabelas previstas
  FOREACH v_tbl IN ARRAY v_expected_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NULL THEN
      v_missing := array_append(v_missing, v_tbl);
      CONTINUE;
    END IF;

    SELECT c.relrowsecurity INTO v_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_tbl;

    IF COALESCE(v_rls, FALSE) = FALSE THEN
      v_no_rls := array_append(v_no_rls, v_tbl);
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = v_tbl AND con.contype = 'p'
    ) INTO v_has_pk;

    IF NOT v_has_pk THEN
      v_no_pk := array_append(v_no_pk, v_tbl);
    END IF;
  END LOOP;

  IF array_length(v_missing, 1) > 0 THEN
    RAISE EXCEPTION 'FALHA 001: Tabelas ausentes: %', array_to_string(v_missing, ', ');
  END IF;
  IF array_length(v_no_rls, 1) > 0 THEN
    RAISE EXCEPTION 'FALHA 001: Tabelas sem RLS habilitado: %', array_to_string(v_no_rls, ', ');
  END IF;
  IF array_length(v_no_pk, 1) > 0 THEN
    RAISE EXCEPTION 'FALHA 001: Tabelas sem chave primária: %', array_to_string(v_no_pk, ', ');
  END IF;

  -- 3. Verificar índices GiST para geometrias/geografias PostGIS
  SELECT count(*) INTO v_gist_count
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexdef ILIKE '%USING gist%'
    AND tablename IN ('route_versions', 'controls', 'passage_records');

  IF v_gist_count < 3 THEN
    RAISE EXCEPTION 'FALHA 001: Esperados pelo menos 3 índices GiST espaciais, encontrados %.', v_gist_count;
  END IF;

  -- 4. Verificar buckets privados no Supabase Storage (quando o schema storage está presente)
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    FOREACH v_bkt IN ARRAY v_expected_buckets LOOP
      SELECT b.public INTO v_bkt_public
      FROM storage.buckets b
      WHERE b.id = v_bkt;

      IF v_bkt_public IS NULL THEN
        RAISE EXCEPTION 'FALHA 001: Bucket privado % ausente em storage.buckets.', v_bkt;
      END IF;
      IF v_bkt_public = TRUE THEN
        RAISE EXCEPTION 'FALHA 001: Bucket % não pode ser público.', v_bkt;
      END IF;
    END LOOP;
  END IF;

  RAISE NOTICE 'PASSOU 001: % tabelas validadas com PK, RLS, % índices GiST e buckets privados.', array_length(v_expected_tables, 1), v_gist_count;
END
$$;
