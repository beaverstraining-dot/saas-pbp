import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createApp } from '../server.ts';

type Row = Record<string, unknown>;

interface MockAuthUser {
  id: string;
  email: string;
  user_metadata: Record<string, unknown>;
  email_confirmed_at: string | null;
  created_at: string;
  last_sign_in_at: string | null;
}

class InMemorySupabaseMock {
  usersByToken = new Map<string, MockAuthUser>();
  authUsers: MockAuthUser[] = [];
  tables: Record<string, Row[]> = {
    organizations: [],
    roles: [],
    permissions: [],
    role_permissions: [],
    organization_roles: [],
    organization_role_permissions: [],
    memberships: [],
    saas_platform_admins: [],
    rider_auth_links: [],
    riders: [],
    rider_emergency_contacts: [],
    organization_riders: [],
    rule_sets: [],
    rule_versions: [],
    rule_parameters: [],
    qualification_editions: [],
    qualification_rules: [],
    events: [],
    event_authorizations: [],
    route_versions: [],
    controls: [],
    control_windows: [],
    control_assignments: [],
    registrations: [],
    checkins: [],
    start_records: [],
    passage_records: [],
    incidents: [],
    abandonments: [],
    result_versions: [],
    result_reviews: [],
    homologation_submissions: [],
    homologation_confirmations: [],
    financial_transactions: [],
    payments: [],
    files: [],
    audit_logs: [],
  };
  storageObjects = new Map<string, string>();
  seq = 1;

  addUser(token: string, user: MockAuthUser) {
    this.usersByToken.set(token, user);
    this.authUsers.push(user);
  }

  auth = {
    getUser: async (token: string) => {
      const user = this.usersByToken.get(token);
      if (!user) {
        return { data: { user: null }, error: { message: 'Invalid JWT' } };
      }
      return { data: { user }, error: null };
    },
    admin: {
      listUsers: async ({ page = 1, perPage = 200 }: { page?: number; perPage?: number } = {}) => {
        const start = (page - 1) * perPage;
        return {
          data: { users: this.authUsers.slice(start, start + perPage) },
          error: null,
        };
      },
    },
  };

  storage = {
    from: (bucket: string) => ({
      upload: async (objectPath: string, body: Buffer | string) => {
        const text = typeof body === 'string' ? body : body.toString('utf8');
        this.storageObjects.set(`${bucket}:${objectPath}`, text);
        return { data: { path: objectPath }, error: null };
      },
      download: async (objectPath: string) => {
        const text = this.storageObjects.get(`${bucket}:${objectPath}`);
        if (text === undefined) {
          return { data: null, error: { message: 'Not found' } };
        }
        return {
          data: { text: async () => text },
          error: null,
        };
      },
      createSignedUrl: async (objectPath: string, expiresIn: number) => ({
        data: {
          signedUrl: `https://signed.example/${bucket}/${encodeURIComponent(objectPath)}?exp=${expiresIn}`,
        },
        error: null,
      }),
    }),
  };

  from(tableName: string) {
    const mock = this;
    const rowsRef = mock.tables[tableName];
    if (!rowsRef) {
      throw new Error(`Mock table not initialized: ${tableName}`);
    }

    type Predicate = (row: Row) => boolean;
    const predicates: Predicate[] = [];
    let op: 'select' | 'insert' | 'update' | 'upsert' = 'select';
    let payload: unknown = null;
    let upsertConflictKey: string | null = null;
    let orderBy: { col: string; ascending: boolean } | null = null;
    let limitCount: number | null = null;
    let singleMode: 'none' | 'single' | 'maybeSingle' = 'none';

    const builder = {
      select(_columns?: string) {
        // Reject PostgREST composite-FK resource embedding syntax if accidentally reintroduced
        if (_columns && _columns.includes(':organization_role_id(')) {
          throw new Error(
            "Could not find a relationship between 'memberships' and 'organization_role_id' in the schema cache",
          );
        }
        return builder;
      },
      insert(data: Row | Row[]) {
        op = 'insert';
        payload = data;
        return builder;
      },
      update(data: Row) {
        op = 'update';
        payload = data;
        return builder;
      },
      upsert(data: Row | Row[], opts?: { onConflict?: string }) {
        op = 'upsert';
        payload = data;
        upsertConflictKey = opts?.onConflict || null;
        return builder;
      },
      eq(col: string, val: unknown) {
        predicates.push((r) => r[col] === val);
        return builder;
      },
      neq(col: string, val: unknown) {
        predicates.push((r) => r[col] !== val);
        return builder;
      },
      in(col: string, vals: unknown[]) {
        predicates.push((r) => vals.includes(r[col]));
        return builder;
      },
      is(col: string, val: unknown) {
        predicates.push((r) => (val === null ? r[col] == null : r[col] === val));
        return builder;
      },
      gt(col: string, val: unknown) {
        predicates.push((r) => String(r[col] ?? '') > String(val));
        return builder;
      },
      ilike(col: string, val: string) {
        predicates.push((r) => String(r[col] ?? '').toLowerCase() === val.toLowerCase());
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderBy = { col, ascending: opts?.ascending !== false };
        return builder;
      },
      limit(n: number) {
        limitCount = n;
        return builder;
      },
      single() {
        singleMode = 'single';
        return builder;
      },
      maybeSingle() {
        singleMode = 'maybeSingle';
        return builder;
      },
      then<TResult1 = unknown, TResult2 = never>(
        onfulfilled?: ((value: { data: unknown; error: { message: string } | null }) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return execute().then(onfulfilled, onrejected);
      },
    };

    async function execute(): Promise<{ data: unknown; error: { message: string } | null }> {
      const matches = (row: Row) => predicates.every((fn) => fn(row));

      if (op === 'insert') {
        const items = (Array.isArray(payload) ? payload : [payload]) as Row[];
        const inserted: Row[] = [];
        for (const item of items) {
          const next: Row = {
            id: item.id || `00000000-0000-4000-8000-${String(mock.seq++).padStart(12, '0')}`,
            created_at: item.created_at || new Date().toISOString(),
            updated_at: item.updated_at || new Date().toISOString(),
            ...item,
          };
          rowsRef.push(next);
          inserted.push({ ...next });
        }
        return formatResult(inserted);
      }

      if (op === 'upsert') {
        const items = (Array.isArray(payload) ? payload : [payload]) as Row[];
        const conflictCols = (upsertConflictKey || '')
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean);
        const saved: Row[] = [];
        for (const item of items) {
          const existing =
            conflictCols.length > 0
              ? rowsRef.find((r) => conflictCols.every((c) => r[c] === item[c]))
              : undefined;
          if (existing) {
            Object.assign(existing, item, { updated_at: new Date().toISOString() });
            saved.push({ ...existing });
          } else {
            const next: Row = {
              id: item.id || `00000000-0000-4000-8000-${String(mock.seq++).padStart(12, '0')}`,
              created_at: item.created_at || new Date().toISOString(),
              updated_at: item.updated_at || new Date().toISOString(),
              ...item,
            };
            rowsRef.push(next);
            saved.push({ ...next });
          }
        }
        return formatResult(saved);
      }

      if (op === 'update') {
        const patch = payload as Row;
        const updated: Row[] = [];
        for (const row of rowsRef) {
          if (matches(row)) {
            Object.assign(row, patch, { updated_at: new Date().toISOString() });
            updated.push({ ...row });
          }
        }
        return formatResult(updated);
      }

      let result = rowsRef.filter(matches).map((r) => ({ ...r }));
      if (orderBy) {
        const { col, ascending } = orderBy;
        result.sort((a, b) => {
          const av = String(a[col] ?? '');
          const bv = String(b[col] ?? '');
          return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (limitCount != null) {
        result = result.slice(0, limitCount);
      }
      return formatResult(result);
    }

    function formatResult(rows: Row[]): { data: unknown; error: { message: string } | null } {
      if (singleMode === 'single') {
        if (rows.length !== 1) {
          return { data: null, error: { message: 'Row not found or multiple rows returned' } };
        }
        return { data: rows[0], error: null };
      }
      if (singleMode === 'maybeSingle') {
        return { data: rows[0] ?? null, error: null };
      }
      return { data: rows, error: null };
    }

    return builder;
  }
}

function seedFixture(): InMemorySupabaseMock {
  const db = new InMemorySupabaseMock();

  const ids = {
    founderUser: '11111111-1111-4111-8111-111111111111',
    noOrgUser: '22222222-2222-4222-8222-222222222222',
    orgAUser: '33333333-3333-4333-8333-333333333333',
    customRoleUser: '44444444-4444-4444-8444-444444444444',
    suspendedOrgUser: '55555555-5555-4555-8555-555555555555',
    secondaryAdminUser: '66666666-6666-4666-8666-666666666666',
    orgA: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    orgB: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    orgSuspended: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    roleOrgAdmin: 'd1111111-1111-4111-8111-111111111111',
    roleFiscal: 'd2222222-2222-4222-8222-222222222222',
    customOrgRoleA: 'e1111111-1111-4111-8111-111111111111',
    permEventRead: 'f1000000-0000-4000-8000-000000000001',
    permEventWrite: 'f1000000-0000-4000-8000-000000000002',
    permHomologExport: 'f1000000-0000-4000-8000-000000000003',
    permResultRead: 'f1000000-0000-4000-8000-000000000004',
    permAuditRead: 'f1000000-0000-4000-8000-000000000005',
    permPassageWrite: 'f1000000-0000-4000-8000-000000000006',
    ruleSet: 'a0100000-0000-4000-8000-000000000001',
    ruleVersion: 'a0200000-0000-4000-8000-000000000001',
    eventA: 'e0100000-0000-4000-8000-000000000001',
    eventAClosed: 'e0100000-0000-4000-8000-000000000002',
    eventB: 'e0200000-0000-4000-8000-000000000001',
    rider1: 'r0100000-0000-4000-8000-000000000001',
    regA: 'rg010000-0000-4000-8000-000000000001',
    regB: 'rg020000-0000-4000-8000-000000000001',
    rvB: 'rv020000-0000-4000-8000-000000000001',
    fileB: 'fi020000-0000-4000-8000-000000000001',
  };

  db.addUser('tok-founder', {
    id: ids.founderUser,
    email: 'beaverstraining@gmail.com',
    user_metadata: { full_name: 'Beavers Training Founder' },
    email_confirmed_at: '2026-12-15T10:00:00Z',
    created_at: '2026-12-15T10:00:00Z',
    last_sign_in_at: '2026-12-18T08:00:00Z',
  });
  db.addUser('tok-noorg', {
    id: ids.noOrgUser,
    email: 'ciclista.novo@example.com',
    user_metadata: { full_name: 'Ciclista Sem Vínculo' },
    email_confirmed_at: '2026-12-16T10:00:00Z',
    created_at: '2026-12-16T10:00:00Z',
    last_sign_in_at: '2026-12-18T07:00:00Z',
  });
  db.addUser('tok-orga', {
    id: ids.orgAUser,
    email: 'diretor.a@example.com',
    user_metadata: { full_name: 'Diretor Clube A' },
    email_confirmed_at: '2026-12-16T10:00:00Z',
    created_at: '2026-12-16T10:00:00Z',
    last_sign_in_at: '2026-12-18T07:30:00Z',
  });
  db.addUser('tok-custom', {
    id: ids.customRoleUser,
    email: 'custom.role@example.com',
    user_metadata: { full_name: 'Coordenador Customizado' },
    email_confirmed_at: '2026-12-16T10:00:00Z',
    created_at: '2026-12-16T10:00:00Z',
    last_sign_in_at: null,
  });
  db.addUser('tok-suspended-org', {
    id: ids.suspendedOrgUser,
    email: 'staff.suspenso@example.com',
    user_metadata: { full_name: 'Staff Org Suspensa' },
    email_confirmed_at: null,
    created_at: '2026-12-17T10:00:00Z',
    last_sign_in_at: null,
  });
  db.addUser('tok-secondary-admin', {
    id: ids.secondaryAdminUser,
    email: 'suporte.saas@example.com',
    user_metadata: { full_name: 'Suporte SaaS Secundário' },
    email_confirmed_at: '2026-12-17T11:00:00Z',
    created_at: '2026-12-17T11:00:00Z',
    last_sign_in_at: '2026-12-18T06:00:00Z',
  });

  db.tables.saas_platform_admins.push({
    user_id: ids.founderUser,
    is_active: true,
    granted_by: null,
    reason: 'Bootstrap oficial do administrador fundador beaverstraining@gmail.com',
    created_at: '2026-12-15T10:00:00Z',
    updated_at: '2026-12-15T10:00:00Z',
  });

  db.tables.organizations.push(
    {
      id: ids.orgA,
      slug: 'audax-sul',
      name: 'Audax Sul Randonneurs',
      city_state: 'Curitiba / PR',
      acp_code: '650001',
      authorization_status: 'authorized_brm',
      sanction_entity: 'ACP / Randonneurs Brasil',
      sanction_reference: 'RB-2026-01',
      allow_brm: true,
      allow_amateur: true,
      contact_email: 'contato@audaxsul.org.br',
      is_active: true,
      created_at: '2026-12-15T10:00:00Z',
    },
    {
      id: ids.orgB,
      slug: 'audax-norte',
      name: 'Audax Norte Cycling',
      city_state: 'Manaus / AM',
      acp_code: '650002',
      authorization_status: 'authorized_brm',
      sanction_entity: 'ACP / Randonneurs Brasil',
      sanction_reference: 'RB-2026-02',
      allow_brm: true,
      allow_amateur: true,
      contact_email: 'contato@audaxnorte.org.br',
      is_active: true,
      created_at: '2026-12-15T10:00:00Z',
    },
    {
      id: ids.orgSuspended,
      slug: 'clube-suspenso',
      name: 'Clube Suspenso Temporariamente',
      city_state: 'Campinas / SP',
      acp_code: null,
      authorization_status: 'suspended',
      sanction_entity: 'Organização Local',
      sanction_reference: 'LOC-01',
      allow_brm: false,
      allow_amateur: true,
      contact_email: 'suspenso@clube.org.br',
      is_active: true,
      created_at: '2026-12-15T10:00:00Z',
    },
  );

  db.tables.roles.push(
    { id: ids.roleOrgAdmin, code: 'org_admin', name: 'Administrador da Organização' },
    { id: ids.roleFiscal, code: 'control_fiscal', name: 'Fiscal de Controle' },
  );

  db.tables.permissions.push(
    { id: ids.permEventRead, code: 'event.read' },
    { id: ids.permEventWrite, code: 'event.write' },
    { id: ids.permHomologExport, code: 'homologation.export' },
    { id: ids.permResultRead, code: 'result.read' },
    { id: ids.permAuditRead, code: 'audit.read' },
    { id: ids.permPassageWrite, code: 'passage.write' },
  );

  db.tables.role_permissions.push(
    { role_id: ids.roleOrgAdmin, permission_id: ids.permEventRead },
    { role_id: ids.roleOrgAdmin, permission_id: ids.permEventWrite },
    { role_id: ids.roleOrgAdmin, permission_id: ids.permHomologExport },
    { role_id: ids.roleOrgAdmin, permission_id: ids.permResultRead },
    { role_id: ids.roleOrgAdmin, permission_id: ids.permAuditRead },
    { role_id: ids.roleFiscal, permission_id: ids.permEventRead },
    { role_id: ids.roleFiscal, permission_id: ids.permPassageWrite },
  );

  db.tables.organization_roles.push({
    id: ids.customOrgRoleA,
    organization_id: ids.orgA,
    role_id: ids.roleFiscal,
    display_name: 'Coordenador de PC Especial',
    is_active: true,
  });

  // Custom override grants event.read + result.read (instead of passage.write)
  db.tables.organization_role_permissions.push(
    {
      organization_id: ids.orgA,
      organization_role_id: ids.customOrgRoleA,
      permission_id: ids.permEventRead,
    },
    {
      organization_id: ids.orgA,
      organization_role_id: ids.customOrgRoleA,
      permission_id: ids.permResultRead,
    },
  );

  db.tables.memberships.push(
    {
      id: 'm1000000-0000-4000-8000-000000000001',
      organization_id: ids.orgA,
      user_id: ids.orgAUser,
      role_id: ids.roleOrgAdmin,
      organization_role_id: null,
      status: 'active',
      created_at: '2026-12-16T10:00:00Z',
    },
    {
      id: 'm2000000-0000-4000-8000-000000000002',
      organization_id: ids.orgA,
      user_id: ids.customRoleUser,
      role_id: ids.roleFiscal,
      organization_role_id: ids.customOrgRoleA,
      status: 'active',
      created_at: '2026-12-16T10:00:00Z',
    },
    {
      id: 'm3000000-0000-4000-8000-000000000003',
      organization_id: ids.orgSuspended,
      user_id: ids.suspendedOrgUser,
      role_id: ids.roleOrgAdmin,
      organization_role_id: null,
      status: 'active',
      created_at: '2026-12-17T10:00:00Z',
    },
  );

  db.tables.rule_sets.push({
    id: ids.ruleSet,
    authority_name: 'ACP',
    scope: 'BRM',
    code: 'ACP_BRM_2027',
    name: 'ACP BRM 2027',
  });
  db.tables.rule_versions.push({
    id: ids.ruleVersion,
    rule_set_id: ids.ruleSet,
    version_label: 'ACP-BRM-2027-v1',
    language: 'pt-BR',
    published_at: '2026-12-01T00:00:00Z',
    effective_from: '2026-11-01',
    effective_until: null,
    source_document_url: 'https://www.randonneursbrasil.org/regulamento-brm/',
    validation_state: 'confirmed_by_entity',
    reviewed_by_name: 'Comissão BRM',
    reviewed_at: '2026-12-01T00:00:00Z',
    formula_notes: 'Limites oficiais BRM.',
  });
  db.tables.rule_parameters.push(
    {
      rule_version_id: ids.ruleVersion,
      param_key: 'distances_km',
      json_value: [200, 300, 400, 600, 1000],
    },
    {
      rule_version_id: ids.ruleVersion,
      param_key: 'max_hours_by_distance',
      json_value: { '200': 13.5, '300': 20, '400': 27, '600': 40, '1000': 75 },
    },
  );

  db.tables.qualification_editions.push(
    {
      id: 'qe-pbp',
      edition_code: 'PBP-2027',
      modality_scope: 'PBP',
      window_start_date: '2026-11-01',
      window_end_date: '2027-06-30',
      reference_event_date: '2027-08-22',
    },
    {
      id: 'qe-sr',
      edition_code: 'SR-2026',
      modality_scope: 'Super Randonneur',
      window_start_date: '2026-01-01',
      window_end_date: '2026-12-31',
      reference_event_date: '2026-12-31',
    },
  );

  db.tables.events.push(
    {
      id: ids.eventA,
      organization_id: ids.orgA,
      name: 'BRM 200km Serra da Graciosa',
      context: 'brm',
      modality: 'BRM_200',
      nominal_distance_km: 200,
      date_local: '2027-03-14',
      start_time_local: '06:00:00',
      timezone: 'America/Sao_Paulo',
      capacity: 150,
      status: 'published',
      rule_version_id: ids.ruleVersion,
      categories: ['BRM Único'],
      amateur_fee_cents: 0,
      created_at: '2026-12-16T10:00:00Z',
    },
    {
      id: ids.eventAClosed,
      organization_id: ids.orgA,
      name: 'BRM 300km Campos Gerais (Encerrado)',
      context: 'brm',
      modality: 'BRM_300',
      nominal_distance_km: 300,
      date_local: '2026-11-10',
      start_time_local: '05:00:00',
      timezone: 'America/Sao_Paulo',
      capacity: 100,
      status: 'closed',
      rule_version_id: ids.ruleVersion,
      categories: ['BRM Único'],
      amateur_fee_cents: 0,
      created_at: '2026-11-01T10:00:00Z',
    },
    {
      id: ids.eventB,
      organization_id: ids.orgB,
      name: 'BRM 200km Amazônia',
      context: 'brm',
      modality: 'BRM_200',
      nominal_distance_km: 200,
      date_local: '2027-04-10',
      start_time_local: '06:00:00',
      timezone: 'America/Manaus',
      capacity: 80,
      status: 'published',
      rule_version_id: ids.ruleVersion,
      categories: ['BRM Único'],
      amateur_fee_cents: 0,
      created_at: '2026-12-16T10:00:00Z',
    },
  );

  db.tables.event_authorizations.push(
    {
      id: 'ea1',
      organization_id: ids.orgA,
      event_id: ids.eventA,
      issuing_entity: 'ACP / Randonneurs Brasil',
      external_reference_code: 'ACP-650001-2027',
      sanction_status: 'verified_official',
    },
    {
      id: 'ea2',
      organization_id: ids.orgB,
      event_id: ids.eventB,
      issuing_entity: 'ACP / Randonneurs Brasil',
      external_reference_code: 'ACP-650002-2027',
      sanction_status: 'verified_official',
    },
  );

  db.tables.riders.push({
    id: ids.rider1,
    full_name: 'Ciclista Teste PBP',
    email: 'ciclista@example.com',
    birth_date: '1990-05-10',
    city_state: 'Curitiba / PR',
    home_club_name: 'Audax Sul',
    participation_consent_at: '2026-12-15T10:00:00Z',
    marketing_opt_in: false,
    retention_policy_until: '2031-12-15',
  });

  db.tables.registrations.push(
    {
      id: ids.regA,
      organization_id: ids.orgA,
      event_id: ids.eventA,
      rider_id: ids.rider1,
      bib_number: '101',
      category: 'BRM Único',
      status: 'confirmed',
      terms_accepted_at: '2026-12-16T10:00:00Z',
      payment_status: 'not_applicable_brm',
      fee_cents: 0,
      created_at: '2026-12-16T10:00:00Z',
    },
    {
      id: ids.regB,
      organization_id: ids.orgB,
      event_id: ids.eventB,
      rider_id: ids.rider1,
      bib_number: '202',
      category: 'BRM Único',
      status: 'confirmed',
      terms_accepted_at: '2026-12-16T10:00:00Z',
      payment_status: 'not_applicable_brm',
      fee_cents: 0,
      created_at: '2026-12-16T10:00:00Z',
    },
  );

  db.tables.result_versions.push({
    id: ids.rvB,
    organization_id: ids.orgB,
    event_id: ids.eventB,
    registration_id: ids.regB,
    rider_id: ids.rider1,
    is_current: true,
    result_stage: 'validated_by_organizer',
    operational_outcome: 'finished',
    elapsed_minutes: 615,
    max_allowed_minutes: 810,
    controls_passed_count: 3,
    total_required_controls: 3,
    missing_control_names: [],
    anomalies: [],
    calculated_at_utc: '2027-04-10T16:15:00Z',
  });

  db.tables.files.push({
    id: ids.fileB,
    organization_id: ids.orgB,
    file_category: 'evidence_photo',
    storage_bucket: 'evidence-files',
    storage_object_path: `${ids.orgB}/${ids.eventB}/pc1.jpg`,
    original_file_name: 'pc1.jpg',
    mime_type: 'image/jpeg',
    byte_size: 1024,
    sha256_checksum: 'abc',
  });

  return db;
}

async function withTestServer(
  db: InMemorySupabaseMock,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = createApp({ adminClientOverride: db as unknown as SupabaseClient });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

test('RBAC 1-3: unauthenticated fails 401; 0-org user succeeds cleanly without schema-cache error; custom org role & suspended org enforced', async () => {
  const db = seedFixture();
  await withTestServer(db, async (baseUrl) => {
    // 1. Missing or invalid JWT rejected
    const unauthRes = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(unauthRes.status, 401);

    // 2. Authenticated user with 0 memberships returns 200 without PostgREST relationship errors
    const noOrgMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer tok-noorg' },
    });
    assert.equal(noOrgMe.status, 200);
    const noOrgPayload = (await noOrgMe.json()) as {
      isSaasAdmin: boolean;
      memberships: unknown[];
      effectiveRole: string;
    };
    assert.equal(noOrgPayload.isSaasAdmin, false);
    assert.deepEqual(noOrgPayload.memberships, []);
    assert.equal(noOrgPayload.effectiveRole, 'rider');

    const noOrgBoot = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { Authorization: 'Bearer tok-noorg' },
    });
    assert.equal(noOrgBoot.status, 200);
    const bootJson = (await noOrgBoot.json()) as { tenants: Array<{ id: string }>; events: unknown[] };
    // Suspended org is hidden from non-superadmins
    assert.equal(
      bootJson.tenants.some((t) => t.id === 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
      false,
    );
    assert.ok(bootJson.events.length >= 2);

    // 3. Custom organization_role_id overrides base role permissions and resolves roleDisplayName cleanly
    const customMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer tok-custom' },
    });
    assert.equal(customMe.status, 200);
    const customJson = (await customMe.json()) as {
      memberships: Array<{
        roleCode: string;
        roleDisplayName: string;
        organizationRoleId: string | null;
        permissions: string[];
      }>;
      permissions: string[];
    };
    assert.equal(customJson.memberships.length, 1);
    assert.equal(customJson.memberships[0].roleDisplayName, 'Coordenador de PC Especial');
    assert.equal(
      customJson.memberships[0].organizationRoleId,
      'e1111111-1111-4111-8111-111111111111',
    );
    assert.deepEqual(customJson.permissions.sort(), ['event.read', 'result.read']);

    // 4. Member whose organization is suspended loses active membership permissions
    const suspMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer tok-suspended-org' },
    });
    assert.equal(suspMe.status, 200);
    const suspJson = (await suspMe.json()) as {
      memberships: unknown[];
      effectiveRole: string;
    };
    assert.deepEqual(suspJson.memberships, []);
    assert.equal(suspJson.effectiveRole, 'rider');
  });
});

test('RBAC 4-7: cross-tenant isolation, header spoofing protection, and non-superadmin denial on /api/admin/*', async () => {
  const db = seedFixture();
  await withTestServer(db, async (baseUrl) => {
    // Spoofed headers on Org A staff targeting Org B -> 403
    const crossTenantMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: {
        Authorization: 'Bearer tok-orga',
        'x-organization-id': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'x-actor-role': 'saas_admin',
      },
    });
    assert.equal(crossTenantMe.status, 403);

    // Cross-tenant export & private file signed URL blocked with 403
    const crossExport = await fetch(`${baseUrl}/api/events/e0200000-0000-4000-8000-000000000001/homologation/export`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-orga' },
    });
    assert.equal(crossExport.status, 403);

    const crossFile = await fetch(`${baseUrl}/api/files/fi020000-0000-4000-8000-000000000001/signed-url`, {
      headers: { Authorization: 'Bearer tok-orga' },
    });
    assert.equal(crossFile.status, 403);

    // Org admin cannot elevate via x-actor-role header to reach SaaS admin endpoints or rule publishing
    for (const [method, endpoint] of [
      ['GET', '/api/admin/overview'],
      ['GET', '/api/admin/organizations'],
      ['GET', '/api/admin/users'],
      ['GET', '/api/admin/saas-admins'],
      ['POST', '/api/rules'],
    ] as const) {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: {
          Authorization: 'Bearer tok-orga',
          'Content-Type': 'application/json',
          'x-actor-role': 'saas_admin',
        },
        body: method === 'POST' ? JSON.stringify({ versionLabel: 'FAKE', effectiveFrom: '2027-01-01' }) : undefined,
      });
      assert.equal(res.status, 403, `${method} ${endpoint} must reject non-superadmin`);
    }
  });
});

test('RBAC 8-12: beaverstraining@gmail.com superadmin full governance, audit trails, composite-FK-free endpoints, and immediate revocation', async () => {
  const db = seedFixture();
  await withTestServer(db, async (baseUrl) => {
    // 1. Founder authenticates as Global SaaS Superadmin
    const founderMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer tok-founder' },
    });
    assert.equal(founderMe.status, 200);
    const founderJson = (await founderMe.json()) as {
      isSaasAdmin: boolean;
      effectiveRole: string;
      user: { email: string };
    };
    assert.equal(founderJson.user.email, 'beaverstraining@gmail.com');
    assert.equal(founderJson.isSaasAdmin, true);
    assert.equal(founderJson.effectiveRole, 'saas_admin');

    // 2. Overview counts reflect real seeded state
    const ovRes = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: 'Bearer tok-founder' },
    });
    assert.equal(ovRes.status, 200);
    const ov = (await ovRes.json()) as {
      organizations: { total: number; suspended: number };
      saasAdmins: { founderConfigured: boolean; active: number };
    };
    assert.equal(ov.organizations.total, 3);
    assert.equal(ov.organizations.suspended, 1);
    assert.equal(ov.saasAdmins.founderConfigured, true);
    assert.equal(ov.saasAdmins.active, 1);

    // 3. Suspend Org A with audited justification -> sets allow_brm=false & preserves closed events
    const suspendWithoutReason = await fetch(
      `${baseUrl}/api/admin/organizations/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer tok-founder', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'suspend', justification: 'ok' }),
      },
    );
    assert.equal(suspendWithoutReason.status, 400);

    const suspendOk = await fetch(
      `${baseUrl}/api/admin/organizations/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer tok-founder', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'suspend',
          justification: 'Suspensão preventiva para conferência documental ACP',
        }),
      },
    );
    assert.equal(suspendOk.status, 200);
    const suspPayload = (await suspendOk.json()) as {
      organization: { authorization_status: string; allow_brm: boolean };
      historicalClosedEventsPreserved: number;
    };
    assert.equal(suspPayload.organization.authorization_status, 'suspended');
    assert.equal(suspPayload.organization.allow_brm, false);
    assert.equal(suspPayload.historicalClosedEventsPreserved, 1);

    // Org A staff immediately loses active org membership while Org A is suspended
    const orgAAfterSuspend = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer tok-orga' },
    });
    const orgAAfterJson = (await orgAAfterSuspend.json()) as { memberships: unknown[] };
    assert.deepEqual(orgAAfterJson.memberships, []);

    // Reactivate Org A cleanly
    const reactivateOk = await fetch(
      `${baseUrl}/api/admin/organizations/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer tok-founder', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'activate',
          authorizationStatus: 'authorized_brm',
          justification: 'Documentação ACP validada e regularizada',
        }),
      },
    );
    assert.equal(reactivateOk.status, 200);

    // 4. Assign membership to 0-org user and block mismatched custom role
    const badAssign = await fetch(`${baseUrl}/api/admin/memberships`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-founder', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        userId: '22222222-2222-4222-8222-222222222222',
        roleId: 'd2222222-2222-4222-8222-222222222222',
        organizationRoleId: 'e1111111-1111-4111-8111-111111111111', // belongs to Org A!
        justification: 'Tentativa inválida cross-org role',
      }),
    });
    assert.equal(badAssign.status, 400);

    const goodAssign = await fetch(`${baseUrl}/api/admin/memberships`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-founder', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        userId: '22222222-2222-4222-8222-222222222222',
        roleId: 'd1111111-1111-4111-8111-111111111111',
        justification: 'Promovendo coordenador da organização Norte',
      }),
    });
    assert.equal(goodAssign.status, 201);

    // 5. Secondary SaaS Admin grant, self/founder revocation blocks, and immediate revocation effect
    const grantSecondary = await fetch(`${baseUrl}/api/admin/saas-admins`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-founder', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'suporte.saas@example.com',
        justification: 'Acesso temporário de suporte técnico N2',
      }),
    });
    assert.equal(grantSecondary.status, 201);

    // Secondary cannot revoke founder or self
    const revokeFounder = await fetch(
      `${baseUrl}/api/admin/saas-admins/11111111-1111-4111-8111-111111111111`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer tok-secondary-admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isActive: false,
          justification: 'Tentativa indevida de revogar fundador',
        }),
      },
    );
    assert.equal(revokeFounder.status, 403);

    const revokeSelf = await fetch(
      `${baseUrl}/api/admin/saas-admins/66666666-6666-4666-8666-666666666666`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer tok-secondary-admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isActive: false,
          justification: 'Tentativa de auto-revogação',
        }),
      },
    );
    assert.equal(revokeSelf.status, 403);

    // Founder revokes secondary admin -> secondary loses access immediately
    const revokeSecondary = await fetch(
      `${baseUrl}/api/admin/saas-admins/66666666-6666-4666-8666-666666666666`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer tok-founder', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isActive: false,
          justification: 'Fim da janela de suporte técnico',
        }),
      },
    );
    assert.equal(revokeSecondary.status, 200);

    const secondaryMeAfter = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer tok-secondary-admin' },
    });
    const secondaryMeJson = (await secondaryMeAfter.json()) as { isSaasAdmin: boolean };
    assert.equal(secondaryMeJson.isSaasAdmin, false);

    const secondaryOverviewAfter = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: 'Bearer tok-secondary-admin' },
    });
    assert.equal(secondaryOverviewAfter.status, 403);

    // 6. Export homologation & signed URL work cleanly without composite-FK embedding errors
    const exportRes = await fetch(
      `${baseUrl}/api/events/e0200000-0000-4000-8000-000000000001/homologation/export`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-founder' },
      },
    );
    assert.equal(exportRes.status, 201);
    const exportJson = (await exportRes.json()) as { submission: { csvPayload: string } };
    assert.match(exportJson.submission.csvPayload, /Ciclista Teste PBP/);

    const signedRes = await fetch(
      `${baseUrl}/api/files/fi020000-0000-4000-8000-000000000001/signed-url`,
      {
        headers: { Authorization: 'Bearer tok-founder' },
      },
    );
    assert.equal(signedRes.status, 200);
    const signedJson = (await signedRes.json()) as { signedUrl: string };
    assert.match(signedJson.signedUrl, /^https:\/\/signed\.example\//);

    // 7. Paginated Auth user search works
    const usersRes = await fetch(`${baseUrl}/api/admin/users?search=beaverstraining`, {
      headers: { Authorization: 'Bearer tok-founder' },
    });
    assert.equal(usersRes.status, 200);
    const usersJson = (await usersRes.json()) as {
      users: Array<{ email: string; isSaasAdmin: boolean }>;
      pagination: { total: number };
    };
    assert.equal(usersJson.pagination.total, 1);
    assert.equal(usersJson.users[0].email, 'beaverstraining@gmail.com');
    assert.equal(usersJson.users[0].isSaasAdmin, true);

    // Audit trail recorded all critical actions
    assert.ok(
      db.tables.audit_logs.some((a) => a.action === 'SAAS_ORG_SUSPEND'),
      'SAAS_ORG_SUSPEND must be audited',
    );
    assert.ok(
      db.tables.audit_logs.some((a) => a.action === 'SAAS_MEMBERSHIP_ASSIGNED'),
      'SAAS_MEMBERSHIP_ASSIGNED must be audited',
    );
    assert.ok(
      db.tables.audit_logs.some((a) => a.action === 'SAAS_ADMIN_REVOKED'),
      'SAAS_ADMIN_REVOKED must be audited',
    );
  });
});

test('RBAC Scenarios A-E: resolveAuthenticatedContext uses user JWT path, denies unconfirmed superadmin, and enforces user-scoped memberships', async () => {
  const supabaseServerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'server', 'supabase.ts'),
    'utf8',
  );
  assert.ok(
    supabaseServerSrc.includes('adminClientOverride ?? createUserSupabaseClient(token)'),
    'resolveAuthenticatedContext must default to user JWT client (authenticated role + RLS) in runtime',
  );

  const db = seedFixture();
  // Unconfirmed account even if present in saas_platform_admins cannot obtain isSaasAdmin=true
  db.addUser('tok-unconfirmed-admin', {
    id: '77777777-7777-4777-8777-777777777777',
    email: 'beaverstraining@gmail.com',
    user_metadata: { full_name: 'Unconfirmed Clone' },
    email_confirmed_at: null,
    created_at: '2026-12-18T00:00:00Z',
    last_sign_in_at: null,
  });
  db.tables.saas_platform_admins.push({
    user_id: '77777777-7777-4777-8777-777777777777',
    is_active: true,
    granted_by: null,
    reason: 'Conta sem confirmação de e-mail',
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
  });

  await withTestServer(db, async (baseUrl) => {
    const unconfirmedMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer tok-unconfirmed-admin' },
    });
    assert.equal(unconfirmedMe.status, 200);
    const unconfirmedJson = (await unconfirmedMe.json()) as { isSaasAdmin: boolean };
    assert.equal(unconfirmedJson.isSaasAdmin, false);

    // Scenario A & B: Authenticated standard user gets only their own memberships; 0-org user succeeds without errors
    const orgAMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer tok-orga' },
    });
    assert.equal(orgAMe.status, 200);
    const orgAJson = (await orgAMe.json()) as {
      memberships: Array<{ organizationId: string }>;
    };
    assert.equal(orgAJson.memberships.length, 1);
    assert.equal(orgAJson.memberships[0].organizationId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

    // Scenario C: Org A admin cannot access Org B memberships or switch context into Org B
    const orgACross = await fetch(`${baseUrl}/api/auth/me`, {
      headers: {
        Authorization: 'Bearer tok-orga',
        'x-organization-id': 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    });
    assert.equal(orgACross.status, 403);

    // Scenario D: Superadmin with 0 memberships accesses global admin endpoints cleanly
    db.tables.memberships = db.tables.memberships.filter(
      (m) => m.user_id !== '11111111-1111-4111-8111-111111111111',
    );
    const founderMeNoOrg = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer tok-founder' },
    });
    assert.equal(founderMeNoOrg.status, 200);
    const founderNoOrgJson = (await founderMeNoOrg.json()) as {
      isSaasAdmin: boolean;
      memberships: unknown[];
      effectiveRole: string;
    };
    assert.equal(founderNoOrgJson.isSaasAdmin, true);
    assert.deepEqual(founderNoOrgJson.memberships, []);
    assert.equal(founderNoOrgJson.effectiveRole, 'saas_admin');

    const founderOverview = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: 'Bearer tok-founder' },
    });
    assert.equal(founderOverview.status, 200);
  });
});
