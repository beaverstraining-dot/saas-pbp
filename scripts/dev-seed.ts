import 'dotenv/config';
import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createSeedState } from '../src/server/seed.ts';
import { buildRouteEwkt, parseGpxXml } from '../src/shared/gpxParser.ts';

function deterministicUuid(namespace: string, key: string): string {
  const hash = crypto.createHash('sha256').update(`${namespace}:${key}`).digest('hex');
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

function mapStageOutcome(status: string): {
  result_stage: string;
  operational_outcome: string;
} {
  if (status === 'approved_by_organizer') {
    return { result_stage: 'validated_by_organizer', operational_outcome: 'finished' };
  }
  if (status === 'rectified') {
    return { result_stage: 'rectified_by_organizer', operational_outcome: 'finished' };
  }
  if (status === 'dnf') {
    return { result_stage: 'validated_by_organizer', operational_outcome: 'dnf' };
  }
  if (status === 'dsq') {
    return { result_stage: 'validated_by_organizer', operational_outcome: 'dsq' };
  }
  return { result_stage: 'preliminary_operational', operational_outcome: 'pending' };
}

async function ensurePrivateBuckets(admin: SupabaseClient): Promise<void> {
  const buckets = [
    {
      id: 'gpx-routes',
      fileSizeLimit: 15728640,
      allowedMimeTypes: ['application/gpx+xml', 'application/xml', 'text/xml', 'application/octet-stream'],
    },
    {
      id: 'homologation-exports',
      fileSizeLimit: 10485760,
      allowedMimeTypes: ['text/csv', 'application/csv', 'text/plain'],
    },
  ];
  for (const bucket of buckets) {
    const { data: existing } = await admin.storage.getBucket(bucket.id);
    if (!existing) {
      await admin.storage.createBucket(bucket.id, {
        public: false,
        fileSizeLimit: bucket.fileSizeLimit,
        allowedMimeTypes: bucket.allowedMimeTypes,
      });
    }
  }
}

async function runDevSeed() {
  if (process.env.NODE_ENV === 'production' || process.env.ALLOW_DEV_SEED !== 'true') {
    throw new Error(
      'Segurança: scripts/dev-seed.ts só pode ser executado fora de produção (NODE_ENV !== "production") e com ALLOW_DEV_SEED=true.',
    );
  }

  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) {
    throw new Error('Defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY no .env antes de executar dev-seed.');
  }

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  await ensurePrivateBuckets(admin);

  const state = createSeedState();
  const orgIdMap = new Map<string, string>();
  const ruleVersionIdMap = new Map<string, string>();
  const riderIdMap = new Map<string, string>();
  const eventIdMap = new Map<string, string>();
  const routeVersionIdMap = new Map<string, string>();
  const controlIdMap = new Map<string, string>();
  const regIdMap = new Map<string, string>();
  const resultIdMap = new Map<string, string>();

  // 1. Organizations + organization_roles
  const { data: rolesData } = await admin.from('roles').select('id, code, name');
  for (const t of state.tenants) {
    const orgId = deterministicUuid('org', t.id);
    orgIdMap.set(t.id, orgId);
    const { error } = await admin.from('organizations').upsert(
      {
        id: orgId,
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
        is_active: true,
      },
      { onConflict: 'slug' },
    );
    if (error) throw new Error(`Organization ${t.name}: ${error.message}`);

    for (const r of rolesData || []) {
      await admin.from('organization_roles').upsert(
        {
          organization_id: orgId,
          role_id: r.id,
          display_name: r.name,
          is_active: true,
        },
        { onConflict: 'organization_id,role_id' },
      );
    }
  }

  // 2. Rule sets, rule versions (insert as draft -> parameters -> promote state), rule parameters
  for (const rv of state.ruleVersions) {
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
      .select('id, validation_state')
      .eq('version_label', rv.versionLabel)
      .maybeSingle();

    const rvUuid = existingRv?.id ? String(existingRv.id) : deterministicUuid('rule_version', rv.id);
    ruleVersionIdMap.set(rv.id, rvUuid);

    if (!existingRv) {
      const { error: rvErr } = await admin.from('rule_versions').insert({
        id: rvUuid,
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
      if (rvErr) throw new Error(`RuleVersion ${rv.versionLabel}: ${rvErr.message}`);

      const paramsToInsert = [
        {
          rule_version_id: rvUuid,
          param_key: 'distances_km',
          param_category: 'distance',
          json_value: rv.parameters.distancesKm,
          unit: 'km',
        },
        {
          rule_version_id: rvUuid,
          param_key: 'max_hours_by_distance',
          param_category: 'time_limit',
          json_value: rv.parameters.maxHoursByDistance,
          unit: 'hours',
        },
        {
          rule_version_id: rvUuid,
          param_key: 'min_age_years',
          param_category: 'eligibility',
          numeric_value: rv.parameters.minAgeYears,
          unit: 'years',
        },
        {
          rule_version_id: rvUuid,
          param_key: 'start_tolerance_minutes',
          param_category: 'time_limit',
          numeric_value: rv.parameters.startToleranceMinutes,
          unit: 'minutes',
        },
      ];
      const { error: pErr } = await admin.from('rule_parameters').insert(paramsToInsert);
      if (pErr) throw new Error(`RuleParameters ${rv.versionLabel}: ${pErr.message}`);

      if (rv.validationState !== 'draft') {
        await admin
          .from('rule_versions')
          .update({
            validation_state: rv.validationState,
            confirmed_by_entity_at:
              rv.validationState === 'confirmed_by_entity' ? rv.reviewedAt : null,
          })
          .eq('id', rvUuid);
      }
    }
  }

  // 3. Qualification editions & rules (PBP-2027, SR-2026, SR-2027)
  const brmRule2027Id = ruleVersionIdMap.get('rule-acp-brm-2027')!;
  const pbpRule2027Id = ruleVersionIdMap.get('rule-acp-pbp-2027')!;
  const brmRule2026Id = ruleVersionIdMap.get('rule-acp-brm-2026')!;

  const editions = [
    {
      id: deterministicUuid('qual_edition', 'PBP-2027'),
      edition_code: 'PBP-2027',
      title: 'Paris-Brest-Paris Randonneur 2027',
      modality_scope: 'PBP',
      window_start_date: '2026-11-01',
      window_end_date: '2027-06-30',
      reference_event_date: '2027-08-22',
      rule_version_id: pbpRule2027Id,
      allow_upward_substitution: true,
      pre_registration_min_completed: 3,
    },
    {
      id: deterministicUuid('qual_edition', 'SR-2026'),
      edition_code: 'SR-2026',
      title: 'Super Randonneur Temporada 2026',
      modality_scope: 'Super Randonneur',
      window_start_date: '2026-01-01',
      window_end_date: '2026-12-31',
      reference_event_date: '2026-12-31',
      rule_version_id: brmRule2026Id,
      allow_upward_substitution: false,
      pre_registration_min_completed: 4,
    },
    {
      id: deterministicUuid('qual_edition', 'SR-2027'),
      edition_code: 'SR-2027',
      title: 'Super Randonneur Temporada 2027',
      modality_scope: 'Super Randonneur',
      window_start_date: '2027-01-01',
      window_end_date: '2027-12-31',
      reference_event_date: '2027-12-31',
      rule_version_id: brmRule2027Id,
      allow_upward_substitution: false,
      pre_registration_min_completed: 4,
    },
  ];

  for (const ed of editions) {
    await admin.from('qualification_editions').upsert(
      {
        id: ed.id,
        edition_code: ed.edition_code,
        title: ed.title,
        modality_scope: ed.modality_scope,
        window_start_date: ed.window_start_date,
        window_end_date: ed.window_end_date,
        reference_event_date: ed.reference_event_date,
        rule_version_id: ed.rule_version_id,
        is_active: true,
      },
      { onConflict: 'edition_code' },
    );
    await admin.from('qualification_rules').upsert(
      {
        edition_id: ed.id,
        rule_version_id: ed.rule_version_id,
        required_distances_km: [200, 300, 400, 600],
        allow_upward_substitution: ed.allow_upward_substitution,
        require_distinct_events: true,
        pre_registration_min_completed: ed.pre_registration_min_completed,
        min_age_years: 18,
        require_external_homologation: true,
        criteria_notes: ed.title,
      },
      { onConflict: 'edition_id,rule_version_id' },
    );
  }

  // 4. Riders & emergency contacts
  for (const r of state.riders) {
    const riderUuid = deterministicUuid('rider', r.id);
    riderIdMap.set(r.id, riderUuid);
    await admin.from('riders').upsert(
      {
        id: riderUuid,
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
        rider_id: riderUuid,
        contact_name: r.emergencyContactName,
        contact_phone: r.emergencyContactPhone,
        retention_until: r.retentionPolicyUntil,
      },
      { onConflict: 'rider_id,contact_phone' },
    );
  }

  // 5. Events (insert non-closed first so child routes/controls can be attached cleanly)
  const closedEventsToFinalize: Array<{ id: string; activeRouteId: string | null }> = [];

  for (const ev of state.events) {
    const evUuid = deterministicUuid('event', ev.id);
    const orgUuid = orgIdMap.get(ev.tenantId)!;
    const rvUuid = ruleVersionIdMap.get(ev.ruleVersionId)!;
    eventIdMap.set(ev.id, evUuid);

    const { data: existingEv } = await admin
      .from('events')
      .select('id, status')
      .eq('id', evUuid)
      .maybeSingle();

    if (!existingEv) {
      const initialStatus = ev.status === 'closed' || ev.status === 'archived' ? 'published' : ev.status;
      const { error: evErr } = await admin.from('events').insert({
        id: evUuid,
        organization_id: orgUuid,
        name: ev.name,
        context: ev.context,
        modality: ev.modality,
        nominal_distance_km: ev.nominalDistanceKm,
        date_local: ev.dateLocal,
        start_time_local: `${ev.startTimeLocal}:00`,
        timezone: ev.timezone,
        capacity: ev.capacity,
        status: initialStatus,
        rule_version_id: rvUuid,
        categories: ev.categories,
        amateur_fee_cents: ev.amateurFeeCents,
      });
      if (evErr) throw new Error(`Event ${ev.name}: ${evErr.message}`);

      await admin.from('event_authorizations').upsert(
        {
          organization_id: orgUuid,
          event_id: evUuid,
          issuing_entity: ev.sanctionEntity,
          external_reference_code: ev.sanctionReference,
          sanction_status: ev.sanctionStatus === 'pending_entity' ? 'pending' : ev.sanctionStatus,
        },
        { onConflict: 'event_id' },
      );

      if (ev.status === 'closed' || ev.status === 'archived') {
        closedEventsToFinalize.push({
          id: evUuid,
          activeRouteId: ev.activeRouteVersionId ? deterministicUuid('route', ev.activeRouteVersionId) : null,
        });
      }
    }
  }

  // 6. GPX Routes -> Private Storage + files + PostGIS route_versions
  for (const rv of state.routeVersions) {
    const evUuid = eventIdMap.get(rv.eventId)!;
    const ev = state.events.find((e) => e.id === rv.eventId)!;
    const orgUuid = orgIdMap.get(ev.tenantId)!;
    const rvUuid = deterministicUuid('route', rv.id);
    routeVersionIdMap.set(rv.id, rvUuid);

    const { data: existingRv } = await admin
      .from('route_versions')
      .select('id')
      .eq('id', rvUuid)
      .maybeSingle();

    if (!existingRv) {
      const parsed = parseGpxXml(rv.originalGpxXml);
      const storagePath = `${orgUuid}/${evUuid}/v${rv.versionNumber}_${rv.fileName}`;
      await admin.storage.from('gpx-routes').upload(storagePath, Buffer.from(rv.originalGpxXml, 'utf8'), {
        contentType: 'application/gpx+xml',
        upsert: true,
      });
      const fileUuid = deterministicUuid('file', `gpx:${rv.id}`);
      await admin.from('files').upsert(
        {
          id: fileUuid,
          organization_id: orgUuid,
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

      const { error: rErr } = await admin.from('route_versions').insert({
        id: rvUuid,
        organization_id: orgUuid,
        event_id: evUuid,
        version_number: rv.versionNumber,
        gpx_file_id: fileUuid,
        route_geometry: buildRouteEwkt(parsed.trackPoints),
        technical_distance_km: rv.technicalDistanceKm,
        elevation_gain_m: rv.elevationGainM,
        point_count: rv.pointCount,
        duplicate_points_detected: rv.duplicatePointsDetected,
        distance_discrepancy_flag: rv.distanceDiscrepancyFlag,
        justification: rv.justification,
        is_frozen: rv.frozen,
      });
      if (rErr) throw new Error(`RouteVersion ${rv.id}: ${rErr.message}`);

      if (ev.activeRouteVersionId === rv.id) {
        await admin.from('events').update({ active_route_version_id: rvUuid }).eq('id', evUuid);
      }
    }
  }

  // 7. Controls + control_windows
  for (const c of state.controls) {
    const ev = state.events.find((e) => e.id === c.eventId)!;
    const orgUuid = orgIdMap.get(ev.tenantId)!;
    const evUuid = eventIdMap.get(c.eventId)!;
    const ctrlUuid = deterministicUuid('control', c.id);
    controlIdMap.set(c.id, ctrlUuid);

    const { data: existingCtrl } = await admin
      .from('controls')
      .select('id')
      .eq('id', ctrlUuid)
      .maybeSingle();

    if (!existingCtrl) {
      const activeRv = ev.activeRouteVersionId ? routeVersionIdMap.get(ev.activeRouteVersionId) ?? null : null;
      const lon = -46.6333 + c.cumulativeKm * 0.002;
      const lat = -23.5505 + c.cumulativeKm * 0.001;
      const { error: cErr } = await admin.from('controls').insert({
        id: ctrlUuid,
        organization_id: orgUuid,
        event_id: evUuid,
        route_version_id: activeRv,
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
      if (cErr) throw new Error(`Control ${c.name}: ${cErr.message}`);

      await admin.from('control_windows').insert({
        organization_id: orgUuid,
        event_id: evUuid,
        control_id: ctrlUuid,
        rule_version_id: ruleVersionIdMap.get(ev.ruleVersionId)!,
        formula_version: c.formulaVersion,
        open_time_utc: c.openTimeUtc,
        close_time_utc: c.closeTimeUtc,
      });
    }
  }

  // 8. Registrations + organization_riders
  for (const reg of state.registrations) {
    const orgUuid = orgIdMap.get(reg.tenantId)!;
    const evUuid = eventIdMap.get(reg.eventId)!;
    const riderUuid = riderIdMap.get(reg.riderId)!;
    const regUuid = deterministicUuid('registration', reg.id);
    regIdMap.set(reg.id, regUuid);

    await admin.from('organization_riders').upsert(
      {
        organization_id: orgUuid,
        rider_id: riderUuid,
        status: 'active',
      },
      { onConflict: 'organization_id,rider_id' },
    );

    await admin.from('registrations').upsert(
      {
        id: regUuid,
        organization_id: orgUuid,
        event_id: evUuid,
        rider_id: riderUuid,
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

  // 9. Checkins, starts, passages
  for (const chk of state.checkins) {
    const ev = state.events.find((e) => e.id === chk.eventId)!;
    await admin.from('checkins').upsert(
      {
        id: deterministicUuid('checkin', chk.id),
        organization_id: orgIdMap.get(ev.tenantId)!,
        event_id: eventIdMap.get(chk.eventId)!,
        registration_id: regIdMap.get(chk.registrationId)!,
        rider_id: riderIdMap.get(chk.riderId)!,
        identity_verified: chk.identityVerified,
        helmet_checked: chk.helmetChecked,
        front_light_checked: chk.frontLightChecked,
        rear_light_checked: chk.rearLightChecked,
        reflective_vest_checked: chk.reflectiveVestChecked,
        operator_name: chk.operatorName,
        recorded_at_utc: chk.recordedAtUtc,
      },
      { onConflict: 'registration_id' },
    );
  }

  for (const st of state.starts) {
    const ev = state.events.find((e) => e.id === st.eventId)!;
    await admin.from('start_records').upsert(
      {
        id: deterministicUuid('start', st.id),
        organization_id: orgIdMap.get(ev.tenantId)!,
        event_id: eventIdMap.get(st.eventId)!,
        registration_id: regIdMap.get(st.registrationId)!,
        rider_id: riderIdMap.get(st.riderId)!,
        wave_name: st.waveName,
        official_start_utc: st.officialStartUtc,
        operator_name: st.operatorName,
      },
      { onConflict: 'registration_id' },
    );
  }

  for (const pas of state.passages) {
    const { data: existingPas } = await admin
      .from('passage_records')
      .select('id')
      .eq('idempotency_key', pas.idempotencyKey)
      .maybeSingle();
    if (!existingPas) {
      await admin.from('passage_records').insert({
        id: deterministicUuid('passage', pas.id),
        idempotency_key: pas.idempotencyKey,
        organization_id: orgIdMap.get(pas.tenantId)!,
        event_id: eventIdMap.get(pas.eventId)!,
        control_id: controlIdMap.get(pas.controlId)!,
        rider_id: riderIdMap.get(pas.riderId)!,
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

  // 10. Results & Homologation submissions / confirmations
  for (const resItem of state.results) {
    const ev = state.events.find((e) => e.id === resItem.eventId)!;
    const reg = state.registrations.find(
      (r) => r.eventId === resItem.eventId && r.riderId === resItem.riderId,
    );
    if (!reg) continue;

    const resUuid = deterministicUuid('result', resItem.id);
    resultIdMap.set(resItem.id, resUuid);

    const { data: existingRes } = await admin
      .from('result_versions')
      .select('id')
      .eq('id', resUuid)
      .maybeSingle();

    if (!existingRes) {
      const stageOut = mapStageOutcome(resItem.internalStatus);
      const { error: rErr } = await admin.from('result_versions').insert({
        id: resUuid,
        organization_id: orgIdMap.get(resItem.tenantId)!,
        event_id: eventIdMap.get(resItem.eventId)!,
        rider_id: riderIdMap.get(resItem.riderId)!,
        registration_id: regIdMap.get(reg.id)!,
        version_number: 1,
        rule_version_id: ruleVersionIdMap.get(ev.ruleVersionId)!,
        result_stage: stageOut.result_stage,
        operational_outcome: stageOut.operational_outcome,
        start_time_utc: resItem.startTimeUtc,
        finish_time_utc: resItem.finishTimeUtc,
        elapsed_minutes: resItem.elapsedMinutes,
        max_allowed_minutes: resItem.maxAllowedMinutes,
        controls_passed_count: resItem.controlsPassedCount,
        total_required_controls: resItem.totalRequiredControlsCount,
        missing_control_names: resItem.missingControlNames,
        anomalies: resItem.anomalies,
        is_current: true,
        calculated_at_utc: resItem.lastCalculatedUtc,
      });
      if (rErr) throw new Error(`ResultVersion ${resItem.id}: ${rErr.message}`);
    }
  }

  const subIdByEvent = new Map<string, string>();
  for (const hom of state.homologations) {
    const orgUuid = orgIdMap.get(hom.tenantId)!;
    const evUuid = eventIdMap.get(hom.eventId)!;
    const subUuid = deterministicUuid('homologation_sub', hom.id);
    subIdByEvent.set(hom.eventId, subUuid);

    const { data: existingSub } = await admin
      .from('homologation_submissions')
      .select('id')
      .eq('id', subUuid)
      .maybeSingle();

    if (!existingSub) {
      const csvPath = `${orgUuid}/${evUuid}/seed_${hom.id}.csv`;
      await admin.storage.from('homologation-exports').upload(csvPath, Buffer.from(hom.csvPayload, 'utf8'), {
        contentType: 'text/csv',
        upsert: true,
      });
      const fileUuid = deterministicUuid('file', `csv:${hom.id}`);
      await admin.from('files').upsert(
        {
          id: fileUuid,
          organization_id: orgUuid,
          file_category: 'homologation_export',
          storage_bucket: 'homologation-exports',
          storage_object_path: csvPath,
          original_file_name: `${hom.eventId}_homologation.csv`,
          mime_type: 'text/csv',
          byte_size: Buffer.byteLength(hom.csvPayload, 'utf8'),
          sha256_checksum: sha256Hex(hom.csvPayload),
        },
        { onConflict: 'storage_bucket,storage_object_path' },
      );

      await admin.from('homologation_submissions').insert({
        id: subUuid,
        organization_id: orgUuid,
        event_id: evUuid,
        rule_version_id: ruleVersionIdMap.get(hom.ruleVersionId)!,
        layout_version: hom.layoutVersion,
        export_file_id: fileUuid,
        rider_count: hom.riderCount,
        submission_status: hom.status,
        external_reference_code: hom.externalReferenceCode,
        notes: hom.notes,
        exported_by_name: hom.exportedBy,
        exported_at_utc: hom.exportedAtUtc,
      });
    }
  }

  for (const resItem of state.results) {
    if (resItem.homologationStatus === 'homologated' && resItem.officialHomologationNumber) {
      const evUuid = eventIdMap.get(resItem.eventId)!;
      const orgUuid = orgIdMap.get(resItem.tenantId)!;
      const riderUuid = riderIdMap.get(resItem.riderId)!;
      const resultUuid = resultIdMap.get(resItem.id)!;
      let subUuid = subIdByEvent.get(resItem.eventId);

      if (!subUuid) {
        subUuid = deterministicUuid('homologation_sub', `auto-${resItem.eventId}`);
        subIdByEvent.set(resItem.eventId, subUuid);
        const ev = state.events.find((e) => e.id === resItem.eventId)!;
        await admin.from('homologation_submissions').upsert(
          {
            id: subUuid,
            organization_id: orgUuid,
            event_id: evUuid,
            rule_version_id: ruleVersionIdMap.get(ev.ruleVersionId)!,
            layout_version: 'ACP-RB-CSV-2026',
            rider_count: 1,
            submission_status: 'confirmed',
            external_reference_code: `RB-SEED-${resItem.eventId}`,
            notes: 'Lote seed homologado externamente.',
            exported_by_name: 'Apurador Oficial',
          },
          { onConflict: 'id' },
        );
      }

      const { data: existingConf } = await admin
        .from('homologation_confirmations')
        .select('id')
        .eq('event_id', evUuid)
        .eq('rider_id', riderUuid)
        .maybeSingle();

      if (!existingConf) {
        await admin.from('homologation_confirmations').insert({
          organization_id: orgUuid,
          event_id: evUuid,
          submission_id: subUuid,
          rider_id: riderUuid,
          result_version_id: resultUuid,
          confirmation_status: 'homologated',
          official_homologation_number: resItem.officialHomologationNumber,
          issuing_entity: resItem.homologationSourceEntity || 'ACP / Randonneurs Brasil',
          external_protocol_ref: `RB-SEED-${resItem.eventId}`,
          confirmed_at_utc: resItem.homologationConfirmedAt || new Date().toISOString(),
        });
      }
    }
  }

  // 11. Amateur financial ledger entries
  for (const led of state.ledger) {
    const { data: existingPay } = await admin
      .from('payments')
      .select('id')
      .eq('idempotency_key', led.idempotencyKey)
      .maybeSingle();
    if (!existingPay) {
      const orgUuid = orgIdMap.get(led.tenantId)!;
      const evUuid = eventIdMap.get(led.eventId)!;
      const regUuid = regIdMap.get(led.registrationId)!;
      const payId = deterministicUuid('payment', led.id);
      const txId = deterministicUuid('fin_tx', led.id);

      await admin.from('payments').insert({
        id: payId,
        organization_id: orgUuid,
        event_id: evUuid,
        idempotency_key: led.idempotencyKey,
        provider_name: 'pix_gateway',
        provider_reference: led.providerRef,
        gross_amount_cents: led.amountCents,
        status: 'reconciled',
        paid_at_utc: led.createdAtUtc,
      });

      await admin.from('financial_transactions').insert({
        id: txId,
        organization_id: orgUuid,
        event_id: evUuid,
        registration_id: regUuid,
        payment_id: payId,
        idempotency_key: `tx:${led.idempotencyKey}`,
        transaction_type: led.type,
        amount_cents: led.amountCents,
        description: `Seed pagamento ${led.providerRef}`,
        created_at_utc: led.createdAtUtc,
      });

      await admin.from('financial_allocations').insert({
        organization_id: orgUuid,
        event_id: evUuid,
        payment_id: payId,
        transaction_id: txId,
        registration_id: regUuid,
        allocated_cents: led.amountCents,
      });
    }
  }

  // 12. Freeze closed events after attaching child data
  for (const item of closedEventsToFinalize) {
    await admin
      .from('events')
      .update({
        status: 'closed',
        active_route_version_id: item.activeRouteId,
        closed_at: new Date().toISOString(),
      })
      .eq('id', item.id);
  }

  // 13. Audit logs
  for (const aud of state.auditLogs) {
    const audId = deterministicUuid('audit', aud.id);
    const { data: existingAud } = await admin
      .from('audit_logs')
      .select('id')
      .eq('id', audId)
      .maybeSingle();
    if (!existingAud) {
      await admin.from('audit_logs').insert({
        id: audId,
        organization_id: orgIdMap.get(aud.tenantId) ?? null,
        actor_name: aud.actorName,
        actor_role: aud.actorRole,
        action: aud.action,
        entity_type: aud.entityType,
        entity_id: aud.entityId,
        device_id_label: aud.deviceId,
        reason: aud.reason,
        before_summary: aud.beforeSummary ? { summary: aud.beforeSummary } : null,
        after_summary: aud.afterSummary ? { summary: aud.afterSummary } : null,
        timestamp_utc: aud.timestampUtc,
      });
    }
  }

  console.log('Seed de desenvolvimento concluído com sucesso no Supabase.');
}

runDevSeed().catch((err) => {
  console.error('[RotaBrevet dev-seed error]', err instanceof Error ? err.message : err);
  process.exit(1);
});
