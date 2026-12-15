-- Schema PostgreSQL + PostGIS de referência para produção (Seção 8 da Especificação v1.0)
-- Inclui isolamento multi-tenant via tenant_id e Row Level Security (RLS).

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "postgis";

-- 1. Identidade e Multi-organização
CREATE TABLE tenants (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name TEXT NOT NULL,
  city_state TEXT NOT NULL,
  acp_code TEXT,
  authorization_status TEXT NOT NULL CHECK (authorization_status IN ('authorized_brm', 'pending_validation', 'amateur_only')),
  sanction_entity TEXT NOT NULL,
  sanction_reference TEXT NOT NULL,
  allow_brm BOOLEAN NOT NULL DEFAULT FALSE,
  allow_amateur BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Regras Normativas Versionadas (Seção 6.1)
CREATE TABLE rule_versions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  authority_name TEXT NOT NULL,
  scope TEXT NOT NULL,
  version_label TEXT NOT NULL UNIQUE,
  language TEXT NOT NULL DEFAULT 'pt-BR',
  published_at TIMESTAMPTZ NOT NULL,
  effective_from DATE NOT NULL,
  effective_until DATE,
  source_url TEXT NOT NULL,
  validation_state TEXT NOT NULL CHECK (validation_state IN ('draft', 'reviewed', 'approved_internally', 'confirmed_by_entity')),
  reviewed_by TEXT NOT NULL,
  reviewed_at TIMESTAMPTZ NOT NULL,
  parameters JSONB NOT NULL
);

-- 3. Ciclistas (Identidade Global - RF-003 / Seção 8.1)
CREATE TABLE riders (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  full_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  birth_date DATE NOT NULL,
  city_state TEXT NOT NULL,
  emergency_contact_name TEXT NOT NULL,
  emergency_contact_phone TEXT NOT NULL,
  participation_consent_at TIMESTAMPTZ NOT NULL,
  marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  retention_policy_until DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Eventos e Percursos GPX
CREATE TABLE events (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  context TEXT NOT NULL CHECK (context IN ('brm', 'amateur')),
  modality TEXT NOT NULL,
  nominal_distance_km NUMERIC(7,2) NOT NULL,
  date_local DATE NOT NULL,
  start_time_local TIME NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
  capacity INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'in_operation', 'closed', 'archived')),
  rule_version_id UUID NOT NULL REFERENCES rule_versions(id),
  sanction_status TEXT NOT NULL,
  sanction_reference TEXT NOT NULL,
  amateur_fee_cents INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE route_versions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  event_id UUID NOT NULL REFERENCES events(id),
  version_number INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  gpx_storage_key TEXT NOT NULL,
  geometry GEOMETRY(LineString, 4326),
  technical_distance_km NUMERIC(7,2) NOT NULL,
  elevation_gain_m INTEGER NOT NULL,
  justification TEXT NOT NULL,
  frozen BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE controls (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  event_id UUID NOT NULL REFERENCES events(id),
  order_index INTEGER NOT NULL,
  name TEXT NOT NULL,
  location_label TEXT NOT NULL,
  location_point GEOMETRY(Point, 4326),
  cumulative_km NUMERIC(7,2) NOT NULL,
  type TEXT NOT NULL,
  is_secret BOOLEAN NOT NULL DEFAULT FALSE,
  evidence_required TEXT NOT NULL,
  open_time_utc TIMESTAMPTZ NOT NULL,
  close_time_utc TIMESTAMPTZ NOT NULL,
  formula_version TEXT NOT NULL
);

-- 5. Inscrições e Operação Append-Only (RN-014 / RN-015)
CREATE TABLE registrations (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  event_id UUID NOT NULL REFERENCES events(id),
  rider_id UUID NOT NULL REFERENCES riders(id),
  bib_number TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  terms_accepted_at TIMESTAMPTZ NOT NULL,
  payment_status TEXT NOT NULL,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (event_id, rider_id)
);

CREATE TABLE passage_records (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  idempotency_key TEXT NOT NULL UNIQUE,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  event_id UUID NOT NULL REFERENCES events(id),
  control_id UUID NOT NULL REFERENCES controls(id),
  rider_id UUID NOT NULL REFERENCES riders(id),
  device_timestamp_utc TIMESTAMPTZ NOT NULL,
  server_received_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_timezone TEXT NOT NULL,
  origin TEXT NOT NULL,
  fiscal_name TEXT NOT NULL,
  device_id TEXT NOT NULL,
  evidence_type TEXT NOT NULL,
  evidence_note TEXT,
  anomaly_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  supersedes_passage_id UUID REFERENCES passage_records(id)
);

-- 6. Resultados, Homologação e Auditoria
CREATE TABLE result_calculations (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  event_id UUID NOT NULL REFERENCES events(id),
  rider_id UUID NOT NULL REFERENCES riders(id),
  elapsed_minutes INTEGER,
  internal_status TEXT NOT NULL,
  homologation_status TEXT NOT NULL,
  official_homologation_number TEXT,
  homologation_source_entity TEXT,
  homologation_confirmed_at TIMESTAMPTZ,
  last_calculated_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (event_id, rider_id)
);

CREATE TABLE audit_logs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  before_summary TEXT,
  after_summary TEXT,
  timestamp_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Row Level Security (Seção 9.2)
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE passage_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE result_calculations ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_events ON events
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);
