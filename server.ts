import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import {
  buildEventStartUtc,
  calculateAgeAtDate,
  calculateControlWindows,
  formatMinutesToDuration,
  getBrmMaxMinutes,
} from './src/shared/brmRules.ts';
import { buildRouteEwkt, parseGpxXml } from './src/shared/gpxParser.ts';
import {
  evaluateRiderQualification,
  type QualificationEditionConfig,
} from './src/shared/qualification.ts';
import type {
  AbandonmentRecord,
  AuditLog,
  CheckinRecord,
  ControlPoint,
  ControlType,
  CyclingEvent,
  EventContext,
  EventModality,
  EvidenceRequirement,
  FinancialLedgerEntry,
  HomologationStatus,
  HomologationSubmission,
  IncidentRecord,
  InternalResultStatus,
  PassageRecord,
  Registration,
  ResultCalculation,
  ResultRevision,
  RiderProfile,
  RouteCoordinate,
  RouteVersion,
  RuleValidationState,
  RuleVersion,
  StartWaveRecord,
  Tenant,
  UserRole,
} from './src/shared/types.ts';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  assertOrgPermission,
  assertPermission,
  getSupabaseAdmin,
  getSupabasePublicConfig,
  HttpError,
  resolveAuthenticatedContext,
  type AuthenticatedContext,
} from './src/server/supabase.ts';

const PORT = Number(process.env.PORT || 3000);
const FOUNDER_SUPERADMIN_EMAIL = 'beaverstraining@gmail.com';

export interface CreateAppOptions {
  enableStaticFallback?: boolean;
  distDir?: string;
  adminClientOverride?: SupabaseClient;
}

export function isVercelRuntime(): boolean {
  return Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
}

function getAllowedOrigins(): Set<string> {
  const origins = new Set<string>([
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173',
  ]);
  const envUrls = [
    process.env.APP_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
    process.env.VERCEL_BRANCH_URL ? `https://${process.env.VERCEL_BRANCH_URL}` : '',
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : '',
  ];
  for (const raw of envUrls) {
    const trimmed = (raw || '').trim().replace(/\/+$/, '');
    if (trimmed) origins.add(trimmed);
  }
  return origins;
}

// In-memory LRU-style cache for parsed GPX preview coordinates & CSV exports (sourced from Private Storage)
const gpxPreviewCache = new Map<string, RouteCoordinate[]>();
const csvPayloadCache = new Map<string, string>();

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function sendError(res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : fallbackMessage;
  console.error(`[RotaBrevet API Error] ${fallbackMessage}:`, msg);
  res.status(500).json({ error: msg || fallbackMessage });
}

function mapRuleVersionRow(
  rv: Record<string, unknown>,
  ruleSet: Record<string, unknown> | null,
  params: Array<Record<string, unknown>>,
): RuleVersion {
  const paramByKey = new Map(params.map((p) => [String(p.param_key), p]));
  const distancesRaw = paramByKey.get('distances_km')?.json_value;
  const maxHoursRaw = paramByKey.get('max_hours_by_distance')?.json_value;
  const minAgeRaw = paramByKey.get('min_age_years')?.numeric_value;
  const startTolRaw = paramByKey.get('start_tolerance_minutes')?.numeric_value;

  const distancesKm = Array.isArray(distancesRaw)
    ? distancesRaw.map(Number).filter((n) => Number.isFinite(n))
    : [200, 300, 400, 600, 1000];
  const maxHoursByDistance =
    maxHoursRaw && typeof maxHoursRaw === 'object' && !Array.isArray(maxHoursRaw)
      ? Object.fromEntries(
          Object.entries(maxHoursRaw as Record<string, unknown>).map(([k, v]) => [k, Number(v)]),
        )
      : { '200': 13.5, '300': 20, '400': 27, '600': 40, '1000': 75 };

  return {
    id: String(rv.id),
    authorityName: (ruleSet?.authority_name || 'ACP') as RuleVersion['authorityName'],
    scope: (ruleSet?.scope || 'BRM') as RuleVersion['scope'],
    versionLabel: String(rv.version_label),
    language: String(rv.language || 'pt-BR'),
    publishedAt: String(rv.published_at),
    effectiveFrom: String(rv.effective_from),
    effectiveUntil: rv.effective_until ? String(rv.effective_until) : null,
    sourceUrl: String(rv.source_document_url || ''),
    validationState: String(rv.validation_state || 'draft') as RuleValidationState,
    reviewedBy: String(rv.reviewed_by_name || ''),
    reviewedAt: rv.reviewed_at ? String(rv.reviewed_at) : String(rv.published_at),
    parameters: {
      distancesKm,
      maxHoursByDistance,
      minAgeYears: minAgeRaw != null ? Number(minAgeRaw) : 18,
      startToleranceMinutes: startTolRaw != null ? Number(startTolRaw) : 60,
      formulaNotes: String(rv.formula_notes || ''),
    },
  };
}

function mapStageOutcomeToInternalStatus(stage: string, outcome: string): InternalResultStatus {
  if (outcome === 'dnf' || outcome === 'otb') return 'dnf';
  if (outcome === 'dsq') return 'dsq';
  if (stage === 'rectified_by_organizer') return 'rectified';
  if (stage === 'validated_by_organizer') return 'approved_by_organizer';
  return 'pending';
}

function mapInternalStatusToStageOutcome(status: InternalResultStatus): {
  stage: 'preliminary_operational' | 'validated_by_organizer' | 'rectified_by_organizer';
  outcome: 'pending' | 'finished' | 'dnf' | 'dsq';
} {
  if (status === 'approved_by_organizer') {
    return { stage: 'validated_by_organizer', outcome: 'finished' };
  }
  if (status === 'rectified') {
    return { stage: 'rectified_by_organizer', outcome: 'finished' };
  }
  if (status === 'dnf') {
    return { stage: 'validated_by_organizer', outcome: 'dnf' };
  }
  if (status === 'dsq') {
    return { stage: 'validated_by_organizer', outcome: 'dsq' };
  }
  return { stage: 'preliminary_operational', outcome: 'pending' };
}

function coordsFromGeoJsonGeometry(geom: unknown): RouteCoordinate[] {
  if (!geom || typeof geom !== 'object') return [];
  const rec = geom as Record<string, unknown>;
  if (rec.type !== 'LineString' || !Array.isArray(rec.coordinates)) return [];
  const raw = rec.coordinates as Array<[number, number]>;
  const step = Math.max(1, Math.floor(raw.length / 100));
  const out: RouteCoordinate[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (i % step !== 0 && i !== raw.length - 1) continue;
    const [lon, lat] = raw[i];
    if (typeof lat === 'number' && typeof lon === 'number') {
      out.push({ lat, lon, ele: 0, cumKm: i });
    }
  }
  return out;
}

async function resolveRoutePreviewPoints(
  rvRow: Record<string, unknown>,
  fileRow: Record<string, unknown> | null,
  adminClientOverride?: SupabaseClient,
): Promise<RouteCoordinate[]> {
  if (fileRow) {
    const cacheKey = `${fileRow.id}:${fileRow.sha256_checksum}`;
    const cached = gpxPreviewCache.get(cacheKey);
    if (cached) return cached;

    try {
      const admin = getSupabaseAdmin(adminClientOverride);
      const { data: blob, error } = await admin.storage
        .from(String(fileRow.storage_bucket))
        .download(String(fileRow.storage_object_path));
      if (!error && blob) {
        const xml = await blob.text();
        const parsed = parseGpxXml(xml);
        if (parsed.valid && parsed.previewPoints.length >= 2) {
          gpxPreviewCache.set(cacheKey, parsed.previewPoints);
          return parsed.previewPoints;
        }
      }
    } catch {
      // Fallback gracefully to PostGIS GeoJSON coordinates
    }
  }
  return coordsFromGeoJsonGeometry(rvRow.route_geometry);
}

async function resolveCsvPayload(
  _subRow: Record<string, unknown>,
  fileRow: Record<string, unknown> | null,
  adminClientOverride?: SupabaseClient,
): Promise<string> {
  if (!fileRow) return '';
  const cacheKey = `${fileRow.id}:${fileRow.sha256_checksum}`;
  const cached = csvPayloadCache.get(cacheKey);
  if (cached) return cached;

  try {
    const admin = getSupabaseAdmin(adminClientOverride);
    const { data: blob, error } = await admin.storage
      .from(String(fileRow.storage_bucket))
      .download(String(fileRow.storage_object_path));
    if (!error && blob) {
      const csv = await blob.text();
      csvPayloadCache.set(cacheKey, csv);
      return csv;
    }
  } catch {
    // ignore
  }
  return '';
}

async function insertAuditLog(params: {
  organizationId: string | null;
  ctx: AuthenticatedContext;
  action: string;
  entityType: string;
  entityId: string;
  reason: string;
  beforeSummary?: Record<string, unknown> | string;
  afterSummary?: Record<string, unknown> | string;
  adminClientOverride?: SupabaseClient;
}): Promise<void> {
  const admin = getSupabaseAdmin(params.adminClientOverride);
  const { error } = await admin.from('audit_logs').insert({
    organization_id: params.organizationId,
    actor_user_id: params.ctx.userId,
    actor_name: params.ctx.fullName,
    actor_role: params.ctx.effectiveRole,
    action: params.action,
    entity_type: params.entityType,
    entity_id: params.entityId,
    device_id_label: params.ctx.deviceId,
    reason: params.reason,
    before_summary:
      typeof params.beforeSummary === 'string'
        ? { summary: params.beforeSummary }
        : params.beforeSummary ?? null,
    after_summary:
      typeof params.afterSummary === 'string'
        ? { summary: params.afterSummary }
        : params.afterSummary ?? null,
    timestamp_utc: new Date().toISOString(),
  });
  if (error) {
    console.warn('[RotaBrevet audit_logs warning]', error.message);
  }
}

async function canAccessSecretControl(
  ctx: AuthenticatedContext,
  organizationId: string,
  eventId: string,
  controlId: string,
): Promise<boolean> {
  if (ctx.isSaasAdmin) return true;
  const membership = ctx.memberships.find((m) => m.organizationId === organizationId);
  if (!membership || !membership.permissions.includes('control.read_secret')) return false;
  if (['org_admin', 'event_director', 'results_officer'].includes(membership.roleCode)) {
    return true;
  }
  const admin = getSupabaseAdmin();
  const { data } = await admin
    .from('control_assignments')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('event_id', eventId)
    .eq('control_id', controlId)
    .eq('membership_id', membership.membershipId)
    .eq('is_active', true)
    .maybeSingle();
  return Boolean(data);
}

async function ensureActiveDevice(
  ctx: AuthenticatedContext,
  organizationId: string,
  deviceUuid: string,
): Promise<string> {
  const admin = getSupabaseAdmin();
  const { data: existing } = await admin
    .from('devices')
    .select('id, status')
    .eq('organization_id', organizationId)
    .eq('device_uuid', deviceUuid)
    .maybeSingle();

  if (existing) {
    if (existing.status !== 'active') {
      throw new HttpError(403, `Dispositivo ${deviceUuid} está ${existing.status} e foi revogado pela organização.`);
    }
    await admin
      .from('devices')
      .update({ last_sync_utc: new Date().toISOString() })
      .eq('id', existing.id);
    return String(existing.id);
  }

  const platform = deviceUuid.toLowerCase().includes('android')
    ? 'android'
    : deviceUuid.toLowerCase().includes('ios')
      ? 'ios'
      : 'web_pwa';

  const { data: created, error } = await admin
    .from('devices')
    .insert({
      organization_id: organizationId,
      user_id: ctx.userId,
      device_uuid: deviceUuid,
      device_label: `${ctx.fullName} (${deviceUuid})`,
      platform,
      status: 'active',
      last_sync_utc: new Date().toISOString(),
    })
    .select('id')
    .single();

  if (error || !created) {
    throw new HttpError(500, `Falha ao registrar dispositivo autorizado: ${error?.message || ''}`);
  }
  return String(created.id);
}

async function loadRuleVersions(adminClientOverride?: SupabaseClient): Promise<RuleVersion[]> {
  const admin = getSupabaseAdmin(adminClientOverride);
  const [setsRes, versionsRes, paramsRes] = await Promise.all([
    admin.from('rule_sets').select('*'),
    admin.from('rule_versions').select('*').order('published_at', { ascending: false }),
    admin.from('rule_parameters').select('*'),
  ]);

  if (versionsRes.error) {
    throw new HttpError(500, `Falha ao carregar versões normativas: ${versionsRes.error.message}`);
  }

  const setMap = new Map(
    (setsRes.data || []).map((s) => [String(s.id), s as Record<string, unknown>]),
  );
  const paramsByVersion = new Map<string, Array<Record<string, unknown>>>();
  for (const p of (paramsRes.data || []) as Array<Record<string, unknown>>) {
    const vid = String(p.rule_version_id);
    const list = paramsByVersion.get(vid) ?? [];
    list.push(p);
    paramsByVersion.set(vid, list);
  }

  return (versionsRes.data || []).map((rv) =>
    mapRuleVersionRow(
      rv as Record<string, unknown>,
      setMap.get(String(rv.rule_set_id)) ?? null,
      paramsByVersion.get(String(rv.id)) ?? [],
    ),
  );
}

async function loadQualificationConfig(
  editionCode: string,
  adminClientOverride?: SupabaseClient,
): Promise<QualificationEditionConfig | undefined> {
  const admin = getSupabaseAdmin(adminClientOverride);
  const { data: edition } = await admin
    .from('qualification_editions')
    .select('*')
    .eq('edition_code', editionCode)
    .maybeSingle();

  if (!edition) return undefined;

  const { data: rule } = await admin
    .from('qualification_rules')
    .select('*')
    .eq('edition_id', edition.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  const distances = Array.isArray(rule?.required_distances_km)
    ? (rule.required_distances_km as unknown[])
        .map(Number)
        .filter((d): d is 200 | 300 | 400 | 600 => d === 200 || d === 300 || d === 400 || d === 600)
    : undefined;

  return {
    editionCode: String(edition.edition_code),
    scope: edition.modality_scope as 'PBP' | 'Super Randonneur' | 'Outro',
    windowStart: String(edition.window_start_date),
    windowEnd: String(edition.window_end_date),
    referenceEventDate: String(edition.reference_event_date),
    requiredDistancesKm: distances,
    minAgeYears: rule?.min_age_years != null ? Number(rule.min_age_years) : undefined,
    allowUpwardSubstitution: rule?.allow_upward_substitution ?? true,
    requireDistinctEvents: rule?.require_distinct_events ?? true,
    preRegistrationMinCompleted:
      rule?.pre_registration_min_completed != null
        ? Number(rule.pre_registration_min_completed)
        : undefined,
    requireExternalHomologation: rule?.require_external_homologation ?? true,
  };
}

async function loadMappedEventsAndResultsForQualification(
  riderId: string,
  adminClientOverride?: SupabaseClient,
) {
  const admin = getSupabaseAdmin(adminClientOverride);
  const [eventsRes, eventAuthsRes, resVersionsRes, regsRes, ridersRes, homConfRes] = await Promise.all([
    admin.from('events').select('*').order('date_local', { ascending: false }),
    admin.from('event_authorizations').select('*'),
    admin.from('result_versions').select('*').eq('rider_id', riderId).eq('is_current', true),
    admin.from('registrations').select('id, event_id, rider_id, bib_number, category').eq('rider_id', riderId),
    admin.from('riders').select('id, full_name').eq('id', riderId).maybeSingle(),
    admin.from('homologation_confirmations').select('*').eq('rider_id', riderId),
  ]);

  const authByEvent = new Map(
    ((eventAuthsRes.data || []) as Array<Record<string, unknown>>).map((a) => [String(a.event_id), a]),
  );

  const events: CyclingEvent[] = (eventsRes.data || []).map((ev) => {
    const auths = authByEvent.get(String(ev.id));
    return {
      id: String(ev.id),
      tenantId: String(ev.organization_id),
      name: String(ev.name),
      context: ev.context as EventContext,
      modality: ev.modality as EventModality,
      nominalDistanceKm: Number(ev.nominal_distance_km),
      dateLocal: String(ev.date_local),
      startTimeLocal: String(ev.start_time_local).slice(0, 5),
      timezone: String(ev.timezone),
      capacity: Number(ev.capacity),
      status: ev.status as CyclingEvent['status'],
      ruleVersionId: String(ev.rule_version_id),
      sanctionStatus: (auths?.sanction_status || (ev.context === 'brm' ? 'pending_entity' : 'amateur_local')) as CyclingEvent['sanctionStatus'],
      sanctionEntity: String(auths?.issuing_entity || ''),
      sanctionReference: String(auths?.external_reference_code || ''),
      activeRouteVersionId: ev.active_route_version_id ? String(ev.active_route_version_id) : null,
      categories: Array.isArray(ev.categories) ? ev.categories.map(String) : ['BRM Único'],
      amateurFeeCents: Number(ev.amateur_fee_cents || 0),
      createdAtUtc: String(ev.created_at),
    };
  });

  const regById = new Map((regsRes.data || []).map((r) => [String(r.id), r]));
  const confByEvent = new Map((homConfRes.data || []).map((c) => [String(c.event_id), c]));

  const results: ResultCalculation[] = (resVersionsRes.data || []).map((rv) => {
    const reg = regById.get(String(rv.registration_id));
    const conf = confByEvent.get(String(rv.event_id));
    const ev = events.find((e) => e.id === String(rv.event_id));
    const homStatus: HomologationStatus = conf
      ? (conf.confirmation_status as HomologationStatus)
      : ev?.context === 'amateur'
        ? 'not_applicable'
        : 'not_submitted';

    return {
      id: String(rv.id),
      eventId: String(rv.event_id),
      tenantId: String(rv.organization_id),
      riderId: String(rv.rider_id),
      bibNumber: String(reg?.bib_number || '—'),
      riderName: String(ridersRes.data?.full_name || 'Ciclista'),
      category: String(reg?.category || 'BRM Único'),
      startTimeUtc: rv.start_time_utc ? String(rv.start_time_utc) : null,
      finishTimeUtc: rv.finish_time_utc ? String(rv.finish_time_utc) : null,
      elapsedMinutes: rv.elapsed_minutes != null ? Number(rv.elapsed_minutes) : null,
      maxAllowedMinutes: Number(rv.max_allowed_minutes),
      controlsPassedCount: Number(rv.controls_passed_count),
      totalRequiredControlsCount: Number(rv.total_required_controls),
      missingControlNames: Array.isArray(rv.missing_control_names)
        ? rv.missing_control_names.map(String)
        : [],
      anomalies: Array.isArray(rv.anomalies) ? rv.anomalies.map(String) : [],
      internalStatus: mapStageOutcomeToInternalStatus(
        String(rv.result_stage),
        String(rv.operational_outcome),
      ),
      homologationStatus: homStatus,
      officialHomologationNumber: conf ? String(conf.official_homologation_number) : null,
      homologationSourceEntity: conf ? String(conf.issuing_entity) : null,
      homologationConfirmedAt: conf ? String(conf.confirmed_at_utc) : null,
      lastCalculatedUtc: String(rv.calculated_at_utc),
    };
  });

  return { events, results };
}

function attachSpaStaticFallback(appInstance: Express, customDistDir?: string): void {
  const distDir = customDistDir || path.resolve(process.cwd(), 'dist');
  appInstance.use(express.static(distDir));
  appInstance.get(/^(?!\/api(?:\/|$)).*/, (_req, res) => {
    const indexPath = path.join(distDir, 'index.html');
    if (!fs.existsSync(indexPath)) {
      res.status(404).send('Build de produção não encontrado em dist/index.html.');
      return;
    }
    res.sendFile(indexPath);
  });
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const getAdmin = () => getSupabaseAdmin(options.adminClientOverride);
  const resolveCtx = (req: Request, explicitOrgId?: string) =>
    resolveAuthenticatedContext(req, explicitOrgId, options.adminClientOverride);

  function assertSaasSuperadmin(ctx: AuthenticatedContext): void {
    if (!ctx.isSaasAdmin) {
      throw new HttpError(
        403,
        'Acesso restrito a administradores globais ativos do RotaBrevet SaaS.',
      );
    }
  }

  async function listAllAuthUsers(admin: SupabaseClient) {
    const users: Array<{
      id: string;
      email?: string;
      user_metadata?: Record<string, unknown>;
      created_at?: string;
      last_sign_in_at?: string | null;
      email_confirmed_at?: string | null;
    }> = [];
    let page = 1;
    const perPage = 200;
    while (page <= 20) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
      if (error) {
        throw new HttpError(500, `Falha ao listar contas Supabase Auth: ${error.message}`);
      }
      const batch = data?.users || [];
      users.push(...batch);
      if (batch.length < perPage) break;
      page += 1;
    }
    return users;
  }

  function formatAuthUserName(u: { email?: string; user_metadata?: Record<string, unknown> }): string {
    return (
      (typeof u.user_metadata?.full_name === 'string' && u.user_metadata.full_name.trim()) ||
      (typeof u.user_metadata?.name === 'string' && u.user_metadata.name.trim()) ||
      u.email ||
      'Usuário'
    );
  }

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      const allowedOrigins = getAllowedOrigins();
      if (origin && allowedOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Authorization,Content-Type,x-organization-id,x-device-id,x-webhook-secret',
        );
      }
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.use(express.json({ limit: '10mb' }));

  // Public non-secret runtime config for Supabase Auth client initialization
  app.get('/api/config', (_req, res) => {
    res.json(getSupabasePublicConfig());
  });

  // Verified authenticated session & RBAC memberships (never derived from client headers)
  app.get('/api/auth/me', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      res.json({
        user: {
          id: ctx.userId,
          email: ctx.email,
          fullName: ctx.fullName,
        },
        isSaasAdmin: ctx.isSaasAdmin,
        linkedRiderId: ctx.linkedRiderId,
        memberships: ctx.memberships,
        activeOrganizationId: ctx.activeOrganizationId,
        effectiveRole: ctx.effectiveRole,
        permissions: Array.from(ctx.permissions),
      });
    } catch (err) {
      sendError(res, err, 'Falha ao validar sessão autenticada.');
    }
  });

  // Claim an existing rider profile (via email/token RPC) OR self-register rider profile
  app.post('/api/riders/claim', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const {
        riderId,
        claimToken,
        fullName,
        birthDate,
        cityState,
        clubAffiliation,
        emergencyContactName,
        emergencyContactPhone,
        marketingOptIn,
      } = req.body as {
        riderId?: string;
        claimToken?: string;
        fullName?: string;
        birthDate?: string;
        cityState?: string;
        clubAffiliation?: string;
        emergencyContactName?: string;
        emergencyContactPhone?: string;
        marketingOptIn?: boolean;
      };

      if (ctx.linkedRiderId) {
        res.json({ riderId: ctx.linkedRiderId, alreadyLinked: true });
        return;
      }

      if (riderId) {
        if (claimToken && claimToken.trim().length >= 8) {
          const tokenHash = sha256Hex(claimToken.trim());
          const { data: tokenRow } = await admin
            .from('rider_claim_tokens')
            .select('id')
            .eq('rider_id', riderId)
            .eq('token_hash', tokenHash)
            .is('claimed_at', null)
            .gt('expires_at', new Date().toISOString())
            .maybeSingle();
          if (!tokenRow) {
            throw new HttpError(403, 'Token de reivindicação inválido ou expirado.');
          }
          await admin
            .from('rider_claim_tokens')
            .update({
              claimed_by_user_id: ctx.userId,
              claimed_at: new Date().toISOString(),
            })
            .eq('id', tokenRow.id);
        } else {
          const { data: targetRider } = await admin
            .from('riders')
            .select('id, email')
            .eq('id', riderId)
            .maybeSingle();
          if (!targetRider || targetRider.email.toLowerCase() !== ctx.email.toLowerCase()) {
            throw new HttpError(
              403,
              'Vinculação negada: o e-mail autenticado não coincide com o cadastro do ciclista e nenhum token válido foi fornecido.',
            );
          }
        }

        const { error: linkErr } = await admin.from('rider_auth_links').insert({
          rider_id: riderId,
          user_id: ctx.userId,
          verified_at: new Date().toISOString(),
        });
        if (linkErr) {
          throw new HttpError(409, `Não foi possível vincular perfil: ${linkErr.message}`);
        }
        res.status(201).json({ riderId });
        return;
      }

      // Check if an unlinked rider already exists for this verified email
      const { data: existingByEmail } = await admin
        .from('riders')
        .select('id')
        .ilike('email', ctx.email)
        .maybeSingle();

      if (existingByEmail) {
        const { error: linkErr } = await admin.from('rider_auth_links').insert({
          rider_id: existingByEmail.id,
          user_id: ctx.userId,
          verified_at: new Date().toISOString(),
        });
        if (linkErr) {
          throw new HttpError(409, `Perfil com este e-mail já está vinculado a outra conta.`);
        }
        res.status(201).json({ riderId: existingByEmail.id });
        return;
      }

      if (!fullName || !birthDate || !cityState) {
        throw new HttpError(400, 'Informe nome completo, data de nascimento e cidade/UF.');
      }

      const nowIso = new Date().toISOString();
      const retentionDate = new Date(Date.now() + 5 * 365 * 24 * 3600_000)
        .toISOString()
        .slice(0, 10);

      const { data: newRider, error: insErr } = await admin
        .from('riders')
        .insert({
          full_name: fullName.trim(),
          email: ctx.email.toLowerCase(),
          birth_date: birthDate,
          city_state: cityState.trim(),
          home_club_name: clubAffiliation?.trim() || null,
          participation_consent_at: nowIso,
          marketing_opt_in: Boolean(marketingOptIn),
          marketing_opt_in_at: marketingOptIn ? nowIso : null,
          retention_policy_until: retentionDate,
        })
        .select('id')
        .single();

      if (insErr || !newRider) {
        throw new HttpError(400, `Erro ao criar perfil de ciclista: ${insErr?.message || ''}`);
      }

      if (emergencyContactName && emergencyContactPhone) {
        await admin.from('rider_emergency_contacts').insert({
          rider_id: newRider.id,
          contact_name: emergencyContactName.trim(),
          contact_phone: emergencyContactPhone.trim(),
          retention_until: retentionDate,
        });
      }

      await admin.from('rider_auth_links').insert({
        rider_id: newRider.id,
        user_id: ctx.userId,
        verified_at: nowIso,
      });

      res.status(201).json({ riderId: newRider.id });
    } catch (err) {
      sendError(res, err, 'Erro ao vincular ou criar perfil de ciclista.');
    }
  });

  // Bootstrap state strictly scoped to verified JWT identity, membership, and permissions
  app.get('/api/bootstrap', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      const admin = getAdmin();
      const requestedRiderId =
        typeof req.query.riderId === 'string' && req.query.riderId.trim()
          ? req.query.riderId.trim()
          : null;

      // 1. Organizations (active non-suspended orgs for standard users, all orgs for saas_admin)
      const orgsQuery = ctx.isSaasAdmin
        ? admin.from('organizations').select('*').order('name')
        : admin
            .from('organizations')
            .select('*')
            .eq('is_active', true)
            .neq('authorization_status', 'suspended')
            .order('name');

      const [orgsRes, ruleVersions, eventsRawRes, eventAuthsRawRes] = await Promise.all([
        orgsQuery,
        loadRuleVersions(options.adminClientOverride),
        admin.from('events').select('*').order('date_local', { ascending: false }),
        admin.from('event_authorizations').select('*'),
      ]);

      if (orgsRes.error) throw new HttpError(500, orgsRes.error.message);
      if (eventsRawRes.error) throw new HttpError(500, eventsRawRes.error.message);
      if (eventAuthsRawRes.error) throw new HttpError(500, eventAuthsRawRes.error.message);

      const authByEventId = new Map(
        ((eventAuthsRawRes.data || []) as Array<Record<string, unknown>>).map((a) => [
          String(a.event_id),
          a,
        ]),
      );

      const allEventsRaw = eventsRawRes.data || [];
      const memberOrgIds = new Set(ctx.memberships.map((m) => m.organizationId));

      const visibleEventsRaw = allEventsRaw.filter((ev) => {
        if (ctx.isSaasAdmin) return true;
        if (ctx.activeOrganizationId && ev.organization_id === ctx.activeOrganizationId) {
          return true;
        }
        if (ctx.effectiveRole === 'rider') {
          return ev.status === 'published' || ev.status === 'in_operation' || ev.status === 'closed';
        }
        return false;
      });

      const visibleEventIds = visibleEventsRaw.map((e) => String(e.id));

      const visibleTenants: Tenant[] = (orgsRes.data || [])
        .filter((org) => {
          if (ctx.isSaasAdmin) return true;
          if (memberOrgIds.has(String(org.id))) return true;
          return allEventsRaw.some(
            (ev) =>
              ev.organization_id === org.id &&
              ['published', 'in_operation', 'closed'].includes(String(ev.status)),
          );
        })
        .map((org) => ({
          id: String(org.id),
          name: String(org.name),
          cityState: String(org.city_state),
          acpCode: org.acp_code ? String(org.acp_code) : null,
          authorizationStatus: String(org.authorization_status) as Tenant['authorizationStatus'],
          sanctionEntity: String(org.sanction_entity || ''),
          sanctionReference: String(org.sanction_reference || ''),
          allowBrm: Boolean(org.allow_brm),
          allowAmateur: Boolean(org.allow_amateur),
          contactEmail: String(org.contact_email || ''),
        }));

      const events: CyclingEvent[] = visibleEventsRaw.map((ev) => {
        const auths = authByEventId.get(String(ev.id));
        const rawSanction = auths?.sanction_status || (ev.context === 'brm' ? 'pending' : 'amateur_local');
        const sanctionStatus =
          rawSanction === 'verified_official'
            ? 'verified_official'
            : rawSanction === 'amateur_local'
              ? 'amateur_local'
              : 'pending_entity';
        return {
          id: String(ev.id),
          tenantId: String(ev.organization_id),
          name: String(ev.name),
          context: ev.context as EventContext,
          modality: ev.modality as EventModality,
          nominalDistanceKm: Number(ev.nominal_distance_km),
          dateLocal: String(ev.date_local),
          startTimeLocal: String(ev.start_time_local).slice(0, 5),
          timezone: String(ev.timezone),
          capacity: Number(ev.capacity),
          status: ev.status as CyclingEvent['status'],
          ruleVersionId: String(ev.rule_version_id),
          sanctionStatus,
          sanctionEntity: String(auths?.issuing_entity || ''),
          sanctionReference: String(auths?.external_reference_code || ''),
          activeRouteVersionId: ev.active_route_version_id ? String(ev.active_route_version_id) : null,
          categories: Array.isArray(ev.categories) ? ev.categories.map(String) : ['BRM Único'],
          amateurFeeCents: Number(ev.amateur_fee_cents || 0),
          createdAtUtc: String(ev.created_at),
        };
      });

      // Fetch event-scoped collections directly (no composite-FK PostgREST nested embeds)
      const [
        routesRes,
        controlsRes,
        controlWindowsRes,
        regsRes,
        checkinsRes,
        startsRes,
        passagesRes,
        incidentsRes,
        abandonmentsRes,
        resultVersionsRes,
        resultReviewsRes,
        homSubsRes,
        homConfsRes,
        finTxRes,
        paymentsRes,
        controlAssignmentsRes,
      ] = visibleEventIds.length > 0
        ? await Promise.all([
            admin
              .from('route_versions')
              .select('*')
              .in('event_id', visibleEventIds)
              .order('version_number', { ascending: false }),
            admin
              .from('controls')
              .select('*')
              .in('event_id', visibleEventIds)
              .order('order_index', { ascending: true }),
            admin.from('control_windows').select('*').in('event_id', visibleEventIds),
            admin.from('registrations').select('*').in('event_id', visibleEventIds),
            admin.from('checkins').select('*').in('event_id', visibleEventIds),
            admin.from('start_records').select('*').in('event_id', visibleEventIds),
            admin
              .from('passage_records')
              .select('*')
              .in('event_id', visibleEventIds)
              .order('server_received_utc', { ascending: false }),
            admin
              .from('incidents')
              .select('*')
              .in('event_id', visibleEventIds)
              .order('recorded_at_utc', { ascending: false }),
            admin
              .from('abandonments')
              .select('*')
              .in('event_id', visibleEventIds)
              .order('recorded_at_utc', { ascending: false }),
            admin
              .from('result_versions')
              .select('*')
              .in('event_id', visibleEventIds)
              .eq('is_current', true),
            admin
              .from('result_reviews')
              .select('*')
              .in('event_id', visibleEventIds)
              .order('reviewed_at_utc', { ascending: false }),
            admin
              .from('homologation_submissions')
              .select('*')
              .in('event_id', visibleEventIds)
              .order('exported_at_utc', { ascending: false }),
            admin.from('homologation_confirmations').select('*').in('event_id', visibleEventIds),
            admin
              .from('financial_transactions')
              .select('*')
              .in('event_id', visibleEventIds)
              .order('created_at_utc', { ascending: false }),
            admin.from('payments').select('*').in('event_id', visibleEventIds),
            ctx.activeMembership
              ? admin
                  .from('control_assignments')
                  .select('control_id')
                  .eq('membership_id', ctx.activeMembership.membershipId)
                  .eq('is_active', true)
              : Promise.resolve({ data: [], error: null }),
          ])
        : Array.from({ length: 16 }, () => ({ data: [], error: null }));

      const relatedFileIds = Array.from(
        new Set([
          ...(routesRes.data || [])
            .map((rv: Record<string, unknown>) => rv.gpx_file_id)
            .filter((x): x is string => Boolean(x)),
          ...(homSubsRes.data || [])
            .map((sub: Record<string, unknown>) => sub.export_file_id)
            .filter((x): x is string => Boolean(x)),
        ]),
      );

      const filesRes =
        relatedFileIds.length > 0
          ? await admin.from('files').select('*').in('id', relatedFileIds)
          : { data: [], error: null };
      const fileById = new Map(
        ((filesRes.data || []) as Array<Record<string, unknown>>).map((f) => [String(f.id), f]),
      );

      const windowByControlId = new Map(
        ((controlWindowsRes.data || []) as Array<Record<string, unknown>>).map((w) => [
          String(w.control_id),
          w,
        ]),
      );

      const assignedControlIds = new Set(
        (controlAssignmentsRes.data || []).map((ca: Record<string, unknown>) => String(ca.control_id)),
      );
      const isControlGovernance =
        ctx.isSaasAdmin ||
        Boolean(
          ctx.activeMembership &&
            ['org_admin', 'event_director', 'results_officer'].includes(
              ctx.activeMembership.roleCode,
            ),
        );

      // RF-014: Secret control filtering based on verified role & control_assignments
      const visibleControlsRaw = (controlsRes.data || []).filter((c: Record<string, unknown>) => {
        if (!c.is_secret) return true;
        if (ctx.effectiveRole === 'rider') return false;
        if (!ctx.permissions.has('control.read_secret') && !ctx.isSaasAdmin) return false;
        if (isControlGovernance) return true;
        return assignedControlIds.has(String(c.id));
      });
      const visibleControlIdSet = new Set(visibleControlsRaw.map((c: Record<string, unknown>) => String(c.id)));

      const controls: ControlPoint[] = visibleControlsRaw.map((c: Record<string, unknown>) => {
        const win = windowByControlId.get(String(c.id)) ?? null;
        return {
          id: String(c.id),
          eventId: String(c.event_id),
          orderIndex: Number(c.order_index),
          name: String(c.name),
          locationLabel: String(c.location_label),
          cumulativeKm: Number(c.cumulative_km),
          type: String(c.control_type) as ControlType,
          isSecret: Boolean(c.is_secret),
          evidenceRequired: String(c.evidence_required) as EvidenceRequirement,
          instructions: String(c.instructions || ''),
          openTimeUtc: win ? String(win.open_time_utc) : new Date().toISOString(),
          closeTimeUtc: win ? String(win.close_time_utc) : new Date().toISOString(),
          formulaVersion: win ? String(win.formula_version) : 'ACP-BRM-2027-v1',
        };
      });

      const routeVersions: RouteVersion[] = await Promise.all(
        (routesRes.data || []).map(async (rv: Record<string, unknown>) => {
          const fileRow = rv.gpx_file_id ? (fileById.get(String(rv.gpx_file_id)) ?? null) : null;
          const previewPoints = await resolveRoutePreviewPoints(
            rv,
            fileRow,
            options.adminClientOverride,
          );
          return {
            id: String(rv.id),
            eventId: String(rv.event_id),
            versionNumber: Number(rv.version_number),
            fileName: String(fileRow?.original_file_name || `percurso_v${rv.version_number}.gpx`),
            originalGpxXml: '',
            technicalDistanceKm: Number(rv.technical_distance_km),
            elevationGainM: Number(rv.elevation_gain_m),
            pointCount: Number(rv.point_count),
            duplicatePointsDetected: Number(rv.duplicate_points_detected),
            distanceDiscrepancyFlag: Boolean(rv.distance_discrepancy_flag),
            justification: String(rv.justification),
            frozen: Boolean(rv.is_frozen),
            createdAt: String(rv.created_at),
            createdBy: String(rv.created_by_user_id || 'Organização'),
            previewPoints,
          };
        }),
      );

      // Registrations scoped appropriately
      const canReadAllOrgRegs =
        ctx.isSaasAdmin || ctx.permissions.has('registration.read');
      const allVisibleRegs = (regsRes.data || []).filter((r: Record<string, unknown>) => {
        if (canReadAllOrgRegs) return true;
        return ctx.linkedRiderId && String(r.rider_id) === ctx.linkedRiderId;
      });

      const registrations: Registration[] = allVisibleRegs.map((r: Record<string, unknown>) => ({
        id: String(r.id),
        eventId: String(r.event_id),
        tenantId: String(r.organization_id),
        riderId: String(r.rider_id),
        bibNumber: String(r.bib_number),
        category: String(r.category),
        status: String(r.status) as Registration['status'],
        termsAcceptedAt: String(r.terms_accepted_at),
        paymentStatus: String(r.payment_status) as Registration['paymentStatus'],
        amountCents: Number(r.fee_cents || 0),
        createdAt: String(r.created_at),
      }));

      // Riders: staff with registration.read sees org riders + riders registered in visible events; rider sees own profile
      const regRiderIds = new Set(registrations.map((r) => r.riderId));
      if (ctx.linkedRiderId) regRiderIds.add(ctx.linkedRiderId);
      if (requestedRiderId && (ctx.isSaasAdmin || canReadAllOrgRegs)) {
        regRiderIds.add(requestedRiderId);
      }

      let ridersRaw: Array<Record<string, unknown>> = [];
      if (canReadAllOrgRegs && ctx.activeOrganizationId) {
        const [orgRidersLink, regRidersQuery] = await Promise.all([
          admin
            .from('organization_riders')
            .select('rider_id')
            .eq('organization_id', ctx.activeOrganizationId),
          regRiderIds.size > 0
            ? admin.from('riders').select('*').in('id', Array.from(regRiderIds))
            : Promise.resolve({ data: [], error: null }),
        ]);
        const extraIds = (orgRidersLink.data || [])
          .map((x) => String(x.rider_id))
          .filter((id) => !regRiderIds.has(id));
        const extraRes =
          extraIds.length > 0
            ? await admin.from('riders').select('*').in('id', extraIds)
            : { data: [] };
        ridersRaw = [...(regRidersQuery.data || []), ...(extraRes.data || [])] as Array<
          Record<string, unknown>
        >;
      } else if (ctx.isSaasAdmin) {
        const { data: someRiders } = await admin.from('riders').select('*').limit(50);
        ridersRaw = (someRiders || []) as Array<Record<string, unknown>>;
      } else if (ctx.linkedRiderId) {
        const { data: selfRider } = await admin
          .from('riders')
          .select('*')
          .eq('id', ctx.linkedRiderId)
          .maybeSingle();
        if (selfRider) ridersRaw = [selfRider as Record<string, unknown>];
      }

      const canSeeEmergency = ctx.permissions.has('rider.read_emergency');
      const allowedEmergencyRiderIds = ridersRaw
        .map((r) => String(r.id))
        .filter((rid) => canSeeEmergency || (ctx.linkedRiderId && rid === ctx.linkedRiderId));

      const ecRes =
        allowedEmergencyRiderIds.length > 0
          ? await admin
              .from('rider_emergency_contacts')
              .select('*')
              .in('rider_id', allowedEmergencyRiderIds)
          : { data: [], error: null };

      const ecByRiderId = new Map<string, Record<string, unknown>>();
      for (const ec of (ecRes.data || []) as Array<Record<string, unknown>>) {
        if (!ecByRiderId.has(String(ec.rider_id))) {
          ecByRiderId.set(String(ec.rider_id), ec);
        }
      }

      const riders: RiderProfile[] = ridersRaw.map((r) => {
        const rid = String(r.id);
        const allowEc = canSeeEmergency || (ctx.linkedRiderId && rid === ctx.linkedRiderId);
        const ec = allowEc ? ecByRiderId.get(rid) : undefined;
        return {
          id: rid,
          fullName: String(r.full_name),
          email: String(r.email),
          birthDate: String(r.birth_date),
          cityState: String(r.city_state),
          clubAffiliation: String(r.home_club_name || 'Independente'),
          emergencyContactName: allowEc ? String(ec?.contact_name || 'Não informado') : 'Restrito (LGPD)',
          emergencyContactPhone: allowEc ? String(ec?.contact_phone || 'Não informado') : 'Restrito (LGPD)',
          participationConsentAt: String(r.participation_consent_at),
          marketingOptIn: Boolean(r.marketing_opt_in),
          retentionPolicyUntil: String(r.retention_policy_until),
        };
      });

      const riderMap = new Map(riders.map((r) => [r.id, r]));
      const regById = new Map(registrations.map((r) => [r.id, r]));

      const checkins: CheckinRecord[] = (checkinsRes.data || [])
        .filter((c: Record<string, unknown>) => canReadAllOrgRegs || String(c.rider_id) === ctx.linkedRiderId)
        .map((c: Record<string, unknown>) => ({
          id: String(c.id),
          eventId: String(c.event_id),
          registrationId: String(c.registration_id),
          riderId: String(c.rider_id),
          helmetChecked: Boolean(c.helmet_checked),
          frontLightChecked: Boolean(c.front_light_checked),
          rearLightChecked: Boolean(c.rear_light_checked),
          reflectiveVestChecked: Boolean(c.reflective_vest_checked),
          identityVerified: Boolean(c.identity_verified),
          operatorName: String(c.operator_name),
          recordedAtUtc: String(c.recorded_at_utc),
        }));

      const starts: StartWaveRecord[] = (startsRes.data || [])
        .filter((s: Record<string, unknown>) => canReadAllOrgRegs || String(s.rider_id) === ctx.linkedRiderId)
        .map((s: Record<string, unknown>) => ({
          id: String(s.id),
          eventId: String(s.event_id),
          registrationId: String(s.registration_id),
          riderId: String(s.rider_id),
          waveName: String(s.wave_name),
          officialStartUtc: String(s.official_start_utc),
          operatorName: String(s.operator_name),
        }));

      const passages: PassageRecord[] = (passagesRes.data || [])
        .filter((p: Record<string, unknown>) => visibleControlIdSet.has(String(p.control_id)))
        .filter((p: Record<string, unknown>) => canReadAllOrgRegs || String(p.rider_id) === ctx.linkedRiderId)
        .map((p: Record<string, unknown>) => ({
          id: String(p.id),
          idempotencyKey: String(p.idempotency_key),
          eventId: String(p.event_id),
          tenantId: String(p.organization_id),
          controlId: String(p.control_id),
          riderId: String(p.rider_id),
          bibNumber: String(p.bib_number),
          deviceTimestampUtc: String(p.device_timestamp_utc),
          serverReceivedUtc: String(p.server_received_utc),
          eventTimezone: String(p.event_timezone),
          origin: String(p.origin) as PassageRecord['origin'],
          fiscalName: String(p.recorded_by_name),
          deviceId: String(p.device_id_label),
          evidenceType: String(p.evidence_type) as EvidenceRequirement,
          evidenceNote: String(p.evidence_note || ''),
          anomalyFlags: Array.isArray(p.anomaly_flags) ? p.anomaly_flags.map(String) : [],
        }));

      const incidents: IncidentRecord[] = (incidentsRes.data || [])
        .filter(() => ctx.permissions.has('event.read') || ctx.isSaasAdmin)
        .map((i: Record<string, unknown>) => ({
          id: String(i.id),
          eventId: String(i.event_id),
          tenantId: String(i.organization_id),
          riderId: String(i.rider_id),
          controlId: i.control_id ? String(i.control_id) : undefined,
          severity: String(i.severity) as IncidentRecord['severity'],
          description: String(i.description),
          evidenceNote: String(i.evidence_note || ''),
          recordedBy: String(i.recorded_by_name),
          recordedAtUtc: String(i.recorded_at_utc),
        }));

      const abandonments: AbandonmentRecord[] = (abandonmentsRes.data || [])
        .filter((a: Record<string, unknown>) => canReadAllOrgRegs || String(a.rider_id) === ctx.linkedRiderId)
        .map((a: Record<string, unknown>) => ({
          id: String(a.id),
          eventId: String(a.event_id),
          tenantId: String(a.organization_id),
          riderId: String(a.rider_id),
          locationLabel: String(a.location_label),
          reason: String(a.reason),
          recordedBy: String(a.recorded_by_name),
          recordedAtUtc: String(a.recorded_at_utc),
        }));

      const confMap = new Map<string, Record<string, unknown>>();
      for (const c of (homConfsRes.data || []) as Array<Record<string, unknown>>) {
        confMap.set(`${c.event_id}:${c.rider_id}`, c);
      }

      const subByEvent = new Set(
        (homSubsRes.data || []).map((s: Record<string, unknown>) => String(s.event_id)),
      );

      const canReadResults = ctx.isSaasAdmin || ctx.permissions.has('result.read');
      const results: ResultCalculation[] = (resultVersionsRes.data || [])
        .filter((rv: Record<string, unknown>) => canReadResults || String(rv.rider_id) === ctx.linkedRiderId)
        .map((rv: Record<string, unknown>) => {
          const reg = regById.get(String(rv.registration_id));
          const rider = riderMap.get(String(rv.rider_id));
          const ev = events.find((e) => e.id === String(rv.event_id));
          const conf = confMap.get(`${rv.event_id}:${rv.rider_id}`);
          const internalStatus = mapStageOutcomeToInternalStatus(
            String(rv.result_stage),
            String(rv.operational_outcome),
          );

          let homologationStatus: HomologationStatus = 'not_submitted';
          if (ev?.context === 'amateur') {
            homologationStatus = 'not_applicable';
          } else if (conf) {
            homologationStatus = String(conf.confirmation_status) as HomologationStatus;
          } else if (
            subByEvent.has(String(rv.event_id)) &&
            (internalStatus === 'approved_by_organizer' || internalStatus === 'rectified')
          ) {
            homologationStatus = 'submitted';
          }

          return {
            id: String(rv.id),
            eventId: String(rv.event_id),
            tenantId: String(rv.organization_id),
            riderId: String(rv.rider_id),
            bibNumber: reg?.bibNumber || '—',
            riderName: rider?.fullName || 'Ciclista',
            category: reg?.category || 'BRM Único',
            startTimeUtc: rv.start_time_utc ? String(rv.start_time_utc) : null,
            finishTimeUtc: rv.finish_time_utc ? String(rv.finish_time_utc) : null,
            elapsedMinutes: rv.elapsed_minutes != null ? Number(rv.elapsed_minutes) : null,
            maxAllowedMinutes: Number(rv.max_allowed_minutes),
            controlsPassedCount: Number(rv.controls_passed_count),
            totalRequiredControlsCount: Number(rv.total_required_controls),
            missingControlNames: Array.isArray(rv.missing_control_names)
              ? rv.missing_control_names.map(String)
              : [],
            anomalies: Array.isArray(rv.anomalies) ? rv.anomalies.map(String) : [],
            internalStatus,
            homologationStatus,
            officialHomologationNumber: conf ? String(conf.official_homologation_number) : null,
            homologationSourceEntity: conf ? String(conf.issuing_entity) : null,
            homologationConfirmedAt: conf ? String(conf.confirmed_at_utc) : null,
            lastCalculatedUtc: String(rv.calculated_at_utc),
          };
        });

      const resultRevisions: ResultRevision[] = (resultReviewsRes.data || [])
        .filter(() => ctx.isSaasAdmin || ctx.permissions.has('result.read') || ctx.permissions.has('audit.read'))
        .map((rev: Record<string, unknown>) => ({
          id: String(rev.id),
          eventId: String(rev.event_id),
          riderId: String(rev.rider_id),
          previousStatus: mapStageOutcomeToInternalStatus(
            String(rev.previous_stage),
            String(rev.previous_outcome),
          ),
          newStatus: mapStageOutcomeToInternalStatus(
            String(rev.new_stage),
            String(rev.new_outcome),
          ),
          justification: String(rev.justification),
          revisedBy: String(rev.reviewed_by_name),
          revisedAtUtc: String(rev.reviewed_at_utc),
        }));

      const homologations: HomologationSubmission[] =
        ctx.isSaasAdmin || ctx.permissions.has('homologation.export') || ctx.permissions.has('result.read')
          ? await Promise.all(
              (homSubsRes.data || []).map(async (sub: Record<string, unknown>) => {
                const fileRow = sub.export_file_id
                  ? (fileById.get(String(sub.export_file_id)) ?? null)
                  : null;
                const csvPayload = await resolveCsvPayload(
                  sub,
                  fileRow,
                  options.adminClientOverride,
                );
                return {
                  id: String(sub.id),
                  eventId: String(sub.event_id),
                  tenantId: String(sub.organization_id),
                  ruleVersionId: String(sub.rule_version_id),
                  layoutVersion: String(sub.layout_version),
                  exportedBy: String(sub.exported_by_name),
                  exportedAtUtc: String(sub.exported_at_utc),
                  riderCount: Number(sub.rider_count),
                  status: String(sub.submission_status) as HomologationSubmission['status'],
                  externalReferenceCode: sub.external_reference_code
                    ? String(sub.external_reference_code)
                    : null,
                  notes: String(sub.notes || ''),
                  csvPayload,
                };
              }),
            )
          : [];

      const paymentRefMap = new Map(
        (paymentsRes.data || []).map((p: Record<string, unknown>) => [
          String(p.id),
          { ref: String(p.provider_reference), status: String(p.status) },
        ]),
      );

      const canReadFinance = ctx.isSaasAdmin || ctx.permissions.has('finance.read');
      const ledger: FinancialLedgerEntry[] = (finTxRes.data || [])
        .filter((tx: Record<string, unknown>) => {
          if (canReadFinance) return true;
          const reg = tx.registration_id ? regById.get(String(tx.registration_id)) : undefined;
          return Boolean(ctx.linkedRiderId && reg?.riderId === ctx.linkedRiderId);
        })
        .map((tx: Record<string, unknown>) => {
          const pay = tx.payment_id ? paymentRefMap.get(String(tx.payment_id)) : undefined;
          return {
            id: String(tx.id),
            eventId: String(tx.event_id),
            tenantId: String(tx.organization_id),
            registrationId: String(tx.registration_id || ''),
            type: String(tx.transaction_type).includes('refund') ? 'refund' : 'payment',
            amountCents: Math.abs(Number(tx.amount_cents)),
            providerRef: pay?.ref || String(tx.description),
            idempotencyKey: String(tx.idempotency_key),
            status: pay?.status === 'pending' ? 'pending' : 'reconciled',
            createdAtUtc: String(tx.created_at_utc),
          };
        });

      let auditLogs: AuditLog[] = [];
      if (ctx.isSaasAdmin || ctx.permissions.has('audit.read')) {
        const auditQuery = admin
          .from('audit_logs')
          .select('*')
          .order('timestamp_utc', { ascending: false })
          .limit(80);
        const { data: logsData } =
          ctx.activeOrganizationId && !ctx.isSaasAdmin
            ? await auditQuery.eq('organization_id', ctx.activeOrganizationId)
            : await auditQuery;
        auditLogs = (logsData || []).map((log: Record<string, unknown>) => ({
          id: String(log.id),
          tenantId: String(log.organization_id || ''),
          actorName: String(log.actor_name),
          actorRole: String(log.actor_role) as UserRole,
          action: String(log.action),
          entityType: String(log.entity_type),
          entityId: String(log.entity_id),
          deviceId: String(log.device_id_label),
          reason: String(log.reason),
          beforeSummary: log.before_summary ? JSON.stringify(log.before_summary) : undefined,
          afterSummary: log.after_summary ? JSON.stringify(log.after_summary) : undefined,
          timestampUtc: String(log.timestamp_utc),
        }));
      }

      // Qualifications (for requested rider if staff, or linked rider if rider)
      const targetRider =
        (requestedRiderId && (ctx.isSaasAdmin || canReadAllOrgRegs || requestedRiderId === ctx.linkedRiderId)
          ? riders.find((r) => r.id === requestedRiderId)
          : undefined) ||
        (ctx.linkedRiderId ? riders.find((r) => r.id === ctx.linkedRiderId) : undefined) ||
        riders[0];

      let pbp2027;
      let sr2026;
      if (targetRider) {
        const [qualData, pbpCfg, srCfg] = await Promise.all([
          loadMappedEventsAndResultsForQualification(targetRider.id, options.adminClientOverride),
          loadQualificationConfig('PBP-2027', options.adminClientOverride),
          loadQualificationConfig('SR-2026', options.adminClientOverride),
        ]);
        pbp2027 = evaluateRiderQualification({
          rider: targetRider,
          edition: 'PBP-2027',
          events: qualData.events,
          results: qualData.results,
          editionConfig: pbpCfg,
        });
        sr2026 = evaluateRiderQualification({
          rider: targetRider,
          edition: 'SR-2026',
          events: qualData.events,
          results: qualData.results,
          editionConfig: srCfg,
        });
      } else {
        const fallbackRider: RiderProfile = {
          id: ctx.userId,
          fullName: ctx.fullName,
          email: ctx.email,
          birthDate: '1990-01-01',
          cityState: 'Brasil',
          clubAffiliation: 'Sem vínculo',
          emergencyContactName: '',
          emergencyContactPhone: '',
          participationConsentAt: new Date().toISOString(),
          marketingOptIn: false,
          retentionPolicyUntil: '2031-01-01',
        };
        pbp2027 = evaluateRiderQualification({
          rider: fallbackRider,
          edition: 'PBP-2027',
          events: [],
          results: [],
        });
        sr2026 = evaluateRiderQualification({
          rider: fallbackRider,
          edition: 'SR-2026',
          events: [],
          results: [],
        });
      }

      res.json({
        tenants: visibleTenants,
        ruleVersions,
        riders,
        events,
        routeVersions,
        controls,
        registrations,
        checkins,
        starts,
        passages,
        incidents,
        abandonments,
        results,
        resultRevisions,
        homologations,
        ledger,
        auditLogs,
        qualifications: {
          pbp2027,
          sr2026,
        },
      });
    } catch (err) {
      sendError(res, err, 'Falha ao carregar dados operacionais do Supabase.');
    }
  });

  // POST /api/events (RF-004, RF-005, RN-001, RN-018)
  app.post('/api/events', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      const orgId = ctx.activeOrganizationId;
      if (!orgId) {
        throw new HttpError(403, 'Selecione uma organização com vínculo ativo para criar eventos.');
      }
      assertPermission(ctx, 'event.write');
      const admin = getAdmin();

      const {
        name,
        context,
        modality,
        nominalDistanceKm,
        dateLocal,
        startTimeLocal,
        timezone,
        capacity,
        ruleVersionId,
        categories,
        amateurFeeCents,
      } = req.body as {
        name: string;
        context: EventContext;
        modality: EventModality;
        nominalDistanceKm: number;
        dateLocal: string;
        startTimeLocal: string;
        timezone?: string;
        capacity: number;
        ruleVersionId: string;
        categories?: string[];
        amateurFeeCents?: number;
      };

      const { data: org, error: orgErr } = await admin
        .from('organizations')
        .select('*')
        .eq('id', orgId)
        .single();
      if (orgErr || !org) throw new HttpError(404, 'Organização não encontrada.');

      // RN-001: Only authorized organization can create official BRM
      if (context === 'brm' && (!org.allow_brm || org.authorization_status !== 'authorized_brm')) {
        throw new HttpError(
          403,
          `RN-001: A organização "${org.name}" não possui autorização ACP/Randonneurs Brasil para cadastrar BRM oficial.`,
        );
      }

      if (!name || !nominalDistanceKm || !dateLocal || !startTimeLocal || !ruleVersionId) {
        throw new HttpError(400, 'Campos obrigatórios ausentes (nome, distância, data, horário e regra).');
      }

      const ruleVersions = await loadRuleVersions(options.adminClientOverride);
      const rule = ruleVersions.find((r) => r.id === ruleVersionId);
      if (!rule) throw new HttpError(400, 'Versão de regulamento inválida.');

      const effectiveFee = context === 'brm' ? 0 : Math.max(0, Number(amateurFeeCents || 0));
      const tz = timezone || 'America/Sao_Paulo';
      const resolvedCategories =
        context === 'brm'
          ? ['BRM Único']
          : categories && categories.length > 0
            ? categories
            : ['Geral Masculino', 'Geral Feminino'];

      const { data: createdEvent, error: evErr } = await admin
        .from('events')
        .insert({
          organization_id: org.id,
          name: name.trim(),
          context,
          modality,
          nominal_distance_km: Number(nominalDistanceKm),
          date_local: dateLocal,
          start_time_local: startTimeLocal,
          timezone: tz,
          capacity: Math.max(10, Number(capacity || 100)),
          status: 'published',
          rule_version_id: rule.id,
          categories: resolvedCategories,
          amateur_fee_cents: effectiveFee,
          created_by: ctx.userId,
        })
        .select('*')
        .single();

      if (evErr || !createdEvent) {
        throw new HttpError(400, evErr?.message || 'Erro ao criar evento.');
      }

      const sanctionReference =
        context === 'brm'
          ? `ACP-${org.acp_code ?? '000'}-${dateLocal.slice(0, 4)}`
          : `LOCAL-${dateLocal.slice(0, 4)}`;

      await admin.from('event_authorizations').insert({
        organization_id: org.id,
        event_id: createdEvent.id,
        issuing_entity: org.sanction_entity || 'Organização Local',
        external_reference_code: sanctionReference,
        sanction_status: context === 'brm' ? 'verified_official' : 'amateur_local',
        authorized_at: dateLocal,
        verified_by_user_id: ctx.userId,
      });

      const startUtc = buildEventStartUtc(dateLocal, startTimeLocal, tz);
      const initialControls = calculateControlWindows({
        eventId: String(createdEvent.id),
        startUtcIso: startUtc,
        nominalDistanceKm: Number(createdEvent.nominal_distance_km),
        context,
        rule,
        controls: [
          {
            name: 'Largada Oficial',
            locationLabel: String(org.city_state),
            cumulativeKm: 0,
            type: 'largada',
            isSecret: false,
            evidenceRequired: 'qr_digital',
            instructions: 'Check-in e vistoria de segurança obrigatórios.',
          },
          {
            name: 'PC1 · Ponto Intermediário',
            locationLabel: `Km ${Math.round(Number(createdEvent.nominal_distance_km) / 2)}`,
            cumulativeKm: Math.round(Number(createdEvent.nominal_distance_km) / 2),
            type: context === 'brm' ? 'controle_humano' : 'controle_digital',
            isSecret: false,
            evidenceRequired: context === 'brm' ? 'cartao_passaporte' : 'qr_digital',
            instructions: 'Registro de passagem obrigatório.',
          },
          {
            name: 'Chegada Oficial',
            locationLabel: String(org.city_state),
            cumulativeKm: Number(createdEvent.nominal_distance_km),
            type: 'chegada',
            isSecret: false,
            evidenceRequired: context === 'brm' ? 'cartao_passaporte' : 'qr_digital',
            instructions: 'Conferência final de passagem.',
          },
        ],
      });

      const insertedControls: ControlPoint[] = [];
      for (const ctrl of initialControls) {
        const { data: ctrlRow, error: ctrlErr } = await admin
          .from('controls')
          .insert({
            organization_id: org.id,
            event_id: createdEvent.id,
            order_index: ctrl.orderIndex,
            name: ctrl.name,
            location_label: ctrl.locationLabel,
            location_geog: `SRID=4326;POINT(${(-46.63 + ctrl.orderIndex * 0.05).toFixed(5)} ${(-23.55 + ctrl.orderIndex * 0.03).toFixed(5)})`,
            cumulative_km: ctrl.cumulativeKm,
            control_type: ctrl.type,
            is_secret: ctrl.isSecret,
            evidence_required: ctrl.evidenceRequired,
            instructions: ctrl.instructions,
          })
          .select('*')
          .single();
        if (ctrlErr || !ctrlRow) {
          throw new HttpError(500, ctrlErr?.message || 'Erro ao persistir controles iniciais.');
        }

        await admin.from('control_windows').insert({
          organization_id: org.id,
          event_id: createdEvent.id,
          control_id: ctrlRow.id,
          rule_version_id: rule.id,
          formula_version: ctrl.formulaVersion,
          open_time_utc: ctrl.openTimeUtc,
          close_time_utc: ctrl.closeTimeUtc,
        });

        insertedControls.push({ ...ctrl, id: String(ctrlRow.id) });
      }

      await insertAuditLog({
        organizationId: String(org.id),
        ctx,
        action: 'EVENT_CREATED',
        entityType: 'event',
        entityId: String(createdEvent.id),
        reason: `Criação de evento ${context.toUpperCase()} com regra pinada ${rule.versionLabel}`,
        afterSummary: `${createdEvent.name} (${createdEvent.nominal_distance_km}km)`,
        adminClientOverride: options.adminClientOverride,
      });

      res.status(201).json({
        event: {
          id: String(createdEvent.id),
          tenantId: String(createdEvent.organization_id),
          name: String(createdEvent.name),
          context: createdEvent.context,
          modality: createdEvent.modality,
          nominalDistanceKm: Number(createdEvent.nominal_distance_km),
          dateLocal: String(createdEvent.date_local),
          startTimeLocal: String(createdEvent.start_time_local).slice(0, 5),
          timezone: String(createdEvent.timezone),
          capacity: Number(createdEvent.capacity),
          status: createdEvent.status,
          ruleVersionId: String(createdEvent.rule_version_id),
          sanctionStatus: context === 'brm' ? 'verified_official' : 'amateur_local',
          sanctionEntity: String(org.sanction_entity),
          sanctionReference,
          activeRouteVersionId: null,
          categories: resolvedCategories,
          amateurFeeCents: effectiveFee,
          createdAtUtc: String(createdEvent.created_at),
        },
        controls: insertedControls,
      });
    } catch (err) {
      sendError(res, err, 'Erro interno ao criar evento.');
    }
  });

  // PATCH /api/events/:id/status
  app.patch('/api/events/:id/status', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'event.write');

      if (ev.status === 'closed' || ev.status === 'archived') {
        throw new HttpError(
          409,
          'Princípio de imutabilidade: prova encerrada não pode ser reaberta retroativamente.',
        );
      }

      const { status, reason } = req.body as { status: CyclingEvent['status']; reason?: string };
      const prevStatus = String(ev.status);

      const { data: updated, error: updErr } = await admin
        .from('events')
        .update({
          status,
          closed_at: status === 'closed' ? new Date().toISOString() : null,
        })
        .eq('id', ev.id)
        .select('*')
        .single();
      if (updErr || !updated) throw new HttpError(400, updErr?.message || 'Falha ao atualizar status.');

      if (status === 'closed' && ev.active_route_version_id) {
        await admin
          .from('route_versions')
          .update({ is_frozen: true })
          .eq('id', ev.active_route_version_id);
      }

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'EVENT_STATUS_CHANGED',
        entityType: 'event',
        entityId: String(ev.id),
        reason: reason || 'Atualização de ciclo de vida do evento',
        beforeSummary: `status=${prevStatus}`,
        afterSummary: `status=${status}`,
      });

      res.json({ event: updated });
    } catch (err) {
      sendError(res, err, 'Erro ao atualizar status do evento.');
    }
  });

  // POST /api/events/:id/routes/import-gpx (RF-006, RF-007 -> Private Storage + PostGIS LineString)
  app.post('/api/events/:id/routes/import-gpx', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'route.write');

      if (ev.status === 'closed' || ev.status === 'archived') {
        throw new HttpError(409, 'RF-007: Percurso congelado porque o evento já foi encerrado.');
      }

      const { fileName, gpxXml, justification } = req.body as {
        fileName: string;
        gpxXml: string;
        justification?: string;
      };

      const { data: existingVersions } = await admin
        .from('route_versions')
        .select('id, version_number')
        .eq('event_id', ev.id)
        .order('version_number', { ascending: false });

      if ((existingVersions?.length ?? 0) > 0 && (!justification || justification.trim().length < 5)) {
        throw new HttpError(
          400,
          'RF-007: Alterações de percurso após publicação exigem justificativa auditada.',
        );
      }

      const parsed = parseGpxXml(gpxXml);
      if (!parsed.valid) {
        throw new HttpError(400, parsed.error || 'GPX inválido.');
      }

      const versionNumber = ((existingVersions?.[0]?.version_number as number | undefined) ?? 0) + 1;
      const safeFileName = (fileName || `percurso_v${versionNumber}.gpx`).replace(/[^a-zA-Z0-9._-]/g, '_');
      const objectPath = `${ev.organization_id}/${ev.id}/v${versionNumber}_${Date.now()}_${safeFileName}`;
      const gpxBuffer = Buffer.from(gpxXml, 'utf8');
      const checksum = sha256Hex(gpxXml);

      const { error: uploadErr } = await admin.storage
        .from('gpx-routes')
        .upload(objectPath, gpxBuffer, {
          contentType: 'application/gpx+xml',
          upsert: false,
        });
      if (uploadErr) {
        throw new HttpError(500, `Falha ao enviar GPX ao Storage privado: ${uploadErr.message}`);
      }

      const { data: fileRow, error: fileErr } = await admin
        .from('files')
        .insert({
          organization_id: ev.organization_id,
          file_category: 'gpx_route',
          storage_bucket: 'gpx-routes',
          storage_object_path: objectPath,
          original_file_name: safeFileName,
          mime_type: 'application/gpx+xml',
          byte_size: gpxBuffer.byteLength,
          sha256_checksum: checksum,
          uploaded_by_user_id: ctx.userId,
        })
        .select('*')
        .single();

      if (fileErr || !fileRow) {
        throw new HttpError(500, `Falha ao registrar metadados do arquivo GPX: ${fileErr?.message || ''}`);
      }

      const discrepancyPct =
        Math.abs(parsed.technicalDistanceKm - Number(ev.nominal_distance_km)) /
        Number(ev.nominal_distance_km);
      const distanceDiscrepancyFlag = discrepancyPct > 0.08;
      const routeEwkt = buildRouteEwkt(parsed.trackPoints);
      const finalJustification = justification?.trim() || 'Importação inicial de percurso GPX';

      const { data: rvRow, error: rvErr } = await admin
        .from('route_versions')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          version_number: versionNumber,
          gpx_file_id: fileRow.id,
          route_geometry: routeEwkt,
          technical_distance_km: parsed.technicalDistanceKm,
          elevation_gain_m: parsed.elevationGainM,
          point_count: parsed.pointCount,
          duplicate_points_detected: parsed.duplicatePointsDetected,
          distance_discrepancy_flag: distanceDiscrepancyFlag,
          justification: finalJustification,
          is_frozen: false,
          created_by_user_id: ctx.userId,
        })
        .select('*')
        .single();

      if (rvErr || !rvRow) {
        throw new HttpError(400, `Erro ao salvar versão de percurso PostGIS: ${rvErr?.message || ''}`);
      }

      gpxPreviewCache.set(`${fileRow.id}:${checksum}`, parsed.previewPoints);

      await admin
        .from('events')
        .update({ active_route_version_id: rvRow.id })
        .eq('id', ev.id);

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'ROUTE_GPX_IMPORTED',
        entityType: 'route_version',
        entityId: String(rvRow.id),
        reason: finalJustification,
        afterSummary: `v${versionNumber}: ${parsed.technicalDistanceKm}km / D+ ${parsed.elevationGainM}m`,
      });

      res.status(201).json({
        routeVersion: {
          id: String(rvRow.id),
          eventId: String(ev.id),
          versionNumber,
          fileName: safeFileName,
          originalGpxXml: '',
          technicalDistanceKm: parsed.technicalDistanceKm,
          elevationGainM: parsed.elevationGainM,
          pointCount: parsed.pointCount,
          duplicatePointsDetected: parsed.duplicatePointsDetected,
          distanceDiscrepancyFlag,
          justification: finalJustification,
          frozen: false,
          createdAt: String(rvRow.created_at),
          createdBy: ctx.fullName,
          previewPoints: parsed.previewPoints,
        },
      });
    } catch (err) {
      sendError(res, err, 'Erro ao importar arquivo GPX.');
    }
  });

  // POST /api/events/:id/controls (RF-008, RF-009, RF-014)
  app.post('/api/events/:id/controls', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'route.write');

      if (ev.status === 'closed' || ev.status === 'archived') {
        throw new HttpError(409, 'Controles não podem ser alterados após o encerramento da prova.');
      }

      const {
        name,
        locationLabel,
        cumulativeKm,
        type,
        isSecret,
        evidenceRequired,
        instructions,
        lat,
        lon,
      } = req.body as {
        name: string;
        locationLabel: string;
        cumulativeKm: number;
        type: ControlType;
        isSecret?: boolean;
        evidenceRequired: EvidenceRequirement;
        instructions?: string;
        lat?: number;
        lon?: number;
      };

      if (!name || cumulativeKm === undefined || Number.isNaN(Number(cumulativeKm))) {
        throw new HttpError(400, 'Nome do controle e quilometragem acumulada são obrigatórios.');
      }

      const [rules, existingRes] = await Promise.all([
        loadRuleVersions(),
        admin
          .from('controls')
          .select('*')
          .eq('event_id', ev.id)
          .order('cumulative_km', { ascending: true }),
      ]);
      const rule = rules.find((r) => r.id === String(ev.rule_version_id));
      const existing = existingRes.data || [];

      const safeLon = Number.isFinite(lon) ? Number(lon) : -46.63;
      const safeLat = Number.isFinite(lat) ? Number(lat) : -23.55;

      const tempOrder = existing.length + 100;
      const { data: insertedCtrl, error: insErr } = await admin
        .from('controls')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          route_version_id: ev.active_route_version_id || null,
          order_index: tempOrder,
          name: name.trim(),
          location_label: locationLabel?.trim() || `Km ${cumulativeKm}`,
          location_geog: `SRID=4326;POINT(${safeLon.toFixed(6)} ${safeLat.toFixed(6)})`,
          cumulative_km: Number(cumulativeKm),
          control_type: type,
          is_secret: Boolean(isSecret) || type === 'controle_secreto',
          evidence_required: evidenceRequired || 'cartao_passaporte',
          instructions: instructions?.trim() || 'Seguir protocolo padrão do controle.',
        })
        .select('*')
        .single();

      if (insErr || !insertedCtrl) {
        throw new HttpError(400, insErr?.message || 'Falha ao inserir ponto de controle.');
      }

      // If fiscal creates/adds or organizer wants immediate access for assigned fiscal
      if (insertedCtrl.is_secret && ctx.activeMembership) {
        await admin.from('control_assignments').upsert(
          {
            organization_id: ev.organization_id,
            event_id: ev.id,
            control_id: insertedCtrl.id,
            membership_id: ctx.activeMembership.membershipId,
            is_active: true,
            assigned_by_user_id: ctx.userId,
          },
          { onConflict: 'control_id,membership_id' },
        );
      }

      const allControls = [...existing, insertedCtrl];
      const startUtc = buildEventStartUtc(
        String(ev.date_local),
        String(ev.start_time_local).slice(0, 5),
        String(ev.timezone),
      );
      const recalculated = calculateControlWindows({
        eventId: String(ev.id),
        startUtcIso: startUtc,
        nominalDistanceKm: Number(ev.nominal_distance_km),
        context: ev.context as EventContext,
        rule,
        controls: allControls.map((c) => ({
          id: String(c.id),
          name: String(c.name),
          locationLabel: String(c.location_label),
          cumulativeKm: Number(c.cumulative_km),
          type: String(c.control_type) as ControlType,
          isSecret: Boolean(c.is_secret),
          evidenceRequired: String(c.evidence_required) as EvidenceRequirement,
          instructions: String(c.instructions || ''),
        })),
      });

      // Avoid unique (event_id, order_index) collision during reorder by shifting then setting final order_index
      for (let i = 0; i < recalculated.length; i++) {
        await admin
          .from('controls')
          .update({ order_index: 1000 + i + 1 })
          .eq('id', recalculated[i].id);
      }
      for (const ctrl of recalculated) {
        await admin
          .from('controls')
          .update({ order_index: ctrl.orderIndex })
          .eq('id', ctrl.id);
        await admin.from('control_windows').upsert(
          {
            organization_id: ev.organization_id,
            event_id: ev.id,
            control_id: ctrl.id,
            rule_version_id: ev.rule_version_id,
            formula_version: ctrl.formulaVersion,
            open_time_utc: ctrl.openTimeUtc,
            close_time_utc: ctrl.closeTimeUtc,
            calculated_at: new Date().toISOString(),
          },
          { onConflict: 'control_id' },
        );
      }

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'CONTROL_ADDED_RECALCULATED',
        entityType: 'event',
        entityId: String(ev.id),
        reason: `Adição do ponto "${name}" (km ${cumulativeKm}) com recálculo pelo motor ${rule?.versionLabel ?? ''}`,
        afterSummary: `Total de controles: ${recalculated.length}`,
      });

      res.status(201).json({ controls: recalculated });
    } catch (err) {
      sendError(res, err, 'Erro ao cadastrar ponto de controle.');
    }
  });

  // POST /api/events/:id/registrations (RF-010, RN-016, RN-018)
  app.post('/api/events/:id/registrations', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');

      const { riderId, category, termsAccepted } = req.body as {
        riderId: string;
        category?: string;
        termsAccepted: boolean;
      };

      const isStaff =
        ctx.isSaasAdmin ||
        ctx.memberships.some(
          (m) =>
            m.organizationId === String(ev.organization_id) &&
            m.permissions.includes('registration.write'),
        );
      const isSelfRider = ctx.linkedRiderId === riderId;

      if (!isStaff && !isSelfRider) {
        throw new HttpError(403, 'Sem autorização para inscrever este ciclista.');
      }
      if (!termsAccepted) {
        throw new HttpError(400, 'Aceite explícito dos termos de participação é obrigatório.');
      }

      const { data: rider, error: riderErr } = await admin
        .from('riders')
        .select('*')
        .eq('id', riderId)
        .single();
      if (riderErr || !rider) throw new HttpError(404, 'Ciclista não encontrado.');

      const { data: existingRegs } = await admin
        .from('registrations')
        .select('id, status, rider_id')
        .eq('event_id', ev.id);

      if ((existingRegs || []).some((r) => r.rider_id === rider.id && r.status !== 'cancelled')) {
        throw new HttpError(409, 'Ciclista já possui inscrição ativa neste evento.');
      }

      const rules = await loadRuleVersions();
      const rule = rules.find((r) => r.id === String(ev.rule_version_id));
      const minAge = rule?.parameters?.minAgeYears ?? (ev.context === 'brm' ? 18 : 16);
      const riderAge = calculateAgeAtDate(String(rider.birth_date), String(ev.date_local));
      if (riderAge < minAge) {
        throw new HttpError(
          400,
          `RN-016: Idade mínima para este regulamento é ${minAge} anos na data da largada (ciclista terá ${riderAge} anos).`,
        );
      }

      const activeCount = (existingRegs || []).filter(
        (r) => r.status === 'confirmed' || r.status === 'pre_registered',
      ).length;
      const isWaitlist = activeCount >= Number(ev.capacity);
      const waitlistPosition = isWaitlist
        ? (existingRegs || []).filter((r) => r.status === 'waitlist').length + 1
        : null;

      const nextBib = String(101 + (existingRegs || []).length);
      const feeCents = ev.context === 'brm' ? 0 : Number(ev.amateur_fee_cents || 0);
      const paymentStatus =
        ev.context === 'brm'
          ? 'not_applicable_brm'
          : feeCents > 0
            ? 'pending'
            : 'paid';
      const regStatus = isWaitlist
        ? 'waitlist'
        : ev.context === 'amateur' && feeCents > 0
          ? 'pre_registered'
          : 'confirmed';

      const nowIso = new Date().toISOString();
      const { data: newReg, error: regErr } = await admin
        .from('registrations')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          rider_id: rider.id,
          bib_number: nextBib,
          category:
            ev.context === 'brm'
              ? 'BRM Único'
              : category ||
                (Array.isArray(ev.categories) && ev.categories[0] ? String(ev.categories[0]) : 'Geral'),
          status: regStatus,
          payment_status: paymentStatus,
          fee_cents: feeCents,
          discount_cents: 0,
          is_courtesy: false,
          waitlist_position: waitlistPosition,
          terms_accepted_at: nowIso,
        })
        .select('*')
        .single();

      if (regErr || !newReg) {
        throw new HttpError(400, regErr?.message || 'Erro ao salvar inscrição.');
      }

      await Promise.all([
        admin.from('registration_consents').insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          registration_id: newReg.id,
          rider_id: rider.id,
          consent_type: 'participation_terms',
          legal_basis: 'contract_execution',
          consent_version: rule?.versionLabel || 'v1',
          accepted: true,
          accepted_at_utc: nowIso,
        }),
        admin.from('organization_riders').upsert(
          {
            organization_id: ev.organization_id,
            rider_id: rider.id,
            status: 'active',
          },
          { onConflict: 'organization_id,rider_id' },
        ),
      ]);

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'REGISTRATION_CREATED',
        entityType: 'registration',
        entityId: String(newReg.id),
        reason: `Inscrição #${nextBib} para ${rider.full_name}`,
        afterSummary: `status=${newReg.status}, payment=${newReg.payment_status}`,
      });

      res.status(201).json({
        registration: {
          id: String(newReg.id),
          eventId: String(newReg.event_id),
          tenantId: String(newReg.organization_id),
          riderId: String(newReg.rider_id),
          bibNumber: String(newReg.bib_number),
          category: String(newReg.category),
          status: newReg.status,
          termsAcceptedAt: String(newReg.terms_accepted_at),
          paymentStatus: newReg.payment_status,
          amountCents: Number(newReg.fee_cents || 0),
          createdAt: String(newReg.created_at),
        },
      });
    } catch (err) {
      sendError(res, err, 'Erro ao criar inscrição.');
    }
  });

  // POST /api/webhooks/payment (Idempotent amateur payment confirmation, enforcing RN-018)
  app.post('/api/webhooks/payment', async (req, res) => {
    try {
      const admin = getSupabaseAdmin();
      const configuredSecret = (process.env.PAYMENT_WEBHOOK_SECRET || '').trim();
      const providedSecret = String(req.headers['x-webhook-secret'] || '').trim();

      let ctx: AuthenticatedContext | null = null;
      const secretOk = Boolean(configuredSecret && providedSecret && providedSecret === configuredSecret);
      if (!secretOk) {
        // Fallback: authenticated org staff with finance.write triggering manual/sandbox reconciliation
        ctx = await resolveAuthenticatedContext(req);
      }

      const { registrationId, idempotencyKey, providerRef } = req.body as {
        registrationId: string;
        idempotencyKey: string;
        providerRef?: string;
      };

      if (!idempotencyKey) throw new HttpError(400, 'Chave de idempotência obrigatória no webhook.');

      const { data: dupPayment } = await admin
        .from('payments')
        .select('*')
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();
      if (dupPayment) {
        res.json({ duplicate: true, entry: dupPayment });
        return;
      }

      const { data: reg, error: regErr } = await admin
        .from('registrations')
        .select('*')
        .eq('id', registrationId)
        .single();
      if (regErr || !reg) throw new HttpError(404, 'Inscrição não encontrada.');

      if (ctx) {
        assertOrgPermission(ctx, String(reg.organization_id), 'finance.write');
      }

      const { data: ev } = await admin
        .from('events')
        .select('id, context')
        .eq('id', reg.event_id)
        .single();
      if (ev?.context === 'brm') {
        throw new HttpError(403, 'RN-018: Cobrança SaaS/gateway desabilitada para eventos BRM.');
      }

      const grossCents = Math.max(1, Number(reg.fee_cents) - Number(reg.discount_cents || 0));
      const nowIso = new Date().toISOString();
      const ref = providerRef || `PIX-${Date.now().toString(36).toUpperCase()}`;

      const { data: paymentRow, error: payErr } = await admin
        .from('payments')
        .insert({
          organization_id: reg.organization_id,
          event_id: reg.event_id,
          idempotency_key: idempotencyKey,
          provider_name: 'pix_gateway',
          provider_reference: ref,
          gross_amount_cents: grossCents,
          status: 'reconciled',
          paid_at_utc: nowIso,
        })
        .select('*')
        .single();

      if (payErr || !paymentRow) {
        throw new HttpError(400, payErr?.message || 'Erro ao registrar pagamento.');
      }

      const { data: txRow, error: txErr } = await admin
        .from('financial_transactions')
        .insert({
          organization_id: reg.organization_id,
          event_id: reg.event_id,
          registration_id: reg.id,
          payment_id: paymentRow.id,
          idempotency_key: `tx-${idempotencyKey}`,
          transaction_type: 'payment',
          amount_cents: grossCents,
          currency_code: 'BRL',
          description: `Conciliação ${ref}`,
          recorded_by_user_id: ctx?.userId ?? null,
          created_at_utc: nowIso,
        })
        .select('*')
        .single();

      if (txErr || !txRow) {
        throw new HttpError(400, txErr?.message || 'Erro ao registrar lançamento financeiro.');
      }

      await admin.from('financial_allocations').insert({
        organization_id: reg.organization_id,
        event_id: reg.event_id,
        payment_id: paymentRow.id,
        transaction_id: txRow.id,
        registration_id: reg.id,
        allocated_cents: grossCents,
      });

      const { data: updatedReg } = await admin
        .from('registrations')
        .update({ payment_status: 'paid', status: 'confirmed' })
        .eq('id', reg.id)
        .select('*')
        .single();

      res.status(201).json({ duplicate: false, entry: txRow, registration: updatedReg });
    } catch (err) {
      sendError(res, err, 'Erro ao processar webhook de pagamento.');
    }
  });

  // POST /api/events/:id/checkins (RF-011)
  app.post('/api/events/:id/checkins', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'operation.checkin');

      const {
        registrationId,
        helmetChecked,
        frontLightChecked,
        rearLightChecked,
        reflectiveVestChecked,
        identityVerified,
      } = req.body as {
        registrationId: string;
        helmetChecked: boolean;
        frontLightChecked: boolean;
        rearLightChecked: boolean;
        reflectiveVestChecked: boolean;
        identityVerified: boolean;
      };

      const { data: reg } = await admin
        .from('registrations')
        .select('*')
        .eq('id', registrationId)
        .eq('event_id', ev.id)
        .maybeSingle();
      if (!reg) throw new HttpError(404, 'Inscrição não encontrada.');

      if (
        ev.context === 'brm' &&
        (!helmetChecked || !frontLightChecked || !rearLightChecked || !reflectiveVestChecked || !identityVerified)
      ) {
        throw new HttpError(
          400,
          'RF-011: Check-in BRM exige confirmação de identidade, capacete, farol dianteiro, lanterna traseira e colete refletivo.',
        );
      }

      const { data: existing } = await admin
        .from('checkins')
        .select('*')
        .eq('registration_id', reg.id)
        .maybeSingle();
      if (existing) {
        res.json({ checkin: existing, duplicate: true });
        return;
      }

      const { data: checkin, error: chkErr } = await admin
        .from('checkins')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          registration_id: reg.id,
          rider_id: reg.rider_id,
          helmet_checked: Boolean(helmetChecked),
          front_light_checked: Boolean(frontLightChecked),
          rear_light_checked: Boolean(rearLightChecked),
          reflective_vest_checked: Boolean(reflectiveVestChecked),
          identity_verified: Boolean(identityVerified),
          operator_user_id: ctx.userId,
          operator_name: ctx.fullName,
        })
        .select('*')
        .single();

      if (chkErr || !checkin) {
        throw new HttpError(400, chkErr?.message || 'Erro ao gravar check-in.');
      }

      res.status(201).json({ checkin });
    } catch (err) {
      sendError(res, err, 'Erro ao registrar check-in.');
    }
  });

  // POST /api/events/:id/starts (RF-012)
  app.post('/api/events/:id/starts', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'operation.checkin');

      const { registrationId, waveName } = req.body as { registrationId: string; waveName?: string };
      const { data: reg } = await admin
        .from('registrations')
        .select('*')
        .eq('id', registrationId)
        .eq('event_id', ev.id)
        .maybeSingle();
      if (!reg) throw new HttpError(404, 'Inscrição não encontrada.');

      const { data: existing } = await admin
        .from('start_records')
        .select('*')
        .eq('registration_id', reg.id)
        .maybeSingle();
      if (existing) {
        res.json({ start: existing, duplicate: true });
        return;
      }

      const officialStartUtc = buildEventStartUtc(
        String(ev.date_local),
        String(ev.start_time_local).slice(0, 5),
        String(ev.timezone),
      );

      const { data: startRow, error: startErr } = await admin
        .from('start_records')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          registration_id: reg.id,
          rider_id: reg.rider_id,
          wave_name: waveName || 'Pelotão Principal',
          official_start_utc: officialStartUtc,
          operator_user_id: ctx.userId,
          operator_name: ctx.fullName,
        })
        .select('*')
        .single();

      if (startErr || !startRow) {
        throw new HttpError(400, startErr?.message || 'Erro ao registrar largada.');
      }

      const { data: startCtrl } = await admin
        .from('controls')
        .select('id')
        .eq('event_id', ev.id)
        .eq('control_type', 'largada')
        .maybeSingle();

      if (startCtrl) {
        await admin.from('passage_records').upsert(
          {
            idempotency_key: `start-${reg.id}`,
            organization_id: ev.organization_id,
            event_id: ev.id,
            control_id: startCtrl.id,
            rider_id: reg.rider_id,
            bib_number: reg.bib_number,
            device_timestamp_utc: officialStartUtc,
            server_received_utc: new Date().toISOString(),
            event_timezone: ev.timezone,
            origin: 'online_panel',
            recorded_by_user_id: ctx.userId,
            recorded_by_name: ctx.fullName,
            device_id_label: ctx.deviceId,
            evidence_type: 'qr_digital',
            evidence_note: `Largada oficial (${startRow.wave_name})`,
            anomaly_flags: [],
          },
          { onConflict: 'idempotency_key', ignoreDuplicates: true },
        );
      }

      res.status(201).json({ start: startRow });
    } catch (err) {
      sendError(res, err, 'Erro ao registrar largada.');
    }
  });

  async function processSinglePassageDb(params: {
    ctx: AuthenticatedContext;
    ev: Record<string, unknown>;
    controlId: string;
    riderId: string;
    idempotencyKey: string;
    deviceTimestampUtc: string;
    origin: PassageRecord['origin'];
    deviceId: string;
    evidenceType: EvidenceRequirement;
    evidenceNote: string;
  }): Promise<{
    status: 'created' | 'duplicate_idempotent' | 'conflict';
    passageId?: string;
    message: string;
  }> {
    const admin = getSupabaseAdmin();
    const { ctx, ev, controlId, riderId, idempotencyKey } = params;
    const orgId = String(ev.organization_id);
    const eventId = String(ev.id);

    const { data: existingByKey } = await admin
      .from('passage_records')
      .select('id')
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();
    if (existingByKey) {
      return {
        status: 'duplicate_idempotent',
        passageId: String(existingByKey.id),
        message: 'Operação já sincronizada anteriormente (chave idempotente preservada sem duplicar).',
      };
    }

    const [{ data: control }, { data: win }] = await Promise.all([
      admin
        .from('controls')
        .select('*')
        .eq('id', controlId)
        .eq('event_id', eventId)
        .maybeSingle(),
      admin
        .from('control_windows')
        .select('*')
        .eq('control_id', controlId)
        .eq('event_id', eventId)
        .maybeSingle(),
    ]);
    if (!control) {
      return { status: 'conflict', message: 'Ponto de controle não pertence ao evento.' };
    }

    if (control.is_secret) {
      const allowed = await canAccessSecretControl(ctx, orgId, eventId, controlId);
      if (!allowed) {
        throw new HttpError(403, 'RF-014: Acesso restrito ao controle secreto; fiscal não atribuído.');
      }
    }

    const { data: reg } = await admin
      .from('registrations')
      .select('id, bib_number, status')
      .eq('event_id', eventId)
      .eq('rider_id', riderId)
      .neq('status', 'cancelled')
      .maybeSingle();
    if (!reg) {
      return { status: 'conflict', message: 'Ciclista não possui inscrição ativa neste evento.' };
    }

    const { data: existingSame } = await admin
      .from('passage_records')
      .select('id')
      .eq('event_id', eventId)
      .eq('control_id', controlId)
      .eq('rider_id', riderId)
      .limit(1);

    const ts = new Date(params.deviceTimestampUtc).getTime();
    if (Number.isNaN(ts)) {
      return { status: 'conflict', message: 'Timestamp do dispositivo inválido.' };
    }

    const anomalyFlags: string[] = [];
    if (win?.open_time_utc && ts < new Date(String(win.open_time_utc)).getTime()) {
      anomalyFlags.push('PASSAGEM_ANTES_ABERTURA');
    }
    if (win?.close_time_utc && ts > new Date(String(win.close_time_utc)).getTime()) {
      anomalyFlags.push('PASSAGEM_APOS_FECHAMENTO');
    }
    if (Math.abs(Date.now() - ts) > 36 * 3600_000 && params.origin === 'mobile_offline_sync') {
      anomalyFlags.push('RELOGIO_DISPOSITIVO_DIVERGENTE');
    }
    if ((existingSame?.length ?? 0) > 0) {
      anomalyFlags.push('DUPLICIDADE_CONTROLE_MESMO_CICLISTA');
    }

    const { data: inserted, error: insErr } = await admin
      .from('passage_records')
      .insert({
        idempotency_key: idempotencyKey,
        organization_id: orgId,
        event_id: eventId,
        control_id: controlId,
        rider_id: riderId,
        bib_number: String(reg.bib_number),
        device_timestamp_utc: new Date(ts).toISOString(),
        server_received_utc: new Date().toISOString(),
        event_timezone: String(ev.timezone),
        origin: params.origin,
        recorded_by_user_id: ctx.userId,
        recorded_by_name: ctx.fullName,
        device_id_label: params.deviceId,
        evidence_type: params.evidenceType,
        evidence_note: params.evidenceNote || '',
        anomaly_flags: anomalyFlags,
      })
      .select('id')
      .single();

    if (insErr || !inserted) {
      return { status: 'conflict', message: insErr?.message || 'Conflito ao persistir passagem.' };
    }

    return {
      status: 'created',
      passageId: String(inserted.id),
      message:
        anomalyFlags.length > 0
          ? `Passagem registrada com sinalização para revisão (${anomalyFlags.join(', ')}).`
          : 'Passagem registrada com sucesso.',
    };
  }

  // POST /api/events/:id/controls/:controlId/passages (RF-013, RN-014, RN-015)
  app.post('/api/events/:id/controls/:controlId/passages', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'operation.passage');

      const {
        riderId,
        idempotencyKey,
        deviceTimestampUtc,
        origin,
        evidenceType,
        evidenceNote,
      } = req.body as {
        riderId: string;
        idempotencyKey: string;
        deviceTimestampUtc?: string;
        origin?: PassageRecord['origin'];
        evidenceType?: EvidenceRequirement;
        evidenceNote?: string;
      };

      if (!idempotencyKey) {
        throw new HttpError(400, 'Chave de idempotência (UUID) obrigatória para registro de passagem.');
      }

      const result = await processSinglePassageDb({
        ctx,
        ev: ev as Record<string, unknown>,
        controlId: req.params.controlId,
        riderId,
        idempotencyKey,
        deviceTimestampUtc: deviceTimestampUtc || new Date().toISOString(),
        origin: origin || 'online_panel',
        deviceId: ctx.deviceId,
        evidenceType: evidenceType || 'cartao_passaporte',
        evidenceNote: evidenceNote || '',
      });

      if (result.status === 'conflict') {
        throw new HttpError(409, result.message);
      }

      res.status(result.status === 'created' ? 201 : 200).json(result);
    } catch (err) {
      sendError(res, err, 'Erro ao registrar passagem.');
    }
  });

  // POST /api/events/:id/passages/sync-batch (RF-023 Offline Idempotent Sync)
  app.post('/api/events/:id/passages/sync-batch', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'operation.passage');

      const { items } = req.body as {
        items: Array<{
          idempotencyKey: string;
          controlId: string;
          riderId: string;
          deviceTimestampUtc: string;
          deviceId: string;
          fiscalName: string;
          evidenceType: EvidenceRequirement;
          evidenceNote: string;
        }>;
      };
      if (!Array.isArray(items) || items.length === 0) {
        throw new HttpError(400, 'Lista de sincronização inválida ou vazia.');
      }

      const deviceUuid = items[0].deviceId || ctx.deviceId;
      const deviceDbId = await ensureActiveDevice(ctx, String(ev.organization_id), deviceUuid);

      const { data: batchRow, error: batchErr } = await admin
        .from('sync_batches')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          device_id: deviceDbId,
          idempotency_key: `batch-${crypto.randomUUID()}`,
          submitted_by_user_id: ctx.userId,
          item_count: items.length,
          batch_status: 'received',
        })
        .select('id')
        .single();

      if (batchErr || !batchRow) {
        throw new HttpError(500, `Falha ao abrir lote de sincronização: ${batchErr?.message || ''}`);
      }

      const outcomes = [];
      let hasConflicts = false;

      for (const item of items) {
        const outcome = await processSinglePassageDb({
          ctx,
          ev: ev as Record<string, unknown>,
          controlId: item.controlId,
          riderId: item.riderId,
          idempotencyKey: item.idempotencyKey,
          deviceTimestampUtc: item.deviceTimestampUtc,
          origin: 'mobile_offline_sync',
          deviceId: item.deviceId || ctx.deviceId,
          evidenceType: item.evidenceType,
          evidenceNote: item.evidenceNote,
        });

        if (outcome.status === 'conflict') hasConflicts = true;

        const resolutionStatus =
          outcome.status === 'created'
            ? 'applied'
            : outcome.status === 'duplicate_idempotent'
              ? 'duplicate_idempotent'
              : 'conflict_needs_review';

        await admin.from('sync_items').upsert(
          {
            organization_id: ev.organization_id,
            event_id: ev.id,
            batch_id: batchRow.id,
            idempotency_key: item.idempotencyKey,
            operation_type: 'passage',
            device_timestamp_utc: item.deviceTimestampUtc,
            resolution_status: resolutionStatus,
            conflict_reason: outcome.status === 'conflict' ? outcome.message : null,
            resulting_passage_id: outcome.passageId || null,
            payload_snapshot: item,
          },
          { onConflict: 'organization_id,idempotency_key', ignoreDuplicates: true },
        );

        outcomes.push({
          idempotencyKey: item.idempotencyKey,
          ...outcome,
        });
      }

      await admin
        .from('sync_batches')
        .update({ batch_status: hasConflicts ? 'processed_with_conflicts' : 'processed' })
        .eq('id', batchRow.id);

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'OFFLINE_BATCH_SYNCED',
        entityType: 'sync_batch',
        entityId: String(batchRow.id),
        reason: `Sincronização em lote de ${items.length} registro(s) offline`,
        afterSummary: outcomes.map((o) => `${o.idempotencyKey.slice(0, 8)}:${o.status}`).join(', '),
      });

      res.json({ outcomes });
    } catch (err) {
      sendError(res, err, 'Erro ao sincronizar lote offline.');
    }
  });

  // POST /api/events/:id/incidents (RF-016)
  app.post('/api/events/:id/incidents', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'operation.passage');

      const { riderId, controlId, severity, description, evidenceNote } = req.body as {
        riderId: string;
        controlId?: string;
        severity: 'observacao' | 'infracao' | 'seguranca';
        description: string;
        evidenceNote?: string;
      };
      if (!description) throw new HttpError(400, 'Descrição da ocorrência é obrigatória.');

      const { data: incident, error: incErr } = await admin
        .from('incidents')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          rider_id: riderId,
          control_id: controlId || null,
          severity: severity || 'observacao',
          description: description.trim(),
          evidence_note: evidenceNote?.trim() || '',
          recorded_by_user_id: ctx.userId,
          recorded_by_name: ctx.fullName,
        })
        .select('*')
        .single();

      if (incErr || !incident) {
        throw new HttpError(400, incErr?.message || 'Erro ao registrar ocorrência.');
      }

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'INCIDENT_RECORDED',
        entityType: 'incident',
        entityId: String(incident.id),
        reason: description.trim(),
      });

      res.status(201).json({ incident });
    } catch (err) {
      sendError(res, err, 'Erro ao registrar ocorrência.');
    }
  });

  // POST /api/events/:id/abandonments (RF-015)
  app.post('/api/events/:id/abandonments', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'operation.passage');

      const { riderId, locationLabel, reason } = req.body as {
        riderId: string;
        locationLabel: string;
        reason: string;
      };
      if (!riderId || !reason) {
        throw new HttpError(400, 'Ciclista e motivo do abandono são obrigatórios.');
      }

      const { data: abandonment, error: abnErr } = await admin
        .from('abandonments')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          rider_id: riderId,
          location_label: locationLabel?.trim() || 'Em rota',
          reason: reason.trim(),
          recorded_by_user_id: ctx.userId,
          recorded_by_name: ctx.fullName,
        })
        .select('*')
        .single();

      if (abnErr || !abandonment) {
        throw new HttpError(400, abnErr?.message || 'Erro ao registrar abandono.');
      }

      const { data: currentResult } = await admin
        .from('result_versions')
        .select('*')
        .eq('event_id', ev.id)
        .eq('rider_id', riderId)
        .eq('is_current', true)
        .maybeSingle();

      if (currentResult) {
        await admin
          .from('result_versions')
          .update({ is_current: false })
          .eq('id', currentResult.id);

        await admin.from('result_versions').insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          rider_id: riderId,
          registration_id: currentResult.registration_id,
          version_number: Number(currentResult.version_number) + 1,
          rule_version_id: currentResult.rule_version_id,
          result_stage: 'validated_by_organizer',
          operational_outcome: 'dnf',
          start_time_utc: currentResult.start_time_utc,
          finish_time_utc: null,
          elapsed_minutes: null,
          max_allowed_minutes: currentResult.max_allowed_minutes,
          controls_passed_count: currentResult.controls_passed_count,
          total_required_controls: currentResult.total_required_controls,
          missing_control_names: currentResult.missing_control_names,
          anomalies: currentResult.anomalies,
          is_current: true,
        });
      }

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'ABANDONMENT_RECORDED',
        entityType: 'abandonment',
        entityId: String(abandonment.id),
        reason: reason.trim(),
      });

      res.status(201).json({ abandonment });
    } catch (err) {
      sendError(res, err, 'Erro ao registrar abandono.');
    }
  });

  // POST /api/events/:id/results/recalculate (RF-018, RN-006)
  app.post('/api/events/:id/results/recalculate', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'result.review');

      const [rules, controlsRes, regsRes, passagesRes, startsRes, abnsRes, existingResultsRes] =
        await Promise.all([
          loadRuleVersions(),
          admin
            .from('controls')
            .select('*')
            .eq('event_id', ev.id)
            .order('order_index', { ascending: true }),
          admin
            .from('registrations')
            .select('*')
            .eq('event_id', ev.id)
            .neq('status', 'cancelled')
            .neq('status', 'waitlist'),
          admin.from('passage_records').select('*').eq('event_id', ev.id),
          admin.from('start_records').select('*').eq('event_id', ev.id),
          admin.from('abandonments').select('*').eq('event_id', ev.id),
          admin
            .from('result_versions')
            .select('*')
            .eq('event_id', ev.id)
            .order('version_number', { ascending: false }),
        ]);

      const rule = rules.find((r) => r.id === String(ev.rule_version_id));
      const maxAllowedMinutes =
        ev.context === 'brm'
          ? getBrmMaxMinutes(Number(ev.nominal_distance_km), rule)
          : Math.max(360, Math.round((Number(ev.nominal_distance_km) / 12) * 60));

      const eventControls = controlsRes.data || [];
      const finishControl = eventControls.find((c) => c.control_type === 'chegada');
      const allPassages = passagesRes.data || [];
      const allStarts = startsRes.data || [];
      const allAbns = abnsRes.data || [];
      const allExisting = existingResultsRes.data || [];

      const createdOrKept: Array<Record<string, unknown>> = [];

      for (const reg of regsRes.data || []) {
        const riderVersions = allExisting.filter((rv) => rv.rider_id === reg.rider_id);
        const currentRv = riderVersions.find((rv) => rv.is_current === true) ?? riderVersions[0];
        const nextVersionNumber = (riderVersions[0]?.version_number ?? 0) + 1;

        const riderPassages = allPassages.filter((p) => p.rider_id === reg.rider_id);
        const startRec = allStarts.find((s) => s.registration_id === reg.id);
        const abandonment = allAbns.find((a) => a.rider_id === reg.rider_id);

        const passedControlIds = new Set(riderPassages.map((p) => String(p.control_id)));
        const missingControlNames = eventControls
          .filter((c) => !passedControlIds.has(String(c.id)))
          .map((c) => String(c.name));

        const anomalies = Array.from(
          new Set(
            riderPassages.flatMap((p) =>
              Array.isArray(p.anomaly_flags) ? p.anomaly_flags.map(String) : [],
            ),
          ),
        );

        const finishPassage = finishControl
          ? riderPassages
              .filter((p) => p.control_id === finishControl.id)
              .sort((a, b) =>
                String(a.device_timestamp_utc).localeCompare(String(b.device_timestamp_utc)),
              )[0]
          : undefined;

        const startTimeUtc = startRec?.official_start_utc ? String(startRec.official_start_utc) : null;
        const finishTimeUtc = finishPassage?.device_timestamp_utc
          ? String(finishPassage.device_timestamp_utc)
          : null;

        let elapsedMinutes: number | null = null;
        if (startTimeUtc && finishTimeUtc) {
          elapsedMinutes = Math.max(
            1,
            Math.round((new Date(finishTimeUtc).getTime() - new Date(startTimeUtc).getTime()) / 60_000),
          );
          if (elapsedMinutes > maxAllowedMinutes) {
            anomalies.push('TEMPO_EXCEDIDO');
          }
        }

        let resultStage: 'preliminary_operational' | 'validated_by_organizer' | 'rectified_by_organizer' =
          'preliminary_operational';
        let operationalOutcome: 'pending' | 'finished' | 'dnf' | 'dsq' = 'pending';

        if (abandonment) {
          resultStage = 'validated_by_organizer';
          operationalOutcome = 'dnf';
        } else if (
          currentRv &&
          (currentRv.result_stage === 'validated_by_organizer' ||
            currentRv.result_stage === 'rectified_by_organizer')
        ) {
          resultStage = currentRv.result_stage;
          operationalOutcome = currentRv.operational_outcome;
        }

        if (currentRv) {
          await admin.from('result_versions').update({ is_current: false }).eq('id', currentRv.id);
        }

        const { data: insertedRv, error: rvErr } = await admin
          .from('result_versions')
          .insert({
            organization_id: ev.organization_id,
            event_id: ev.id,
            rider_id: reg.rider_id,
            registration_id: reg.id,
            version_number: nextVersionNumber,
            rule_version_id: ev.rule_version_id,
            result_stage: resultStage,
            operational_outcome: operationalOutcome,
            start_time_utc: startTimeUtc,
            finish_time_utc: finishTimeUtc,
            elapsed_minutes: elapsedMinutes,
            max_allowed_minutes: maxAllowedMinutes,
            controls_passed_count: passedControlIds.size,
            total_required_controls: eventControls.length,
            missing_control_names: missingControlNames,
            anomalies,
            is_current: true,
          })
          .select('*')
          .single();

        if (rvErr) throw new HttpError(400, rvErr.message);
        if (insertedRv) createdOrKept.push(insertedRv);
      }

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'RESULTS_RECALCULATED',
        entityType: 'event',
        entityId: String(ev.id),
        reason: 'Recálculo preliminar de tempos e conferência de controles',
        afterSummary: `${createdOrKept.length} resultado(s) atualizado(s)`,
      });

      res.json({ results: createdOrKept });
    } catch (err) {
      sendError(res, err, 'Erro ao recalcular resultados.');
    }
  });

  // POST /api/events/:id/results/:riderId/review (RF-019, RN-008, RN-015)
  app.post('/api/events/:id/results/:riderId/review', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'result.review');

      const { newStatus, justification, rectifiedFinishUtc } = req.body as {
        newStatus: InternalResultStatus;
        justification: string;
        rectifiedFinishUtc?: string;
      };
      if (!justification || justification.trim().length < 5) {
        throw new HttpError(400, 'RN-008: Toda revisão ou retificação exige justificativa auditada.');
      }

      const { data: currentRv } = await admin
        .from('result_versions')
        .select('*')
        .eq('event_id', ev.id)
        .eq('rider_id', req.params.riderId)
        .eq('is_current', true)
        .maybeSingle();

      if (!currentRv) {
        throw new HttpError(404, 'Resultado não encontrado para este ciclista.');
      }

      const { data: reg } = await admin
        .from('registrations')
        .select('bib_number')
        .eq('id', currentRv.registration_id)
        .single();

      let finishTimeUtc = currentRv.finish_time_utc ? String(currentRv.finish_time_utc) : null;
      let elapsedMinutes = currentRv.elapsed_minutes != null ? Number(currentRv.elapsed_minutes) : null;

      // RN-015: Never delete or mutate original passage; append new rectification passage + passage_corrections
      if (rectifiedFinishUtc) {
        const { data: finishCtrl } = await admin
          .from('controls')
          .select('id')
          .eq('event_id', ev.id)
          .eq('control_type', 'chegada')
          .maybeSingle();

        if (finishCtrl) {
          const { data: prevFinish } = await admin
            .from('passage_records')
            .select('id')
            .eq('event_id', ev.id)
            .eq('rider_id', req.params.riderId)
            .eq('control_id', finishCtrl.id)
            .order('server_received_utc', { ascending: true })
            .limit(1)
            .maybeSingle();

          const { data: rectPassage } = await admin
            .from('passage_records')
            .insert({
              idempotency_key: `rect-${crypto.randomUUID()}`,
              organization_id: ev.organization_id,
              event_id: ev.id,
              control_id: finishCtrl.id,
              rider_id: req.params.riderId,
              bib_number: String(reg?.bib_number || '—'),
              device_timestamp_utc: rectifiedFinishUtc,
              server_received_utc: new Date().toISOString(),
              event_timezone: ev.timezone,
              origin: 'manual_rectification',
              recorded_by_user_id: ctx.userId,
              recorded_by_name: ctx.fullName,
              device_id_label: ctx.deviceId,
              evidence_type: 'cartao_passaporte',
              evidence_note: `Retificação auditada: ${justification.trim()}`,
              anomaly_flags: [],
            })
            .select('id')
            .single();

          if (prevFinish && rectPassage) {
            await admin.from('passage_corrections').insert({
              organization_id: ev.organization_id,
              event_id: ev.id,
              original_passage_id: prevFinish.id,
              corrected_passage_id: rectPassage.id,
              correction_type: 'timestamp_rectification',
              corrected_timestamp_utc: rectifiedFinishUtc,
              justification: justification.trim(),
              corrected_by_user_id: ctx.userId,
              corrected_by_name: ctx.fullName,
              device_id_label: ctx.deviceId,
            });
          }

          finishTimeUtc = rectifiedFinishUtc;
          if (currentRv.start_time_utc) {
            elapsedMinutes = Math.max(
              1,
              Math.round(
                (new Date(rectifiedFinishUtc).getTime() -
                  new Date(String(currentRv.start_time_utc)).getTime()) /
                  60_000,
              ),
            );
          }
        }
      }

      const mappedNext = mapInternalStatusToStageOutcome(newStatus);
      const nextStage =
        mappedNext.stage === 'preliminary_operational'
          ? 'validated_by_organizer'
          : mappedNext.stage;
      const nextOutcome = mappedNext.outcome === 'pending' ? 'finished' : mappedNext.outcome;

      await admin.from('result_versions').update({ is_current: false }).eq('id', currentRv.id);

      const { data: newRv, error: rvErr } = await admin
        .from('result_versions')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          rider_id: currentRv.rider_id,
          registration_id: currentRv.registration_id,
          version_number: Number(currentRv.version_number) + 1,
          rule_version_id: currentRv.rule_version_id,
          result_stage: nextStage,
          operational_outcome: nextOutcome,
          start_time_utc: currentRv.start_time_utc,
          finish_time_utc: finishTimeUtc,
          elapsed_minutes: elapsedMinutes,
          max_allowed_minutes: currentRv.max_allowed_minutes,
          controls_passed_count: currentRv.controls_passed_count,
          total_required_controls: currentRv.total_required_controls,
          missing_control_names: currentRv.missing_control_names,
          anomalies: currentRv.anomalies,
          is_current: true,
        })
        .select('*')
        .single();

      if (rvErr || !newRv) {
        throw new HttpError(400, rvErr?.message || 'Falha ao publicar revisão de resultado.');
      }

      const { data: reviewRow, error: revErr } = await admin
        .from('result_reviews')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          rider_id: currentRv.rider_id,
          result_version_id: newRv.id,
          reviewer_membership_id:
            ctx.memberships.find((m) => m.organizationId === String(ev.organization_id))
              ?.membershipId || null,
          previous_stage: currentRv.result_stage,
          new_stage: nextStage,
          previous_outcome: currentRv.operational_outcome,
          new_outcome: nextOutcome,
          justification: justification.trim(),
          reviewed_by_user_id: ctx.userId,
          reviewed_by_name: ctx.fullName,
        })
        .select('*')
        .single();

      if (revErr) throw new HttpError(400, revErr.message);

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'RESULT_REVIEWED',
        entityType: 'result_version',
        entityId: String(newRv.id),
        reason: justification.trim(),
        beforeSummary: `stage=${currentRv.result_stage}, outcome=${currentRv.operational_outcome}`,
        afterSummary: `stage=${nextStage}, outcome=${nextOutcome}`,
      });

      res.json({ result: newRv, revision: reviewRow });
    } catch (err) {
      sendError(res, err, 'Erro ao revisar resultado.');
    }
  });

  // POST /api/events/:id/homologation/export (RF-020, RN-002, RN-009)
  app.post('/api/events/:id/homologation/export', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      const admin = getAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'homologation.export');

      if (ev.context !== 'brm') {
        throw new HttpError(400, 'RN-009: Provas amadoras não geram planilha de homologação BRM.');
      }

      const [{ data: authRow }, { data: orgRow }, { data: validatedResults }] = await Promise.all([
        admin.from('event_authorizations').select('*').eq('event_id', ev.id).maybeSingle(),
        admin.from('organizations').select('acp_code').eq('id', ev.organization_id).maybeSingle(),
        admin
          .from('result_versions')
          .select('*')
          .eq('event_id', ev.id)
          .eq('is_current', true)
          .in('result_stage', ['validated_by_organizer', 'rectified_by_organizer'])
          .eq('operational_outcome', 'finished'),
      ]);

      const approved = validatedResults || [];
      if (approved.length === 0) {
        throw new HttpError(
          400,
          'Não há resultados validados pelo organizador para exportar. Revise e aprove os resultados primeiro.',
        );
      }

      const approvedRiderIds = Array.from(new Set(approved.map((r) => String(r.rider_id))));
      const approvedRegIds = Array.from(new Set(approved.map((r) => String(r.registration_id))));

      const [{ data: confs }, { data: ridersRows }, { data: regsRows }] = await Promise.all([
        admin
          .from('homologation_confirmations')
          .select('rider_id, official_homologation_number')
          .eq('event_id', ev.id),
        approvedRiderIds.length > 0
          ? admin.from('riders').select('id, full_name, birth_date').in('id', approvedRiderIds)
          : Promise.resolve({ data: [] }),
        approvedRegIds.length > 0
          ? admin.from('registrations').select('id, bib_number').in('id', approvedRegIds)
          : Promise.resolve({ data: [] }),
      ]);

      const confMap = new Map(
        (confs || []).map((c) => [String(c.rider_id), String(c.official_homologation_number)]),
      );
      const riderById = new Map(
        ((ridersRows || []) as Array<Record<string, unknown>>).map((r) => [String(r.id), r]),
      );
      const regById = new Map(
        ((regsRows || []) as Array<Record<string, unknown>>).map((r) => [String(r.id), r]),
      );

      const lines = [
        'ACP_CLUB;EVENT_REF;MODALITY;EVENT_DATE;BIB;RIDER_NAME;BIRTH_DATE;ELAPSED_TIME;INTERNAL_STATUS;OFFICIAL_HOMOLOGATION_NUMBER',
        ...approved.map((r) => {
          const rider = riderById.get(String(r.rider_id));
          const reg = regById.get(String(r.registration_id));
          const internalStatus = mapStageOutcomeToInternalStatus(
            String(r.result_stage),
            String(r.operational_outcome),
          );
          return [
            orgRow?.acp_code || 'SEM_ACP',
            authRow?.external_reference_code || ev.id,
            ev.modality,
            ev.date_local,
            reg?.bib_number || '—',
            rider?.full_name || 'Ciclista',
            rider?.birth_date || '',
            formatMinutesToDuration(r.elapsed_minutes != null ? Number(r.elapsed_minutes) : null),
            internalStatus,
            confMap.get(String(r.rider_id)) || 'PENDENTE_ENTIDADE',
          ].join(';');
        }),
      ];

      const csvPayload = lines.join('\n');
      const checksum = sha256Hex(csvPayload);
      const fileName = `homologacao_${ev.id}_${Date.now()}.csv`;
      const objectPath = `${ev.organization_id}/${ev.id}/${fileName}`;
      const csvBuffer = Buffer.from(csvPayload, 'utf8');

      const { error: uploadErr } = await admin.storage
        .from('homologation-exports')
        .upload(objectPath, csvBuffer, { contentType: 'text/csv', upsert: false });
      if (uploadErr) {
        throw new HttpError(500, `Falha ao gravar arquivo CSV no Storage: ${uploadErr.message}`);
      }

      const { data: fileRow, error: fileErr } = await admin
        .from('files')
        .insert({
          organization_id: ev.organization_id,
          file_category: 'homologation_export',
          storage_bucket: 'homologation-exports',
          storage_object_path: objectPath,
          original_file_name: fileName,
          mime_type: 'text/csv',
          byte_size: csvBuffer.byteLength,
          sha256_checksum: checksum,
          uploaded_by_user_id: ctx.userId,
        })
        .select('id')
        .single();
      if (fileErr || !fileRow) {
        throw new HttpError(500, fileErr?.message || 'Erro ao registrar arquivo de homologação.');
      }

      csvPayloadCache.set(`${fileRow.id}:${checksum}`, csvPayload);

      const { data: subRow, error: subErr } = await admin
        .from('homologation_submissions')
        .insert({
          organization_id: ev.organization_id,
          event_id: ev.id,
          rule_version_id: ev.rule_version_id,
          layout_version: 'ACP-RB-CSV-2027',
          export_file_id: fileRow.id,
          rider_count: approved.length,
          submission_status: 'exported',
          notes: 'Arquivo gerado para submissão à Randonneurs Brasil / ACP. Aguardando retorno oficial.',
          exported_by_user_id: ctx.userId,
          exported_by_name: ctx.fullName,
        })
        .select('*')
        .single();
      if (subErr || !subRow) {
        throw new HttpError(400, subErr?.message || 'Erro ao criar lote de submissão.');
      }

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'HOMOLOGATION_EXPORTED',
        entityType: 'homologation_submission',
        entityId: String(subRow.id),
        reason: `Exportação oficial para ${approved.length} ciclista(s) sem declaração automática de homologação`,
        adminClientOverride: options.adminClientOverride,
      });

      res.status(201).json({
        submission: {
          id: String(subRow.id),
          eventId: String(subRow.event_id),
          tenantId: String(subRow.organization_id),
          ruleVersionId: String(subRow.rule_version_id),
          layoutVersion: String(subRow.layout_version),
          exportedBy: String(subRow.exported_by_name),
          exportedAtUtc: String(subRow.exported_at_utc),
          riderCount: Number(subRow.rider_count),
          status: subRow.submission_status,
          externalReferenceCode: null,
          notes: String(subRow.notes),
          csvPayload,
        },
      });
    } catch (err) {
      sendError(res, err, 'Erro ao gerar arquivo de homologação.');
    }
  });

  // POST /api/events/:id/homologation/confirm (RN-007)
  app.post('/api/events/:id/homologation/confirm', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const { data: ev, error: evErr } = await admin
        .from('events')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (evErr || !ev) throw new HttpError(404, 'Evento não encontrado.');
      assertOrgPermission(ctx, String(ev.organization_id), 'homologation.confirm');

      const { submissionId, externalReferenceCode, numberPrefix, sourceEntity } = req.body as {
        submissionId: string;
        externalReferenceCode: string;
        numberPrefix: string;
        sourceEntity?: string;
      };
      if (!externalReferenceCode || !numberPrefix) {
        throw new HttpError(
          400,
          'RN-007: Protocolo externo e código/prefixo oficial da entidade são obrigatórios.',
        );
      }

      const { data: submission, error: subErr } = await admin
        .from('homologation_submissions')
        .select('*')
        .eq('id', submissionId)
        .eq('event_id', ev.id)
        .single();
      if (subErr || !submission) throw new HttpError(404, 'Lote de submissão não encontrado.');

      const { data: eligibleResults } = await admin
        .from('result_versions')
        .select('*')
        .eq('event_id', ev.id)
        .eq('is_current', true)
        .in('result_stage', ['validated_by_organizer', 'rectified_by_organizer'])
        .eq('operational_outcome', 'finished');

      const eligible = eligibleResults || [];
      if (eligible.length === 0) {
        throw new HttpError(400, 'RN-007: Não há resultados validados elegíveis para confirmação.');
      }

      const entityName = sourceEntity?.trim() || 'ACP / Randonneurs Brasil';
      const nowIso = new Date().toISOString();

      await admin
        .from('homologation_submissions')
        .update({
          submission_status: 'confirmed',
          external_reference_code: externalReferenceCode.trim(),
          notes: `Confirmado externamente por ${entityName}`,
        })
        .eq('id', submission.id);

      const confirmations = [];
      for (let idx = 0; idx < eligible.length; idx++) {
        const r = eligible[idx];
        const { data: existingConf } = await admin
          .from('homologation_confirmations')
          .select('*')
          .eq('event_id', ev.id)
          .eq('rider_id', r.rider_id)
          .maybeSingle();
        if (existingConf) {
          confirmations.push(existingConf);
          continue;
        }

        const { data: confRow, error: confErr } = await admin
          .from('homologation_confirmations')
          .insert({
            organization_id: ev.organization_id,
            event_id: ev.id,
            submission_id: submission.id,
            rider_id: r.rider_id,
            result_version_id: r.id,
            confirmation_status: 'homologated',
            official_homologation_number: `${numberPrefix.trim()}-${String(idx + 1).padStart(3, '0')}`,
            issuing_entity: entityName,
            external_protocol_ref: externalReferenceCode.trim(),
            confirmed_at_utc: nowIso,
            recorded_by_user_id: ctx.userId,
          })
          .select('*')
          .single();

        if (confErr) throw new HttpError(400, confErr.message);
        if (confRow) confirmations.push(confRow);
      }

      await insertAuditLog({
        organizationId: String(ev.organization_id),
        ctx,
        action: 'HOMOLOGATION_CONFIRMED_EXTERNAL',
        entityType: 'homologation_submission',
        entityId: String(submission.id),
        reason: `Confirmação externa ${externalReferenceCode}`,
        afterSummary: `${confirmations.length} ciclista(s) homologado(s) oficialmente`,
      });

      res.json({ submission, confirmations });
    } catch (err) {
      sendError(res, err, 'Erro ao confirmar homologação externa.');
    }
  });

  // POST /api/rules (US-07: Publish new rule version without altering historical events)
  app.post('/api/rules', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      if (!ctx.isSaasAdmin) {
        throw new HttpError(
          403,
          'Apenas administradores da plataforma SaaS podem publicar novas versões normativas.',
        );
      }
      const admin = getAdmin();

      const { authorityName, scope, versionLabel, effectiveFrom, sourceUrl, formulaNotes } =
        req.body as {
          authorityName: 'ACP' | 'Randonneurs Brasil' | 'Organização Local';
          scope: 'BRM' | 'PBP' | 'Super Randonneur' | 'Amador';
          versionLabel: string;
          effectiveFrom: string;
          sourceUrl: string;
          formulaNotes: string;
        };

      if (!versionLabel || !effectiveFrom) {
        throw new HttpError(400, 'Identificador da versão e data de vigência são obrigatórios.');
      }

      let { data: ruleSet } = await admin
        .from('rule_sets')
        .select('id')
        .eq('authority_name', authorityName || 'ACP')
        .eq('scope', scope || 'BRM')
        .limit(1)
        .maybeSingle();

      if (!ruleSet) {
        const code = `${(authorityName || 'ACP').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${(scope || 'BRM').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
        const { data: createdSet, error: setErr } = await admin
          .from('rule_sets')
          .insert({
            authority_name: authorityName || 'ACP',
            scope: scope || 'BRM',
            code,
            name: `${authorityName || 'ACP'} · ${scope || 'BRM'}`,
            description: `Conjunto normativo ${scope || 'BRM'} mantido por ${authorityName || 'ACP'}.`,
          })
          .select('id')
          .single();
        if (setErr || !createdSet) throw new HttpError(400, setErr?.message || 'Erro ao criar rule_set.');
        ruleSet = createdSet;
      }

      const nowIso = new Date().toISOString();
      const { data: rvRow, error: rvErr } = await admin
        .from('rule_versions')
        .insert({
          rule_set_id: ruleSet.id,
          version_label: versionLabel.trim(),
          language: 'pt-BR',
          published_at: nowIso,
          effective_from: effectiveFrom,
          effective_until: null,
          source_document_url: sourceUrl?.trim() || 'https://www.randonneursbrasil.org/regulamentos/',
          validation_state: 'reviewed',
          reviewed_by_user_id: ctx.userId,
          reviewed_by_name: ctx.fullName,
          reviewed_at: nowIso,
          formula_notes:
            formulaNotes?.trim() || 'Nova versão normativa publicada sem alterar eventos passados.',
        })
        .select('*')
        .single();

      if (rvErr || !rvRow) {
        throw new HttpError(400, rvErr?.message || 'Erro ao publicar versão de regra.');
      }

      await admin.from('rule_parameters').insert([
        {
          rule_version_id: rvRow.id,
          param_key: 'distances_km',
          param_category: 'distance',
          json_value: [200, 300, 400, 600, 1000],
          unit: 'km',
        },
        {
          rule_version_id: rvRow.id,
          param_key: 'max_hours_by_distance',
          param_category: 'time_limit',
          json_value: { '200': 13.5, '300': 20, '400': 27, '600': 40, '1000': 75 },
          unit: 'h',
        },
        {
          rule_version_id: rvRow.id,
          param_key: 'min_age_years',
          param_category: 'eligibility',
          numeric_value: 18,
          unit: 'years',
        },
        {
          rule_version_id: rvRow.id,
          param_key: 'start_tolerance_minutes',
          param_category: 'deadline',
          numeric_value: 60,
          unit: 'min',
        },
      ]);

      await insertAuditLog({
        organizationId: ctx.activeOrganizationId,
        ctx,
        action: 'RULE_VERSION_PUBLISHED',
        entityType: 'rule_version',
        entityId: String(rvRow.id),
        reason: 'Publicação de nova versão normativa preservando histórico imutável de eventos.',
        afterSummary: `${rvRow.version_label} (${rvRow.validation_state})`,
        adminClientOverride: options.adminClientOverride,
      });

      res.status(201).json({ ruleVersion: rvRow });
    } catch (err) {
      sendError(res, err, 'Erro ao publicar versão de regra.');
    }
  });

  // PATCH /api/riders/:id/consents (Section 12 LGPD consent management)
  app.patch('/api/riders/:id/consents', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const targetRiderId = req.params.id;
      const isSelf = ctx.linkedRiderId === targetRiderId;
      const canEdit = isSelf || ctx.isSaasAdmin || ctx.permissions.has('registration.write');
      if (!canEdit) {
        throw new HttpError(403, 'Apenas o titular autenticado pode alterar suas preferências LGPD.');
      }

      const { data: rider, error: riderErr } = await admin
        .from('riders')
        .select('*')
        .eq('id', targetRiderId)
        .single();
      if (riderErr || !rider) throw new HttpError(404, 'Ciclista não encontrado.');

      const { marketingOptIn, emergencyContactName, emergencyContactPhone } = req.body as {
        marketingOptIn?: boolean;
        emergencyContactName?: string;
        emergencyContactPhone?: string;
      };

      if (typeof marketingOptIn === 'boolean') {
        await admin
          .from('riders')
          .update({
            marketing_opt_in: marketingOptIn,
            marketing_opt_in_at: marketingOptIn ? new Date().toISOString() : null,
          })
          .eq('id', targetRiderId);
      }

      if (emergencyContactName && emergencyContactPhone) {
        const { data: existingEc } = await admin
          .from('rider_emergency_contacts')
          .select('id')
          .eq('rider_id', targetRiderId)
          .limit(1)
          .maybeSingle();

        if (existingEc) {
          await admin
            .from('rider_emergency_contacts')
            .update({
              contact_name: emergencyContactName.trim(),
              contact_phone: emergencyContactPhone.trim(),
            })
            .eq('id', existingEc.id);
        } else {
          await admin.from('rider_emergency_contacts').insert({
            rider_id: targetRiderId,
            contact_name: emergencyContactName.trim(),
            contact_phone: emergencyContactPhone.trim(),
            retention_until: rider.retention_policy_until,
          });
        }
      }

      await insertAuditLog({
        organizationId: ctx.activeOrganizationId,
        ctx,
        action: 'LGPD_CONSENT_UPDATED',
        entityType: 'rider',
        entityId: targetRiderId,
        reason: 'Atualização de preferências LGPD e contato de emergência pelo titular.',
      });

      res.json({ ok: true });
    } catch (err) {
      sendError(res, err, 'Erro ao atualizar preferências LGPD.');
    }
  });

  // GET /api/riders/:id/qualifications/:edition
  app.get('/api/riders/:id/qualifications/:edition', async (req, res) => {
    try {
      const ctx = await resolveAuthenticatedContext(req);
      const admin = getSupabaseAdmin();
      const targetRiderId = req.params.id;
      const canView =
        ctx.linkedRiderId === targetRiderId ||
        ctx.isSaasAdmin ||
        ctx.permissions.has('result.read') ||
        ctx.permissions.has('registration.read');
      if (!canView) {
        throw new HttpError(403, 'Sem permissão para consultar qualificação deste ciclista.');
      }

      const { data: riderRow, error: riderErr } = await admin
        .from('riders')
        .select('*')
        .eq('id', targetRiderId)
        .single();
      if (riderErr || !riderRow) throw new HttpError(404, 'Ciclista não encontrado.');

      const rider: RiderProfile = {
        id: String(riderRow.id),
        fullName: String(riderRow.full_name),
        email: String(riderRow.email),
        birthDate: String(riderRow.birth_date),
        cityState: String(riderRow.city_state),
        clubAffiliation: String(riderRow.home_club_name || 'Independente'),
        emergencyContactName: 'Restrito (LGPD)',
        emergencyContactPhone: 'Restrito (LGPD)',
        participationConsentAt: String(riderRow.participation_consent_at),
        marketingOptIn: Boolean(riderRow.marketing_opt_in),
        retentionPolicyUntil: String(riderRow.retention_policy_until),
      };

      const editionParam = req.params.edition;
      const edition =
        editionParam === 'SR-2026' || editionParam === 'SR-2027' ? editionParam : 'PBP-2027';

      const [qualData, editionConfig] = await Promise.all([
        loadMappedEventsAndResultsForQualification(rider.id),
        loadQualificationConfig(edition),
      ]);

      const evaluation = evaluateRiderQualification({
        rider,
        edition,
        events: qualData.events,
        results: qualData.results,
        editionConfig,
      });
      res.json({ qualification: evaluation });
    } catch (err) {
      sendError(res, err, 'Erro ao avaliar qualificação.');
    }
  });

  // GET /api/files/:id/signed-url (Private Storage temporary URL)
  app.get('/api/files/:id/signed-url', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      const admin = getAdmin();
      const { data: fileRow, error: fileErr } = await admin
        .from('files')
        .select('*')
        .eq('id', req.params.id)
        .single();
      if (fileErr || !fileRow) throw new HttpError(404, 'Arquivo não encontrado.');

      const isOrgMember = ctx.memberships.some(
        (m) => m.organizationId === String(fileRow.organization_id),
      );
      let isPublicGpx = false;
      if (fileRow.file_category === 'gpx_route') {
        const { data: rv } = await admin
          .from('route_versions')
          .select('event_id')
          .eq('gpx_file_id', fileRow.id)
          .maybeSingle();
        if (rv?.event_id) {
          const { data: ev } = await admin
            .from('events')
            .select('status')
            .eq('id', rv.event_id)
            .maybeSingle();
          if (ev && ['published', 'in_operation', 'closed'].includes(String(ev.status))) {
            isPublicGpx = true;
          }
        }
      }
      if (!ctx.isSaasAdmin && !isOrgMember && !isPublicGpx) {
        throw new HttpError(403, 'Acesso negado ao arquivo privado.');
      }

      const { data: signed, error: signErr } = await admin.storage
        .from(String(fileRow.storage_bucket))
        .createSignedUrl(String(fileRow.storage_object_path), 120);
      if (signErr || !signed) {
        throw new HttpError(500, signErr?.message || 'Erro ao gerar URL assinada.');
      }
      res.json({ signedUrl: signed.signedUrl, expiresInSeconds: 120 });
    } catch (err) {
      sendError(res, err, 'Erro ao obter URL assinada.');
    }
  });

  // ============================================================================
  // PAINEL ADMINISTRATIVO GLOBAL DO SAAS (Etapa 1 — Exclusivo saas_platform_admins)
  // ============================================================================

  app.get('/api/admin/overview', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      assertSaasSuperadmin(ctx);
      const admin = getAdmin();

      const [orgsRes, membershipsRes, saasAdminsRes, eventsRes, ridersRes, authUsers] =
        await Promise.all([
          admin
            .from('organizations')
            .select('id, is_active, authorization_status'),
          admin.from('memberships').select('id, status'),
          admin.from('saas_platform_admins').select('user_id, is_active'),
          admin.from('events').select('id, status'),
          admin.from('riders').select('id'),
          listAllAuthUsers(admin),
        ]);

      if (orgsRes.error) throw new HttpError(500, orgsRes.error.message);
      if (membershipsRes.error) throw new HttpError(500, membershipsRes.error.message);
      if (saasAdminsRes.error) throw new HttpError(500, saasAdminsRes.error.message);

      const orgRows = (orgsRes.data || []) as Array<Record<string, unknown>>;
      const memRows = (membershipsRes.data || []) as Array<Record<string, unknown>>;
      const saasRows = (saasAdminsRes.data || []) as Array<Record<string, unknown>>;
      const eventRows = (eventsRes.data || []) as Array<Record<string, unknown>>;

      const authUserById = new Map(authUsers.map((u) => [String(u.id), u]));
      const founderConfigured = saasRows.some((s) => {
        if (s.is_active !== true) return false;
        const u = authUserById.get(String(s.user_id));
        return (u?.email || '').toLowerCase() === FOUNDER_SUPERADMIN_EMAIL;
      });

      res.json({
        organizations: {
          total: orgRows.length,
          active: orgRows.filter(
            (o) => o.is_active === true && o.authorization_status !== 'suspended',
          ).length,
          inactive: orgRows.filter(
            (o) => o.is_active === false && o.authorization_status !== 'suspended',
          ).length,
          suspended: orgRows.filter((o) => o.authorization_status === 'suspended').length,
          authorizedBrm: orgRows.filter((o) => o.authorization_status === 'authorized_brm').length,
          amateurOnly: orgRows.filter((o) => o.authorization_status === 'amateur_only').length,
          pendingValidation: orgRows.filter(
            (o) => o.authorization_status === 'pending_validation',
          ).length,
        },
        users: {
          totalAuthUsers: authUsers.length,
          confirmedAuthUsers: authUsers.filter((u) => Boolean(u.email_confirmed_at)).length,
          unconfirmedAuthUsers: authUsers.filter((u) => !u.email_confirmed_at).length,
        },
        memberships: {
          total: memRows.length,
          active: memRows.filter((m) => m.status === 'active').length,
          suspended: memRows.filter((m) => m.status === 'suspended').length,
          revoked: memRows.filter((m) => m.status === 'revoked').length,
          invited: memRows.filter((m) => m.status === 'invited').length,
        },
        saasAdmins: {
          total: saasRows.length,
          active: saasRows.filter((s) => s.is_active === true).length,
          founderEmail: FOUNDER_SUPERADMIN_EMAIL,
          founderConfigured,
        },
        events: {
          total: eventRows.length,
          published: eventRows.filter((e) => e.status === 'published').length,
          inOperation: eventRows.filter((e) => e.status === 'in_operation').length,
          closed: eventRows.filter((e) => e.status === 'closed' || e.status === 'archived').length,
        },
        riders: {
          total: (ridersRes.data || []).length,
        },
      });
    } catch (err) {
      sendError(res, err, 'Erro ao carregar visão geral administrativa do SaaS.');
    }
  });

  app.get('/api/admin/organizations', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      assertSaasSuperadmin(ctx);
      const admin = getAdmin();

      const [orgsRes, memsRes, rolesRes, orgRolesRes, eventsRes, authUsers] = await Promise.all([
        admin.from('organizations').select('*').order('name'),
        admin.from('memberships').select('*').order('created_at', { ascending: false }),
        admin.from('roles').select('id, code, name').order('code'),
        admin.from('organization_roles').select('id, organization_id, role_id, display_name, is_active'),
        admin.from('events').select('id, organization_id, status'),
        listAllAuthUsers(admin),
      ]);

      if (orgsRes.error) throw new HttpError(500, orgsRes.error.message);
      if (memsRes.error) throw new HttpError(500, memsRes.error.message);

      const authMap = new Map(authUsers.map((u) => [String(u.id), u]));
      const roleMap = new Map(
        ((rolesRes.data || []) as Array<Record<string, unknown>>).map((r) => [String(r.id), r]),
      );
      const orgRoleMap = new Map(
        ((orgRolesRes.data || []) as Array<Record<string, unknown>>).map((or) => [String(or.id), or]),
      );

      const eventsByOrg = new Map<string, Array<Record<string, unknown>>>();
      for (const ev of (eventsRes.data || []) as Array<Record<string, unknown>>) {
        const list = eventsByOrg.get(String(ev.organization_id)) ?? [];
        list.push(ev);
        eventsByOrg.set(String(ev.organization_id), list);
      }

      const membersByOrg = new Map<string, Array<Record<string, unknown>>>();
      for (const m of (memsRes.data || []) as Array<Record<string, unknown>>) {
        const u = authMap.get(String(m.user_id));
        const roleRow = roleMap.get(String(m.role_id));
        const orgRoleRow = m.organization_role_id
          ? orgRoleMap.get(String(m.organization_role_id))
          : undefined;
        const list = membersByOrg.get(String(m.organization_id)) ?? [];
        list.push({
          membershipId: String(m.id),
          userId: String(m.user_id),
          email: u?.email || 'Conta Auth não localizada',
          fullName: u ? formatAuthUserName(u) : 'Usuário',
          roleId: String(m.role_id),
          roleCode: String(roleRow?.code || 'auditor'),
          roleName: String(roleRow?.name || 'Auditor'),
          organizationRoleId: m.organization_role_id ? String(m.organization_role_id) : null,
          organizationRoleName: orgRoleRow ? String(orgRoleRow.display_name) : null,
          status: String(m.status),
          createdAt: String(m.created_at),
        });
        membersByOrg.set(String(m.organization_id), list);
      }

      const organizations = ((orgsRes.data || []) as Array<Record<string, unknown>>).map((org) => {
        const orgId = String(org.id);
        const orgEvents = eventsByOrg.get(orgId) ?? [];
        const orgMembers = membersByOrg.get(orgId) ?? [];
        return {
          id: orgId,
          slug: String(org.slug),
          name: String(org.name),
          legalName: org.legal_name ? String(org.legal_name) : null,
          cityState: String(org.city_state),
          acpCode: org.acp_code ? String(org.acp_code) : null,
          authorizationStatus: String(org.authorization_status),
          sanctionEntity: String(org.sanction_entity || ''),
          sanctionReference: String(org.sanction_reference || ''),
          allowBrm: Boolean(org.allow_brm),
          allowAmateur: Boolean(org.allow_amateur),
          contactEmail: String(org.contact_email || ''),
          isActive: Boolean(org.is_active),
          createdAt: String(org.created_at),
          eventCount: orgEvents.length,
          closedEventCount: orgEvents.filter(
            (e) => e.status === 'closed' || e.status === 'archived',
          ).length,
          memberCount: orgMembers.length,
          activeMemberCount: orgMembers.filter((m) => m.status === 'active').length,
          members: orgMembers,
        };
      });

      res.json({
        organizations,
        roles: (rolesRes.data || []).map((r: Record<string, unknown>) => ({
          id: String(r.id),
          code: String(r.code),
          name: String(r.name),
        })),
        organizationRoles: (orgRolesRes.data || []).map((or: Record<string, unknown>) => ({
          id: String(or.id),
          organizationId: String(or.organization_id),
          roleId: String(or.role_id),
          displayName: String(or.display_name),
          isActive: Boolean(or.is_active),
        })),
      });
    } catch (err) {
      sendError(res, err, 'Erro ao listar organizações no painel global.');
    }
  });

  app.patch('/api/admin/organizations/:id/status', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      assertSaasSuperadmin(ctx);
      const admin = getAdmin();

      const { action, authorizationStatus, justification } = req.body as {
        action: 'activate' | 'suspend' | 'inactivate';
        authorizationStatus?: 'authorized_brm' | 'amateur_only' | 'pending_validation';
        justification: string;
      };

      if (!justification || justification.trim().length < 5) {
        throw new HttpError(
          400,
          'Justificativa obrigatória (mínimo 5 caracteres) para alterar o status da organização.',
        );
      }

      const { data: org, error: orgErr } = await admin
        .from('organizations')
        .select('*')
        .eq('id', req.params.id)
        .maybeSingle();
      if (orgErr || !org) {
        throw new HttpError(404, 'Organização não encontrada.');
      }

      const { data: closedEvents } = await admin
        .from('events')
        .select('id')
        .eq('organization_id', org.id)
        .in('status', ['closed', 'archived']);
      const historicalClosedEventsCount = (closedEvents || []).length;

      let nextIsActive = Boolean(org.is_active);
      let nextAuthStatus = String(org.authorization_status);
      let nextAllowBrm = Boolean(org.allow_brm);

      if (action === 'suspend') {
        nextAuthStatus = 'suspended';
        nextAllowBrm = false;
      } else if (action === 'inactivate') {
        nextIsActive = false;
      } else if (action === 'activate') {
        nextIsActive = true;
        const hasAcp = Boolean(org.acp_code && String(org.acp_code).trim().length > 0);
        if (authorizationStatus === 'authorized_brm') {
          if (!hasAcp) {
            throw new HttpError(
              400,
              'RN-001: Organização sem código ACP cadastrado não pode ser ativada como authorized_brm.',
            );
          }
          nextAuthStatus = 'authorized_brm';
          nextAllowBrm = true;
        } else if (authorizationStatus === 'pending_validation') {
          nextAuthStatus = 'pending_validation';
          nextAllowBrm = false;
        } else {
          nextAuthStatus =
            org.authorization_status === 'suspended'
              ? hasAcp
                ? 'authorized_brm'
                : 'amateur_only'
              : authorizationStatus || String(org.authorization_status);
          nextAllowBrm = nextAuthStatus === 'authorized_brm' && hasAcp;
        }
      } else {
        throw new HttpError(400, 'Ação administrativa inválida (use activate, suspend ou inactivate).');
      }

      const { data: updated, error: updErr } = await admin
        .from('organizations')
        .update({
          is_active: nextIsActive,
          authorization_status: nextAuthStatus,
          allow_brm: nextAllowBrm,
        })
        .eq('id', org.id)
        .select('*')
        .single();

      if (updErr || !updated) {
        throw new HttpError(400, updErr?.message || 'Falha ao atualizar status da organização.');
      }

      await insertAuditLog({
        organizationId: String(org.id),
        ctx,
        action: `SAAS_ORG_${action.toUpperCase()}`,
        entityType: 'organization',
        entityId: String(org.id),
        reason: justification.trim(),
        beforeSummary: {
          is_active: org.is_active,
          authorization_status: org.authorization_status,
          allow_brm: org.allow_brm,
        },
        afterSummary: {
          is_active: updated.is_active,
          authorization_status: updated.authorization_status,
          allow_brm: updated.allow_brm,
          historicalClosedEventsPreserved: historicalClosedEventsCount,
        },
        adminClientOverride: options.adminClientOverride,
      });

      res.json({
        organization: updated,
        historicalClosedEventsPreserved: historicalClosedEventsCount,
      });
    } catch (err) {
      sendError(res, err, 'Erro ao atualizar status da organização.');
    }
  });

  app.get('/api/admin/users', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      assertSaasSuperadmin(ctx);
      const admin = getAdmin();

      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const perPage = Math.min(100, Math.max(1, Number(req.query.perPage || 20) || 20));
      const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

      const allAuthUsers = await listAllAuthUsers(admin);
      const filteredUsers = search
        ? allAuthUsers.filter((u) => {
            const email = (u.email || '').toLowerCase();
            const name = formatAuthUserName(u).toLowerCase();
            return email.includes(search) || name.includes(search);
          })
        : allAuthUsers;

      const total = filteredUsers.length;
      const start = (page - 1) * perPage;
      const pagedUsers = filteredUsers.slice(start, start + perPage);
      const pagedIds = pagedUsers.map((u) => String(u.id));

      const [memsRes, orgsRes, rolesRes, orgRolesRes, saasRes] = await Promise.all([
        pagedIds.length > 0
          ? admin.from('memberships').select('*').in('user_id', pagedIds)
          : Promise.resolve({ data: [], error: null }),
        admin.from('organizations').select('id, name, is_active, authorization_status'),
        admin.from('roles').select('id, code, name'),
        admin.from('organization_roles').select('id, organization_id, role_id, display_name, is_active'),
        admin.from('saas_platform_admins').select('user_id, is_active'),
      ]);

      const orgMap = new Map(
        ((orgsRes.data || []) as Array<Record<string, unknown>>).map((o) => [String(o.id), o]),
      );
      const roleMap = new Map(
        ((rolesRes.data || []) as Array<Record<string, unknown>>).map((r) => [String(r.id), r]),
      );
      const orgRoleMap = new Map(
        ((orgRolesRes.data || []) as Array<Record<string, unknown>>).map((or) => [String(or.id), or]),
      );
      const activeSaasIds = new Set(
        ((saasRes.data || []) as Array<Record<string, unknown>>)
          .filter((s) => s.is_active === true)
          .map((s) => String(s.user_id)),
      );

      const memsByUser = new Map<string, Array<Record<string, unknown>>>();
      for (const m of (memsRes.data || []) as Array<Record<string, unknown>>) {
        const org = orgMap.get(String(m.organization_id));
        const roleRow = roleMap.get(String(m.role_id));
        const orgRoleRow = m.organization_role_id
          ? orgRoleMap.get(String(m.organization_role_id))
          : undefined;
        const list = memsByUser.get(String(m.user_id)) ?? [];
        list.push({
          membershipId: String(m.id),
          organizationId: String(m.organization_id),
          organizationName: String(org?.name || 'Organização'),
          roleId: String(m.role_id),
          roleCode: String(roleRow?.code || 'auditor'),
          roleName: String(roleRow?.name || 'Auditor'),
          organizationRoleId: m.organization_role_id ? String(m.organization_role_id) : null,
          organizationRoleName: orgRoleRow ? String(orgRoleRow.display_name) : null,
          status: String(m.status),
        });
        memsByUser.set(String(m.user_id), list);
      }

      const users = pagedUsers.map((u) => ({
        id: String(u.id),
        email: u.email || '',
        fullName: formatAuthUserName(u),
        isConfirmed: Boolean(u.email_confirmed_at),
        emailConfirmedAt: u.email_confirmed_at || null,
        createdAt: u.created_at || null,
        lastSignInAt: u.last_sign_in_at || null,
        isSaasAdmin: activeSaasIds.has(String(u.id)),
        memberships: memsByUser.get(String(u.id)) ?? [],
      }));

      res.json({
        users,
        pagination: {
          page,
          perPage,
          total,
          totalPages: Math.max(1, Math.ceil(total / perPage)),
        },
      });
    } catch (err) {
      sendError(res, err, 'Erro ao listar usuários autenticados no painel global.');
    }
  });

  app.post('/api/admin/memberships', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      assertSaasSuperadmin(ctx);
      const admin = getAdmin();

      const { organizationId, userId, roleId, organizationRoleId, status, justification } =
        req.body as {
          organizationId: string;
          userId: string;
          roleId: string;
          organizationRoleId?: string | null;
          status?: 'active' | 'suspended';
          justification: string;
        };

      if (!organizationId || !userId || !roleId) {
        throw new HttpError(400, 'Organização, usuário e papel base são obrigatórios.');
      }
      if (!justification || justification.trim().length < 5) {
        throw new HttpError(400, 'Justificativa obrigatória (mínimo 5 caracteres).');
      }

      const [{ data: org }, { data: roleRow }] = await Promise.all([
        admin.from('organizations').select('id, name').eq('id', organizationId).maybeSingle(),
        admin.from('roles').select('id, code, name').eq('id', roleId).maybeSingle(),
      ]);
      if (!org) throw new HttpError(404, 'Organização não encontrada.');
      if (!roleRow) throw new HttpError(404, 'Papel RBAC não encontrado.');

      if (organizationRoleId) {
        const { data: orgRole } = await admin
          .from('organization_roles')
          .select('id, organization_id, role_id')
          .eq('id', organizationRoleId)
          .maybeSingle();
        if (!orgRole || orgRole.organization_id !== organizationId || orgRole.role_id !== roleId) {
          throw new HttpError(
            400,
            'Inconsistência RBAC: papel organizacional customizado não corresponde à organização ou ao papel base.',
          );
        }
      }

      const targetStatus = status === 'suspended' ? 'suspended' : 'active';
      const nowIso = new Date().toISOString();

      const { data: saved, error: upsertErr } = await admin
        .from('memberships')
        .upsert(
          {
            organization_id: organizationId,
            user_id: userId,
            role_id: roleId,
            organization_role_id: organizationRoleId || null,
            status: targetStatus,
            invited_by: ctx.userId,
            accepted_at: targetStatus === 'active' ? nowIso : null,
            revoked_at: null,
          },
          { onConflict: 'organization_id,user_id' },
        )
        .select('*')
        .single();

      if (upsertErr || !saved) {
        throw new HttpError(400, upsertErr?.message || 'Falha ao salvar vínculo organizacional.');
      }

      await insertAuditLog({
        organizationId,
        ctx,
        action: 'SAAS_MEMBERSHIP_ASSIGNED',
        entityType: 'membership',
        entityId: String(saved.id),
        reason: justification.trim(),
        afterSummary: {
          userId,
          roleCode: roleRow.code,
          organizationRoleId: organizationRoleId || null,
          status: targetStatus,
        },
        adminClientOverride: options.adminClientOverride,
      });

      res.status(201).json({ membership: saved });
    } catch (err) {
      sendError(res, err, 'Erro ao atribuir vínculo organizacional.');
    }
  });

  app.patch('/api/admin/memberships/:id', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      assertSaasSuperadmin(ctx);
      const admin = getAdmin();

      const { roleId, organizationRoleId, status, justification } = req.body as {
        roleId?: string;
        organizationRoleId?: string | null;
        status?: 'active' | 'suspended' | 'revoked';
        justification: string;
      };

      if (!justification || justification.trim().length < 5) {
        throw new HttpError(400, 'Justificativa obrigatória (mínimo 5 caracteres).');
      }

      const { data: existing, error: exErr } = await admin
        .from('memberships')
        .select('*')
        .eq('id', req.params.id)
        .maybeSingle();
      if (exErr || !existing) throw new HttpError(404, 'Vínculo organizacional não encontrado.');

      const nextRoleId = roleId || String(existing.role_id);
      const nextOrgRoleId =
        organizationRoleId === undefined
          ? (existing.organization_role_id ? String(existing.organization_role_id) : null)
          : organizationRoleId;

      if (nextOrgRoleId) {
        const { data: orgRole } = await admin
          .from('organization_roles')
          .select('id, organization_id, role_id')
          .eq('id', nextOrgRoleId)
          .maybeSingle();
        if (
          !orgRole ||
          orgRole.organization_id !== existing.organization_id ||
          orgRole.role_id !== nextRoleId
        ) {
          throw new HttpError(
            400,
            'Inconsistência RBAC: papel organizacional customizado não corresponde à organização ou papel base.',
          );
        }
      }

      const nextStatus = status || String(existing.status);
      const { data: updated, error: updErr } = await admin
        .from('memberships')
        .update({
          role_id: nextRoleId,
          organization_role_id: nextOrgRoleId,
          status: nextStatus,
          revoked_at: nextStatus === 'revoked' ? new Date().toISOString() : null,
        })
        .eq('id', existing.id)
        .select('*')
        .single();

      if (updErr || !updated) {
        throw new HttpError(400, updErr?.message || 'Erro ao atualizar vínculo organizacional.');
      }

      await insertAuditLog({
        organizationId: String(existing.organization_id),
        ctx,
        action: 'SAAS_MEMBERSHIP_UPDATED',
        entityType: 'membership',
        entityId: String(existing.id),
        reason: justification.trim(),
        beforeSummary: {
          role_id: existing.role_id,
          organization_role_id: existing.organization_role_id,
          status: existing.status,
        },
        afterSummary: {
          role_id: updated.role_id,
          organization_role_id: updated.organization_role_id,
          status: updated.status,
        },
        adminClientOverride: options.adminClientOverride,
      });

      res.json({ membership: updated });
    } catch (err) {
      sendError(res, err, 'Erro ao atualizar vínculo organizacional.');
    }
  });

  app.get('/api/admin/saas-admins', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      assertSaasSuperadmin(ctx);
      const admin = getAdmin();

      const [{ data: adminRows, error }, authUsers] = await Promise.all([
        admin.from('saas_platform_admins').select('*').order('created_at', { ascending: true }),
        listAllAuthUsers(admin),
      ]);

      if (error) throw new HttpError(500, error.message);
      const authMap = new Map(authUsers.map((u) => [String(u.id), u]));

      const admins = ((adminRows || []) as Array<Record<string, unknown>>).map((row) => {
        const u = authMap.get(String(row.user_id));
        const grantor = row.granted_by ? authMap.get(String(row.granted_by)) : undefined;
        const email = u?.email || '';
        return {
          userId: String(row.user_id),
          email,
          fullName: u ? formatAuthUserName(u) : 'Usuário não localizado',
          isActive: Boolean(row.is_active),
          isPrimaryFounder: email.toLowerCase() === FOUNDER_SUPERADMIN_EMAIL,
          grantedBy: row.granted_by ? String(row.granted_by) : null,
          grantedByEmail: grantor?.email || null,
          reason: String(row.reason || ''),
          createdAt: String(row.created_at),
          updatedAt: String(row.updated_at),
        };
      });

      res.json({
        admins,
        founderEmail: FOUNDER_SUPERADMIN_EMAIL,
      });
    } catch (err) {
      sendError(res, err, 'Erro ao listar administradores globais do SaaS.');
    }
  });

  app.post('/api/admin/saas-admins', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      assertSaasSuperadmin(ctx);
      const admin = getAdmin();

      const { email, userId, justification } = req.body as {
        email?: string;
        userId?: string;
        justification: string;
      };

      if (!justification || justification.trim().length < 5) {
        throw new HttpError(
          400,
          'Justificativa obrigatória (mínimo 5 caracteres) para conceder acesso de administrador global.',
        );
      }

      const authUsers = await listAllAuthUsers(admin);
      const targetUser = userId
        ? authUsers.find((u) => u.id === userId.trim())
        : email
          ? authUsers.find((u) => (u.email || '').toLowerCase() === email.trim().toLowerCase())
          : undefined;

      if (!targetUser) {
        throw new HttpError(
          404,
          'Conta não encontrada no Supabase Auth. O usuário deve cadastrar e confirmar sua conta antes de receber acesso global.',
        );
      }

      const { data: saved, error: upsertErr } = await admin
        .from('saas_platform_admins')
        .upsert(
          {
            user_id: targetUser.id,
            is_active: true,
            granted_by: ctx.userId,
            reason: justification.trim(),
          },
          { onConflict: 'user_id' },
        )
        .select('*')
        .single();

      if (upsertErr || !saved) {
        throw new HttpError(400, upsertErr?.message || 'Erro ao conceder administrador global.');
      }

      await insertAuditLog({
        organizationId: null,
        ctx,
        action: 'SAAS_ADMIN_GRANTED',
        entityType: 'saas_platform_admin',
        entityId: String(targetUser.id),
        reason: justification.trim(),
        afterSummary: {
          email: targetUser.email || '',
          is_active: true,
        },
        adminClientOverride: options.adminClientOverride,
      });

      res.status(201).json({ admin: saved });
    } catch (err) {
      sendError(res, err, 'Erro ao conceder acesso de administrador global.');
    }
  });

  app.patch('/api/admin/saas-admins/:userId', async (req, res) => {
    try {
      const ctx = await resolveCtx(req);
      assertSaasSuperadmin(ctx);
      const admin = getAdmin();

      const targetUserId = req.params.userId;
      const { isActive, justification } = req.body as {
        isActive: boolean;
        justification: string;
      };

      if (typeof isActive !== 'boolean') {
        throw new HttpError(400, 'Informe o campo isActive (true/false).');
      }
      if (!justification || justification.trim().length < 5) {
        throw new HttpError(
          400,
          'Justificativa obrigatória (mínimo 5 caracteres) para alterar administrador global.',
        );
      }

      const [{ data: existing, error: exErr }, { data: allActive }, authUsers] = await Promise.all([
        admin.from('saas_platform_admins').select('*').eq('user_id', targetUserId).maybeSingle(),
        admin.from('saas_platform_admins').select('user_id').eq('is_active', true),
        listAllAuthUsers(admin),
      ]);

      if (exErr || !existing) {
        throw new HttpError(404, 'Administrador global não encontrado.');
      }

      const targetUser = authUsers.find((u) => u.id === targetUserId);
      const targetEmail = (targetUser?.email || '').toLowerCase();

      if (!isActive) {
        if (targetUserId === ctx.userId) {
          throw new HttpError(
            403,
            'Não é permitido revogar o próprio acesso de administrador global ativo.',
          );
        }
        if (targetEmail === FOUNDER_SUPERADMIN_EMAIL) {
          throw new HttpError(
            403,
            `O administrador fundador (${FOUNDER_SUPERADMIN_EMAIL}) não pode ser revogado pelo painel.`,
          );
        }
        const remainingActive = (allActive || []).filter(
          (row) => String(row.user_id) !== targetUserId,
        );
        if (remainingActive.length === 0) {
          throw new HttpError(
            409,
            'Não é permitido revogar o último administrador global ativo da plataforma.',
          );
        }
      }

      const { data: updated, error: updErr } = await admin
        .from('saas_platform_admins')
        .update({
          is_active: isActive,
          granted_by: isActive ? ctx.userId : existing.granted_by,
          reason: justification.trim(),
        })
        .eq('user_id', targetUserId)
        .select('*')
        .single();

      if (updErr || !updated) {
        throw new HttpError(400, updErr?.message || 'Erro ao atualizar administrador global.');
      }

      await insertAuditLog({
        organizationId: null,
        ctx,
        action: isActive ? 'SAAS_ADMIN_REACTIVATED' : 'SAAS_ADMIN_REVOKED',
        entityType: 'saas_platform_admin',
        entityId: targetUserId,
        reason: justification.trim(),
        beforeSummary: { is_active: existing.is_active, email: targetEmail },
        afterSummary: { is_active: updated.is_active, email: targetEmail },
        adminClientOverride: options.adminClientOverride,
      });

      res.json({ admin: updated });
    } catch (err) {
      sendError(res, err, 'Erro ao atualizar administrador global.');
    }
  });

  // Explicit JSON 404 for unknown /api/* routes (never captured by SPA fallback)
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Rota de API não encontrada.' });
  });

  // Global error handler (malformed JSON, payload limits, unexpected API errors)
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const isApi = req.path === '/api' || req.path.startsWith('/api/');
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Corpo JSON inválido na requisição.' });
      return;
    }
    const msg = err instanceof Error ? err.message : 'Erro interno do servidor.';
    console.error('[RotaBrevet Server Error]', msg);
    if (isApi) {
      res.status(500).json({ error: msg });
      return;
    }
    res.status(500).send('Erro interno do servidor.');
  });

  if (options.enableStaticFallback) {
    attachSpaStaticFallback(app, options.distDir);
  }

  return app;
}

export const app: Express = createApp();
export default app;

export async function startLocalServer(): Promise<void> {
  const pubCfg = getSupabasePublicConfig();
  if (!pubCfg.configured) {
    console.warn(
      `[RotaBrevet] Aviso: configuração Supabase incompleta (${pubCfg.missingEnvVars.join(', ')}). /api/config informará configuração pendente até o preenchimento das variáveis.`,
    );
  }

  const localApp = createApp({ enableStaticFallback: false });

  // Vite middleware only in local development; never on Vercel or production builds
  if (process.env.NODE_ENV !== 'production' && !isVercelRuntime()) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    localApp.use((req, res, next) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        next();
        return;
      }
      vite.middlewares(req, res, next);
    });
  } else if (!isVercelRuntime()) {
    attachSpaStaticFallback(localApp);
  }

  localApp.listen(PORT, '0.0.0.0', () => {
    console.log(`RotaBrevet server listening on http://0.0.0.0:${PORT}`);
  });
}

function isDirectEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolved = fs.realpathSync(path.resolve(entry));
    const current = fs.realpathSync(path.resolve(new URL(import.meta.url).pathname));
    return pathToFileURL(resolved).href === pathToFileURL(current).href;
  } catch {
    return false;
  }
}

if (!isVercelRuntime() && !process.env.NODE_TEST_CONTEXT && isDirectEntryPoint()) {
  void startLocalServer();
}
