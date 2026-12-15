import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { buildRouteEwkt, parseGpxXml } from '../src/shared/gpxParser.ts';
import type {
  AbandonmentRecord,
  AuditLog,
  CheckinRecord,
  ControlPoint,
  CyclingEvent,
  FinancialLedgerEntry,
  HomologationSubmission,
  IncidentRecord,
  PassageRecord,
  Registration,
  ResultCalculation,
  ResultRevision,
  RiderProfile,
  RouteVersion,
  RuleVersion,
  StartWaveRecord,
  Tenant,
} from '../src/shared/types.ts';

interface LegacyJsonDatabase {
  tenants: Tenant[];
  ruleVersions: RuleVersion[];
  riders: RiderProfile[];
  events: CyclingEvent[];
  routeVersions: RouteVersion[];
  controls: ControlPoint[];
  registrations: Registration[];
  checkins: CheckinRecord[];
  starts: StartWaveRecord[];
  passages: PassageRecord[];
  incidents: IncidentRecord[];
  abandonments: AbandonmentRecord[];
  results: ResultCalculation[];
  resultRevisions: ResultRevision[];
  homologations: HomologationSubmission[];
  ledger: FinancialLedgerEntry[];
  auditLogs: AuditLog[];
}

function deterministicUuid(namespace: string, key: string): string {
  const hash = crypto.createHash('sha256').update(`legacy:${namespace}:${key}`).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `4${hash.slice(13, 16)}`,
    `8${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join('-');
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function parseCliFileArg(argv: string[]): string {
  const idx = argv.indexOf('--file');
  if (idx !== -1 && argv[idx + 1]) {
    return argv[idx + 1];
  }
  const direct = argv.find((a) => a.startsWith('--file='));
  if (direct) {
    return direct.slice('--file='.length);
  }
  throw new Error('Uso: tsx scripts/import-legacy-json.ts --file <caminho/para/db.json>');
}

async function importLegacyJson() {
  const fileArg = parseCliFileArg(process.argv.slice(2));
  const resolvedPath = path.resolve(process.cwd(), fileArg);
  const rawContent = await fs.readFile(resolvedPath, 'utf8');
  const legacy = JSON.parse(rawContent) as LegacyJsonDatabase;

  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) {
    throw new Error('Defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY antes de importar dados legados.');
  }

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const orgMap = new Map<string, string>();
  const ruleMap = new Map<string, string>();
  const riderMap = new Map<string, string>();
  const eventMap = new Map<string, string>();
  const controlMap = new Map<string, string>();
  const regMap = new Map<string, string>();

  for (const t of legacy.tenants || []) {
    const id = deterministicUuid('org', t.id);
    orgMap.set(t.id, id);
    await admin.from('organizations').upsert(
      {
        id,
        slug: slugify(t.name),
        name: t.name,
        city_state: t.cityState,
        acp_code: t.acpCode,
        authorization_status: t.authorizationStatus,
        sanction_entity: t.sanctionEntity,
        sanction_reference: t.sanctionReference,
        allow_brm: t.allowBrm,
        allow_amateur: t.allowAmateur,
        contact_email: t.contactEmail,
      },
      { onConflict: 'slug' },
    );
  }

  for (const rv of legacy.ruleVersions || []) {
    const setCode = `${slugify(rv.authorityName)}-${slugify(rv.scope)}`;
    const setId = deterministicUuid('rule_set', setCode);
    await admin.from('rule_sets').upsert(
      {
        id: setId,
        authority_name: rv.authorityName,
        scope: rv.scope,
        code: setCode,
        name: `${rv.authorityName} ${rv.scope}`,
        description: rv.parameters.formulaNotes,
      },
      { onConflict: 'code' },
    );

    const { data: existingRv } = await admin
      .from('rule_versions')
      .select('id')
      .eq('version_label', rv.versionLabel)
      .maybeSingle();

    const rvId = existingRv?.id ? String(existingRv.id) : deterministicUuid('rule_version', rv.id);
    ruleMap.set(rv.id, rvId);

    if (!existingRv) {
      await admin.from('rule_versions').insert({
        id: rvId,
        rule_set_id: setId,
        version_label: rv.versionLabel,
        language: rv.language,
        published_at: rv.publishedAt,
        effective_from: rv.effectiveFrom,
        effective_until: rv.effectiveUntil,
        source_document_url: rv.sourceUrl,
        validation_state: 'draft',
        reviewed_by_name: rv.reviewedBy,
        reviewed_at: rv.reviewedAt,
        formula_notes: rv.parameters.formulaNotes,
      });

      await admin.from('rule_parameters').insert([
        {
          rule_version_id: rvId,
          param_key: 'distances_km',
          param_category: 'distance',
          json_value: rv.parameters.distancesKm,
          unit: 'km',
        },
        {
          rule_version_id: rvId,
          param_key: 'max_hours_by_distance',
          param_category: 'time_limit',
          json_value: rv.parameters.maxHoursByDistance,
          unit: 'hours',
        },
        {
          rule_version_id: rvId,
          param_key: 'min_age_years',
          param_category: 'eligibility',
          numeric_value: rv.parameters.minAgeYears,
          unit: 'years',
        },
        {
          rule_version_id: rvId,
          param_key: 'start_tolerance_minutes',
          param_category: 'time_limit',
          numeric_value: rv.parameters.startToleranceMinutes,
          unit: 'minutes',
        },
      ]);

      if (rv.validationState !== 'draft') {
        await admin
          .from('rule_versions')
          .update({ validation_state: rv.validationState })
          .eq('id', rvId);
      }
    }
  }

  for (const r of legacy.riders || []) {
    const id = deterministicUuid('rider', r.id);
    riderMap.set(r.id, id);
    await admin.from('riders').upsert(
      {
        id,
        full_name: r.fullName,
        email: r.email.toLowerCase(),
        birth_date: r.birthDate,
        city_state: r.cityState,
        home_club_name: r.clubAffiliation,
        participation_consent_at: r.participationConsentAt,
        marketing_opt_in: r.marketingOptIn,
        retention_policy_until: r.retentionPolicyUntil,
      },
      { onConflict: 'email' },
    );
    await admin.from('rider_emergency_contacts').upsert(
      {
        rider_id: id,
        contact_name: r.emergencyContactName,
        contact_phone: r.emergencyContactPhone,
        retention_until: r.retentionPolicyUntil,
      },
      { onConflict: 'rider_id,contact_phone' },
    );
  }

  const closedEvents: string[] = [];
  for (const ev of legacy.events || []) {
    const id = deterministicUuid('event', ev.id);
    eventMap.set(ev.id, id);
    const orgId = orgMap.get(ev.tenantId)!;
    const { data: existingEv } = await admin.from('events').select('id').eq('id', id).maybeSingle();
    if (!existingEv) {
      const tempStatus = ev.status === 'closed' || ev.status === 'archived' ? 'published' : ev.status;
      await admin.from('events').insert({
        id,
        organization_id: orgId,
        name: ev.name,
        context: ev.context,
        modality: ev.modality,
        nominal_distance_km: ev.nominalDistanceKm,
        date_local: ev.dateLocal,
        start_time_local: `${ev.startTimeLocal}:00`,
        timezone: ev.timezone,
        capacity: ev.capacity,
        status: tempStatus,
        rule_version_id: ruleMap.get(ev.ruleVersionId)!,
        categories: ev.categories,
        amateur_fee_cents: ev.amateurFeeCents,
      });
      await admin.from('event_authorizations').upsert(
        {
          organization_id: orgId,
          event_id: id,
          issuing_entity: ev.sanctionEntity,
          external_reference_code: ev.sanctionReference,
          sanction_status: ev.sanctionStatus === 'pending_entity' ? 'pending' : ev.sanctionStatus,
        },
        { onConflict: 'event_id' },
      );
      if (ev.status === 'closed' || ev.status === 'archived') {
        closedEvents.push(id);
      }
    }
  }

  for (const rv of legacy.routeVersions || []) {
    const ev = legacy.events.find((e) => e.id === rv.eventId);
    if (!ev || !rv.originalGpxXml) continue;
    const orgId = orgMap.get(ev.tenantId)!;
    const evId = eventMap.get(ev.id)!;
    const rvId = deterministicUuid('route', rv.id);

    const { data: existingRv } = await admin.from('route_versions').select('id').eq('id', rvId).maybeSingle();
    if (!existingRv) {
      const parsed = parseGpxXml(rv.originalGpxXml);
      if (!parsed.valid) continue;
      const storagePath = `${orgId}/${evId}/legacy_v${rv.versionNumber}_${rv.fileName}`;
      await admin.storage.from('gpx-routes').upload(storagePath, Buffer.from(rv.originalGpxXml, 'utf8'), {
        contentType: 'application/gpx+xml',
        upsert: true,
      });
      const fileId = deterministicUuid('file', `gpx:${rv.id}`);
      await admin.from('files').upsert(
        {
          id: fileId,
          organization_id: orgId,
          file_category: 'gpx_route',
          storage_bucket: 'gpx-routes',
          storage_object_path: storagePath,
          original_file_name: rv.fileName,
          mime_type: 'application/gpx+xml',
          byte_size: Buffer.byteLength(rv.originalGpxXml, 'utf8'),
          sha256_checksum: sha256Hex(rv.originalGpxXml),
        },
        { onConflict: 'storage_bucket,storage_object_path' },
      );

      await admin.from('route_versions').insert({
        id: rvId,
        organization_id: orgId,
        event_id: evId,
        version_number: rv.versionNumber,
        gpx_file_id: fileId,
        route_geometry: buildRouteEwkt(parsed.trackPoints),
        technical_distance_km: rv.technicalDistanceKm,
        elevation_gain_m: rv.elevationGainM,
        point_count: rv.pointCount,
        duplicate_points_detected: rv.duplicatePointsDetected,
        distance_discrepancy_flag: rv.distanceDiscrepancyFlag,
        justification: rv.justification,
        is_frozen: rv.frozen,
      });
    }
  }

  for (const c of legacy.controls || []) {
    const ev = legacy.events.find((e) => e.id === c.eventId);
    if (!ev) continue;
    const orgId = orgMap.get(ev.tenantId)!;
    const evId = eventMap.get(ev.id)!;
    const ctrlId = deterministicUuid('control', c.id);
    controlMap.set(c.id, ctrlId);

    const { data: existingCtrl } = await admin.from('controls').select('id').eq('id', ctrlId).maybeSingle();
    if (!existingCtrl) {
      const lon = -46.6333 + c.cumulativeKm * 0.002;
      const lat = -23.5505 + c.cumulativeKm * 0.001;
      await admin.from('controls').insert({
        id: ctrlId,
        organization_id: orgId,
        event_id: evId,
        order_index: c.orderIndex,
        name: c.name,
        location_label: c.locationLabel,
        location_geog: `SRID=4326;POINT(${lon.toFixed(6)} ${lat.toFixed(6)})`,
        cumulative_km: c.cumulativeKm,
        control_type: c.type,
        is_secret: c.isSecret,
        evidence_required: c.evidenceRequired,
        instructions: c.instructions,
      });
      await admin.from('control_windows').insert({
        organization_id: orgId,
        event_id: evId,
        control_id: ctrlId,
        rule_version_id: ruleMap.get(ev.ruleVersionId)!,
        formula_version: c.formulaVersion,
        open_time_utc: c.openTimeUtc,
        close_time_utc: c.closeTimeUtc,
      });
    }
  }

  for (const reg of legacy.registrations || []) {
    const regId = deterministicUuid('registration', reg.id);
    regMap.set(reg.id, regId);
    await admin.from('registrations').upsert(
      {
        id: regId,
        organization_id: orgMap.get(reg.tenantId)!,
        event_id: eventMap.get(reg.eventId)!,
        rider_id: riderMap.get(reg.riderId)!,
        bib_number: reg.bibNumber,
        category: reg.category,
        status: reg.status,
        payment_status: reg.paymentStatus,
        fee_cents: reg.amountCents,
        terms_accepted_at: reg.termsAcceptedAt,
      },
      { onConflict: 'event_id,rider_id' },
    );
  }

  for (const pas of legacy.passages || []) {
    const { data: existing } = await admin
      .from('passage_records')
      .select('id')
      .eq('idempotency_key', pas.idempotencyKey)
      .maybeSingle();
    if (!existing) {
      await admin.from('passage_records').insert({
        id: deterministicUuid('passage', pas.id),
        idempotency_key: pas.idempotencyKey,
        organization_id: orgMap.get(pas.tenantId)!,
        event_id: eventMap.get(pas.eventId)!,
        control_id: controlMap.get(pas.controlId)!,
        rider_id: riderMap.get(pas.riderId)!,
        bib_number: pas.bibNumber,
        device_timestamp_utc: pas.deviceTimestampUtc,
        server_received_utc: pas.serverReceivedUtc,
        event_timezone: pas.eventTimezone,
        origin: pas.origin,
        recorded_by_name: pas.fiscalName,
        device_id_label: pas.deviceId,
        evidence_type: pas.evidenceType,
        evidence_note: pas.evidenceNote,
        anomaly_flags: pas.anomalyFlags,
      });
    }
  }

  for (const evId of closedEvents) {
    await admin.from('events').update({ status: 'closed' }).eq('id', evId);
  }

  console.log(`Migração legada concluída a partir de ${resolvedPath}.`);
}

importLegacyJson().catch((err) => {
  console.error('[RotaBrevet import-legacy-json error]', err instanceof Error ? err.message : err);
  process.exit(1);
});
