-- ============================================================================
-- Migration: 20261215000600_routes_controls.sql
-- Objetivo: Armazenamento privado de arquivos (GPX, comprovantes, evidências),
--           versionamento imutável de percursos com PostGIS LineString,
--           controles com Geography Point e janelas calculadas por regra.
-- ============================================================================

-- Metadados de arquivos armazenados em Object Storage privado (sem GPX XML em JSONB)
CREATE TABLE public.files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  file_category TEXT NOT NULL CHECK (file_category IN (
    'gpx_route', 'sanction_proof', 'control_evidence', 'homologation_export', 'rider_document', 'financial_receipt'
  )),
  storage_bucket TEXT NOT NULL CHECK (storage_bucket IN (
    'gpx-routes', 'control-evidences', 'sanction-proofs', 'financial-receipts', 'homologation-exports'
  )),
  storage_object_path TEXT NOT NULL CHECK (char_length(trim(storage_object_path)) >= 5),
  original_file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size BIGINT NOT NULL CHECK (byte_size > 0 AND byte_size <= 52428800),
  sha256_checksum TEXT NOT NULL CHECK (sha256_checksum ~ '^[a-fA-F0-9]{64}$'),
  uploaded_by_user_id UUID REFERENCES auth.users(id),
  retention_until DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (storage_bucket, storage_object_path),
  UNIQUE (organization_id, id)
);

CREATE INDEX idx_files_org_category ON public.files (organization_id, file_category);

CREATE TRIGGER trg_files_actor_uid
  BEFORE INSERT ON public.files
  FOR EACH ROW EXECUTE FUNCTION private.enforce_uploaded_by_uid();

-- Provisionamento idempotente dos buckets privados no Supabase Storage (sem alterar DDL gerenciada)
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES
      ('gpx-routes', 'gpx-routes', FALSE, 15728640, ARRAY['application/gpx+xml', 'application/xml', 'text/xml', 'application/octet-stream']),
      ('control-evidences', 'control-evidences', FALSE, 10485760, ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
      ('sanction-proofs', 'sanction-proofs', FALSE, 10485760, ARRAY['application/pdf', 'image/jpeg', 'image/png']),
      ('financial-receipts', 'financial-receipts', FALSE, 10485760, ARRAY['application/pdf', 'image/jpeg', 'image/png']),
      ('homologation-exports', 'homologation-exports', FALSE, 10485760, ARRAY['text/csv', 'application/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain'])
    ON CONFLICT (id) DO UPDATE
      SET public = FALSE,
          file_size_limit = EXCLUDED.file_size_limit,
          allowed_mime_types = EXCLUDED.allowed_mime_types;
  END IF;
END
$$;

-- Vincula comprovante documental de autorização de evento à tabela files
ALTER TABLE public.event_authorizations
  ADD CONSTRAINT fk_event_auth_proof_file
  FOREIGN KEY (organization_id, proof_file_id)
  REFERENCES public.files(organization_id, id)
  ON DELETE RESTRICT;

-- Versões de percurso GPX com geometria PostGIS e congelamento pós-encerramento (RF-006 / RF-007)
CREATE TABLE public.route_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  gpx_file_id UUID NOT NULL,
  route_geometry extensions.geometry(LineString, 4326) NOT NULL,
  technical_distance_km NUMERIC(7,2) NOT NULL CHECK (technical_distance_km > 0),
  elevation_gain_m INTEGER NOT NULL DEFAULT 0 CHECK (elevation_gain_m >= 0),
  point_count INTEGER NOT NULL CHECK (point_count >= 2),
  duplicate_points_detected INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_points_detected >= 0),
  distance_discrepancy_flag BOOLEAN NOT NULL DEFAULT FALSE,
  justification TEXT NOT NULL CHECK (char_length(trim(justification)) >= 3),
  is_frozen BOOLEAN NOT NULL DEFAULT FALSE,
  created_by_user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (event_id, version_number),
  UNIQUE (organization_id, event_id, id),
  CONSTRAINT fk_route_event
    FOREIGN KEY (organization_id, event_id)
    REFERENCES public.events(organization_id, id)
    ON DELETE CASCADE,
  CONSTRAINT fk_route_gpx_file
    FOREIGN KEY (organization_id, gpx_file_id)
    REFERENCES public.files(organization_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_route_versions_event ON public.route_versions (event_id, version_number DESC);
CREATE INDEX idx_route_versions_geom_gist ON public.route_versions USING GIST (route_geometry);

-- Impede alteração de rota congelada ou pertencente a evento encerrado
CREATE OR REPLACE FUNCTION private.guard_route_version_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_event_status TEXT;
BEGIN
  SELECT e.status INTO v_event_status
  FROM public.events e
  WHERE e.id = COALESCE(NEW.event_id, OLD.event_id);

  IF v_event_status IN ('closed', 'archived') THEN
    RAISE EXCEPTION 'RF-007: Percurso congelado em prova encerrada não pode ser alterado ou excluído.'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.is_frozen = TRUE THEN
    IF NEW.route_geometry IS DISTINCT FROM OLD.route_geometry
       OR NEW.technical_distance_km IS DISTINCT FROM OLD.technical_distance_km
       OR NEW.gpx_file_id IS DISTINCT FROM OLD.gpx_file_id THEN
      RAISE EXCEPTION 'RF-007: Versão de percurso congelada é imutável; publique uma nova versão.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' AND OLD.is_frozen = TRUE THEN
    RAISE EXCEPTION 'RF-007: Versão de percurso congelada não pode ser removida.'
      USING ERRCODE = '42501';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION private.guard_route_version_immutability() FROM PUBLIC;

CREATE TRIGGER trg_guard_route_version_immutability
  BEFORE INSERT OR UPDATE OR DELETE ON public.route_versions
  FOR EACH ROW EXECUTE FUNCTION private.guard_route_version_immutability();

-- Referência opcional da versão ativa do percurso em events
ALTER TABLE public.events
  ADD CONSTRAINT fk_events_active_route
  FOREIGN KEY (organization_id, id, active_route_version_id)
  REFERENCES public.route_versions(organization_id, event_id, id)
  DEFERRABLE INITIALLY DEFERRED;

-- Pontos de controle (humanos, autônomos, secretos, digitais) com Geography Point
CREATE TABLE public.controls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  route_version_id UUID,
  order_index INTEGER NOT NULL CHECK (order_index >= 1),
  name TEXT NOT NULL,
  location_label TEXT NOT NULL,
  location_geog extensions.geography(Point, 4326) NOT NULL,
  cumulative_km NUMERIC(7,2) NOT NULL CHECK (cumulative_km >= 0),
  control_type TEXT NOT NULL CHECK (control_type IN (
    'largada', 'controle_humano', 'controle_autonomo', 'controle_secreto', 'controle_digital', 'chegada'
  )),
  is_secret BOOLEAN NOT NULL DEFAULT FALSE,
  evidence_required TEXT NOT NULL CHECK (evidence_required IN (
    'cartao_passaporte', 'qr_digital', 'foto_recibo', 'assinatura_fiscal', 'gps_complementar'
  )),
  instructions TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (event_id, order_index),
  UNIQUE (organization_id, event_id, id),
  CONSTRAINT fk_controls_event
    FOREIGN KEY (organization_id, event_id)
    REFERENCES public.events(organization_id, id)
    ON DELETE CASCADE,
  CONSTRAINT fk_controls_route_version
    FOREIGN KEY (organization_id, event_id, route_version_id)
    REFERENCES public.route_versions(organization_id, event_id, id)
    ON DELETE SET NULL,
  CONSTRAINT chk_secret_control_flag CHECK (
    (control_type <> 'controle_secreto') OR (is_secret = TRUE)
  )
);

CREATE INDEX idx_controls_event ON public.controls (event_id, order_index);
CREATE INDEX idx_controls_geog_gist ON public.controls USING GIST (location_geog);

-- Alocação específica de fiscais/membros a pontos de controle (exigida para controles secretos)
CREATE TABLE public.control_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  control_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  assigned_by_user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (control_id, membership_id),
  CONSTRAINT fk_control_assign_control
    FOREIGN KEY (organization_id, event_id, control_id)
    REFERENCES public.controls(organization_id, event_id, id)
    ON DELETE CASCADE,
  CONSTRAINT fk_control_assign_membership
    FOREIGN KEY (organization_id, membership_id)
    REFERENCES public.memberships(organization_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_control_assignments_event ON public.control_assignments (event_id, control_id, is_active);
CREATE INDEX idx_control_assignments_membership ON public.control_assignments (membership_id, is_active);

-- Verifica se usuário autenticado pode ler/operar controle secreto (governança do evento OU atribuição explícita)
CREATE OR REPLACE FUNCTION private.can_access_secret_control(
  p_organization_id UUID,
  p_event_id UUID,
  p_control_id UUID
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    private.has_org_permission(p_organization_id, 'control.read_secret')
    AND (
      EXISTS (
        SELECT 1
        FROM public.memberships m
        JOIN public.roles r ON r.id = m.role_id
        WHERE m.organization_id = p_organization_id
          AND m.user_id = auth.uid()
          AND m.status = 'active'
          AND r.code IN ('org_admin', 'event_director', 'results_officer')
      )
      OR EXISTS (
        SELECT 1
        FROM public.control_assignments ca
        JOIN public.memberships m ON m.id = ca.membership_id
        WHERE ca.organization_id = p_organization_id
          AND ca.event_id = p_event_id
          AND ca.control_id = p_control_id
          AND ca.is_active = TRUE
          AND m.user_id = auth.uid()
          AND m.status = 'active'
      )
    );
$$;

REVOKE ALL ON FUNCTION private.can_access_secret_control(UUID, UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.can_access_secret_control(UUID, UUID, UUID) TO authenticated;

-- Janelas calculadas por versão de regra (RF-009)
CREATE TABLE public.control_windows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  event_id UUID NOT NULL,
  control_id UUID NOT NULL,
  rule_version_id UUID NOT NULL REFERENCES public.rule_versions(id) ON DELETE RESTRICT,
  formula_version TEXT NOT NULL,
  open_time_utc TIMESTAMPTZ NOT NULL,
  close_time_utc TIMESTAMPTZ NOT NULL,
  calculated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  UNIQUE (control_id),
  CONSTRAINT chk_control_window_range CHECK (close_time_utc >= open_time_utc),
  CONSTRAINT fk_control_windows_control
    FOREIGN KEY (organization_id, event_id, control_id)
    REFERENCES public.controls(organization_id, event_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_control_windows_event ON public.control_windows (event_id, open_time_utc);
