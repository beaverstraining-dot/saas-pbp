import express from 'express';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import {
  buildEventStartUtc,
  calculateAgeAtDate,
  calculateControlWindows,
  formatMinutesToDuration,
  getBrmMaxMinutes,
} from './src/shared/brmRules.ts';
import { parseGpxXml } from './src/shared/gpxParser.ts';
import { evaluateRiderQualification } from './src/shared/qualification.ts';
import type {
  ControlType,
  CyclingEvent,
  EventContext,
  EventModality,
  EvidenceRequirement,
  InternalResultStatus,
  PassageRecord,
  ResultCalculation,
  UserRole,
} from './src/shared/types.ts';
import { getStore, saveStore, uid } from './src/server/store.ts';

const PORT = Number(process.env.PORT || 3000);

function getActorContext(req: express.Request): {
  tenantId: string;
  actorName: string;
  actorRole: UserRole;
  deviceId: string;
} {
  const tenantId = String(req.headers['x-tenant-id'] || 'tenant-audax-sp');
  const actorRole = String(req.headers['x-actor-role'] || 'organizer') as UserRole;
  const actorName = String(req.headers['x-actor-name'] || 'Usuário Operacional');
  const deviceId = String(req.headers['x-device-id'] || 'WEB-BROWSER');
  return { tenantId, actorName, actorRole, deviceId };
}

function appendAudit(params: {
  tenantId: string;
  actorName: string;
  actorRole: UserRole;
  action: string;
  entityType: string;
  entityId: string;
  deviceId: string;
  reason: string;
  beforeSummary?: string;
  afterSummary?: string;
}) {
  const store = getStore();
  store.auditLogs.unshift({
    id: uid('aud'),
    tenantId: params.tenantId,
    actorName: params.actorName,
    actorRole: params.actorRole,
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId,
    deviceId: params.deviceId,
    reason: params.reason,
    beforeSummary: params.beforeSummary,
    afterSummary: params.afterSummary,
    timestampUtc: new Date().toISOString(),
  });
}

function assertEventTenantAccess(
  eventId: string,
  tenantId: string,
  actorRole: UserRole,
): CyclingEvent {
  const store = getStore();
  const event = store.events.find((e) => e.id === eventId);
  if (!event) {
    throw new HttpError(404, 'Evento não encontrado.');
  }
  // Multi-tenant isolation (RF-001 / Section 9.2): SaaS Admin & Rider global views are scoped differently;
  // organization staff can only mutate their own tenant's events.
  if (actorRole !== 'saas_admin' && actorRole !== 'rider' && event.tenantId !== tenantId) {
    throw new HttpError(403, 'Acesso negado: evento pertence a outra organização (isolamento multi-tenant).');
  }
  return event;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  // Bootstrap state scoped by active tenant and role (RF-001, RF-014)
  app.get('/api/bootstrap', (req, res) => {
    const store = getStore();
    const { tenantId, actorRole } = getActorContext(req);
    const activeRiderId = String(req.query.riderId || 'rider-marina');

    const visibleEvents =
      actorRole === 'saas_admin' || actorRole === 'rider'
        ? store.events
        : store.events.filter((e) => e.tenantId === tenantId);

    const visibleEventIds = new Set(visibleEvents.map((e) => e.id));

    // RF-014: Secret controls are stripped for Rider role
    const visibleControls = store.controls
      .filter((c) => visibleEventIds.has(c.eventId))
      .filter((c) => (actorRole === 'rider' ? !c.isSecret : true));

    const visibleRegistrations = store.registrations.filter((r) => visibleEventIds.has(r.eventId));
    const visibleRoutes = store.routeVersions.filter((rv) => visibleEventIds.has(rv.eventId));
    const visibleCheckins = store.checkins.filter((c) => visibleEventIds.has(c.eventId));
    const visibleStarts = store.starts.filter((s) => visibleEventIds.has(s.eventId));
    const visiblePassages = store.passages.filter((p) => visibleEventIds.has(p.eventId));
    const visibleIncidents = store.incidents.filter((i) => visibleEventIds.has(i.eventId));
    const visibleAbandonments = store.abandonments.filter((a) => visibleEventIds.has(a.eventId));
    const visibleResults = store.results.filter((r) => visibleEventIds.has(r.eventId));
    const visibleRevisions = store.resultRevisions.filter((rv) => visibleEventIds.has(rv.eventId));
    const visibleHomologations = store.homologations.filter((h) => visibleEventIds.has(h.eventId));
    const visibleLedger = store.ledger.filter((l) => visibleEventIds.has(l.eventId));

    const visibleAudits =
      actorRole === 'saas_admin' || actorRole === 'auditor'
        ? store.auditLogs
        : store.auditLogs.filter((a) => a.tenantId === tenantId);

    // Rider global qualification across all BRMs (RF-021 / RF-022)
    const riderProfile = store.riders.find((r) => r.id === activeRiderId) ?? store.riders[0];
    const pbp2027 = evaluateRiderQualification({
      rider: riderProfile,
      edition: 'PBP-2027',
      events: store.events,
      results: store.results,
    });
    const sr2026 = evaluateRiderQualification({
      rider: riderProfile,
      edition: 'SR-2026',
      events: store.events,
      results: store.results,
    });

    // Sanitize riders: emergency contact restricted to authorized staff (Section 12 LGPD)
    const canSeeEmergency = ['organizer', 'fiscal', 'start_finish', 'results_officer'].includes(
      actorRole,
    );
    const sanitizedRiders = store.riders.map((r) =>
      canSeeEmergency || r.id === activeRiderId
        ? r
        : {
            ...r,
            emergencyContactName: 'Restrito (LGPD)',
            emergencyContactPhone: 'Restrito (LGPD)',
          },
    );

    res.json({
      tenants: store.tenants,
      ruleVersions: store.ruleVersions,
      riders: sanitizedRiders,
      events: visibleEvents,
      routeVersions: visibleRoutes,
      controls: visibleControls,
      registrations: visibleRegistrations,
      checkins: visibleCheckins,
      starts: visibleStarts,
      passages: visiblePassages,
      incidents: visibleIncidents,
      abandonments: visibleAbandonments,
      results: visibleResults,
      resultRevisions: visibleRevisions,
      homologations: visibleHomologations,
      ledger: visibleLedger,
      auditLogs: visibleAudits.slice(0, 80),
      qualifications: {
        pbp2027,
        sr2026,
      },
    });
  });

  // POST /api/events (RF-004, RF-005, RN-001)
  app.post('/api/events', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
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

      const tenant = store.tenants.find((t) => t.id === actor.tenantId);
      if (!tenant) throw new HttpError(404, 'Organização não encontrada.');

      // RN-001: Only authorized organization can create official BRM
      if (context === 'brm' && (!tenant.allowBrm || tenant.authorizationStatus !== 'authorized_brm')) {
        throw new HttpError(
          403,
          `RN-001: A organização "${tenant.name}" não possui autorização ACP/Randonneurs Brasil para cadastrar BRM oficial.`,
        );
      }

      if (!name || !nominalDistanceKm || !dateLocal || !startTimeLocal) {
        throw new HttpError(400, 'Campos obrigatórios ausentes (nome, distância, data e horário).');
      }

      const rule = store.ruleVersions.find((r) => r.id === ruleVersionId);
      if (!rule) throw new HttpError(400, 'Versão de regulamento inválida.');

      // RN-018: Commercial fees disabled on BRM context
      const effectiveFee = context === 'brm' ? 0 : Math.max(0, Number(amateurFeeCents || 0));

      const eventId = uid('evt');
      const tz = timezone || 'America/Sao_Paulo';
      const newEvent: CyclingEvent = {
        id: eventId,
        tenantId: tenant.id,
        name: name.trim(),
        context,
        modality,
        nominalDistanceKm: Number(nominalDistanceKm),
        dateLocal,
        startTimeLocal,
        timezone: tz,
        capacity: Math.max(10, Number(capacity || 100)),
        status: 'published',
        ruleVersionId: rule.id,
        sanctionStatus: context === 'brm' ? 'verified_official' : 'amateur_local',
        sanctionEntity: tenant.sanctionEntity,
        sanctionReference:
          context === 'brm'
            ? `ACP-${tenant.acpCode ?? '000'}-${dateLocal.slice(0, 4)}`
            : `LOCAL-${dateLocal.slice(0, 4)}`,
        activeRouteVersionId: null,
        categories:
          context === 'brm'
            ? ['BRM Único']
            : categories && categories.length > 0
              ? categories
              : ['Geral Masculino', 'Geral Feminino'],
        amateurFeeCents: effectiveFee,
        createdAtUtc: new Date().toISOString(),
      };

      const startUtc = buildEventStartUtc(dateLocal, startTimeLocal, tz);
      const initialControls = calculateControlWindows({
        eventId,
        startUtcIso: startUtc,
        nominalDistanceKm: newEvent.nominalDistanceKm,
        context,
        rule,
        controls: [
          {
            name: 'Largada Oficial',
            locationLabel: tenant.cityState,
            cumulativeKm: 0,
            type: 'largada',
            isSecret: false,
            evidenceRequired: 'qr_digital',
            instructions: 'Check-in e vistoria de segurança obrigatórios.',
          },
          {
            name: 'PC1 · Ponto Intermediário',
            locationLabel: `Km ${Math.round(newEvent.nominalDistanceKm / 2)}`,
            cumulativeKm: Math.round(newEvent.nominalDistanceKm / 2),
            type: context === 'brm' ? 'controle_humano' : 'controle_digital',
            isSecret: false,
            evidenceRequired: context === 'brm' ? 'cartao_passaporte' : 'qr_digital',
            instructions: 'Registro de passagem obrigatório.',
          },
          {
            name: 'Chegada Oficial',
            locationLabel: tenant.cityState,
            cumulativeKm: newEvent.nominalDistanceKm,
            type: 'chegada',
            isSecret: false,
            evidenceRequired: context === 'brm' ? 'cartao_passaporte' : 'qr_digital',
            instructions: 'Conferência final de passagem.',
          },
        ],
      });

      store.events.unshift(newEvent);
      store.controls.push(...initialControls);
      appendAudit({
        tenantId: tenant.id,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'EVENT_CREATED',
        entityType: 'event',
        entityId: newEvent.id,
        deviceId: actor.deviceId,
        reason: `Criação de evento ${context.toUpperCase()} com regra pinada ${rule.versionLabel}`,
        afterSummary: `${newEvent.name} (${newEvent.nominalDistanceKm}km)`,
      });
      saveStore(store);

      res.status(201).json({ event: newEvent, controls: initialControls });
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.status).json({ error: err.message });
      } else {
        res.status(500).json({ error: 'Erro interno ao criar evento.' });
      }
    }
  });

  // PATCH /api/events/:id/status
  app.patch('/api/events/:id/status', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);
      const { status, reason } = req.body as { status: CyclingEvent['status']; reason?: string };

      if (event.status === 'closed' || event.status === 'archived') {
        throw new HttpError(409, 'Princípio de imutabilidade: prova encerrada não pode ser reaberta retroativamente.');
      }

      const prevStatus = event.status;
      event.status = status;

      if (status === 'closed' && event.activeRouteVersionId) {
        const rv = store.routeVersions.find((r) => r.id === event.activeRouteVersionId);
        if (rv) rv.frozen = true;
      }

      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'EVENT_STATUS_CHANGED',
        entityType: 'event',
        entityId: event.id,
        deviceId: actor.deviceId,
        reason: reason || 'Atualização de ciclo de vida do evento',
        beforeSummary: `status=${prevStatus}`,
        afterSummary: `status=${status}`,
      });
      saveStore(store);
      res.json({ event });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao atualizar status do evento.' });
    }
  });

  // POST /api/events/:id/routes/import-gpx (RF-006, RF-007)
  app.post('/api/events/:id/routes/import-gpx', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);

      if (event.status === 'closed' || event.status === 'archived') {
        throw new HttpError(409, 'RF-007: Percurso congelado porque o evento já foi encerrado.');
      }

      const { fileName, gpxXml, justification } = req.body as {
        fileName: string;
        gpxXml: string;
        justification?: string;
      };

      const existingVersions = store.routeVersions.filter((r) => r.eventId === event.id);
      if (existingVersions.length > 0 && (!justification || justification.trim().length < 5)) {
        throw new HttpError(
          400,
          'RF-007: Alterações de percurso após publicação exigem justificativa auditada.',
        );
      }

      const parsed = parseGpxXml(gpxXml);
      if (!parsed.valid) {
        throw new HttpError(400, parsed.error || 'GPX inválido.');
      }

      const discrepancyPct =
        Math.abs(parsed.technicalDistanceKm - event.nominalDistanceKm) / event.nominalDistanceKm;
      const distanceDiscrepancyFlag = discrepancyPct > 0.08;

      const versionNumber = existingVersions.length + 1;
      const newVersionId = uid('rv');
      const newRoute = {
        id: newVersionId,
        eventId: event.id,
        versionNumber,
        fileName: fileName || `percurso_v${versionNumber}.gpx`,
        originalGpxXml: gpxXml,
        technicalDistanceKm: parsed.technicalDistanceKm,
        elevationGainM: parsed.elevationGainM,
        pointCount: parsed.pointCount,
        duplicatePointsDetected: parsed.duplicatePointsDetected,
        distanceDiscrepancyFlag,
        justification: justification?.trim() || 'Importação inicial de percurso GPX',
        frozen: false,
        createdAt: new Date().toISOString(),
        createdBy: actor.actorName,
        previewPoints: parsed.previewPoints,
      };

      store.routeVersions.unshift(newRoute);
      event.activeRouteVersionId = newVersionId;

      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'ROUTE_GPX_IMPORTED',
        entityType: 'route_version',
        entityId: newVersionId,
        deviceId: actor.deviceId,
        reason: newRoute.justification,
        afterSummary: `v${versionNumber}: ${parsed.technicalDistanceKm}km / D+ ${parsed.elevationGainM}m`,
      });
      saveStore(store);

      res.status(201).json({ routeVersion: newRoute });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao importar arquivo GPX.' });
    }
  });

  // POST /api/events/:id/controls (RF-008, RF-009, RF-014)
  app.post('/api/events/:id/controls', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);

      if (event.status === 'closed' || event.status === 'archived') {
        throw new HttpError(409, 'Controles não podem ser alterados após o encerramento da prova.');
      }

      const { name, locationLabel, cumulativeKm, type, isSecret, evidenceRequired, instructions } =
        req.body as {
          name: string;
          locationLabel: string;
          cumulativeKm: number;
          type: ControlType;
          isSecret?: boolean;
          evidenceRequired: EvidenceRequirement;
          instructions?: string;
        };

      if (!name || cumulativeKm === undefined || Number.isNaN(Number(cumulativeKm))) {
        throw new HttpError(400, 'Nome do controle e quilometragem acumulada são obrigatórios.');
      }

      const rule = store.ruleVersions.find((r) => r.id === event.ruleVersionId);
      const existing = store.controls.filter((c) => c.eventId === event.id);
      const startUtc = buildEventStartUtc(event.dateLocal, event.startTimeLocal, event.timezone);

      const merged = [
        ...existing.map((c) => ({
          id: c.id,
          name: c.name,
          locationLabel: c.locationLabel,
          cumulativeKm: c.cumulativeKm,
          type: c.type,
          isSecret: c.isSecret,
          evidenceRequired: c.evidenceRequired,
          instructions: c.instructions,
        })),
        {
          id: uid('ctrl'),
          name: name.trim(),
          locationLabel: locationLabel?.trim() || `Km ${cumulativeKm}`,
          cumulativeKm: Number(cumulativeKm),
          type,
          isSecret: Boolean(isSecret) || type === 'controle_secreto',
          evidenceRequired: evidenceRequired || 'cartao_passaporte',
          instructions: instructions?.trim() || 'Seguir protocolo padrão do controle.',
        },
      ];

      const recalculated = calculateControlWindows({
        eventId: event.id,
        startUtcIso: startUtc,
        nominalDistanceKm: event.nominalDistanceKm,
        context: event.context,
        rule,
        controls: merged,
      });

      store.controls = [...store.controls.filter((c) => c.eventId !== event.id), ...recalculated];
      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'CONTROL_ADDED_RECALCULATED',
        entityType: 'event',
        entityId: event.id,
        deviceId: actor.deviceId,
        reason: `Adição do ponto "${name}" (km ${cumulativeKm}) com recálculo pelo motor ${rule?.versionLabel}`,
        afterSummary: `Total de controles: ${recalculated.length}`,
      });
      saveStore(store);

      res.status(201).json({ controls: recalculated });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao cadastrar ponto de controle.' });
    }
  });

  // POST /api/events/:id/registrations (RF-010, RN-016, RN-018)
  app.post('/api/events/:id/registrations', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = store.events.find((e) => e.id === req.params.id);
      if (!event) throw new HttpError(404, 'Evento não encontrado.');

      const { riderId, category, termsAccepted } = req.body as {
        riderId: string;
        category?: string;
        termsAccepted: boolean;
      };

      if (!termsAccepted) {
        throw new HttpError(400, 'Aceite explícito dos termos de participação é obrigatório.');
      }

      const rider = store.riders.find((r) => r.id === riderId);
      if (!rider) throw new HttpError(404, 'Ciclista não encontrado.');

      const existing = store.registrations.find(
        (r) => r.eventId === event.id && r.riderId === rider.id && r.status !== 'cancelled',
      );
      if (existing) throw new HttpError(409, 'Ciclista já possui inscrição ativa neste evento.');

      const rule = store.ruleVersions.find((r) => r.id === event.ruleVersionId);
      const minAge = rule?.parameters?.minAgeYears ?? (event.context === 'brm' ? 18 : 16);
      const riderAge = calculateAgeAtDate(rider.birthDate, event.dateLocal);
      if (riderAge < minAge) {
        throw new HttpError(
          400,
          `RN-016: Idade mínima para este regulamento é ${minAge} anos na data da largada (ciclista terá ${riderAge} anos).`,
        );
      }

      const activeCount = store.registrations.filter(
        (r) => r.eventId === event.id && (r.status === 'confirmed' || r.status === 'pre_registered'),
      ).length;
      const isWaitlist = activeCount >= event.capacity;

      const nextBib = String(101 + store.registrations.filter((r) => r.eventId === event.id).length);
      const regId = uid('reg');
      const newReg = {
        id: regId,
        eventId: event.id,
        tenantId: event.tenantId,
        riderId: rider.id,
        bibNumber: nextBib,
        category: event.context === 'brm' ? 'BRM Único' : category || event.categories[0] || 'Geral',
        status: isWaitlist
          ? ('waitlist' as const)
          : event.context === 'amateur' && event.amateurFeeCents > 0
            ? ('pre_registered' as const)
            : ('confirmed' as const),
        termsAcceptedAt: new Date().toISOString(),
        paymentStatus:
          event.context === 'brm'
            ? ('not_applicable_brm' as const)
            : event.amateurFeeCents > 0
              ? ('pending' as const)
              : ('paid' as const),
        amountCents: event.context === 'brm' ? 0 : event.amateurFeeCents,
        createdAt: new Date().toISOString(),
      };

      store.registrations.push(newReg);
      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'REGISTRATION_CREATED',
        entityType: 'registration',
        entityId: regId,
        deviceId: actor.deviceId,
        reason: `Inscrição #${nextBib} para ${rider.fullName}`,
        afterSummary: `status=${newReg.status}, payment=${newReg.paymentStatus}`,
      });
      saveStore(store);

      res.status(201).json({ registration: newReg });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao criar inscrição.' });
    }
  });

  // POST /api/webhooks/payment (Idempotent amateur payment confirmation, enforcing RN-018)
  app.post('/api/webhooks/payment', (req, res) => {
    try {
      const store = getStore();
      const { registrationId, idempotencyKey, providerRef } = req.body as {
        registrationId: string;
        idempotencyKey: string;
        providerRef?: string;
      };

      if (!idempotencyKey) throw new HttpError(400, 'Chave de idempotência obrigatória no webhook.');

      const dup = store.ledger.find((l) => l.idempotencyKey === idempotencyKey);
      if (dup) {
        res.json({ duplicate: true, entry: dup });
        return;
      }

      const reg = store.registrations.find((r) => r.id === registrationId);
      if (!reg) throw new HttpError(404, 'Inscrição não encontrada.');
      const event = store.events.find((e) => e.id === reg.eventId);
      if (event?.context === 'brm') {
        throw new HttpError(403, 'RN-018: Cobrança SaaS/gateway desabilitada para eventos BRM.');
      }

      reg.paymentStatus = 'paid';
      reg.status = 'confirmed';
      const entry = {
        id: uid('led'),
        eventId: reg.eventId,
        tenantId: reg.tenantId,
        registrationId: reg.id,
        type: 'payment' as const,
        amountCents: reg.amountCents,
        providerRef: providerRef || `PIX-${Date.now().toString(36).toUpperCase()}`,
        idempotencyKey,
        status: 'reconciled' as const,
        createdAtUtc: new Date().toISOString(),
      };
      store.ledger.push(entry);
      saveStore(store);
      res.status(201).json({ duplicate: false, entry, registration: reg });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao processar webhook de pagamento.' });
    }
  });

  // POST /api/events/:id/checkins (RF-011)
  app.post('/api/events/:id/checkins', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);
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

      const reg = store.registrations.find((r) => r.id === registrationId && r.eventId === event.id);
      if (!reg) throw new HttpError(404, 'Inscrição não encontrada.');

      if (
        event.context === 'brm' &&
        (!helmetChecked || !frontLightChecked || !rearLightChecked || !reflectiveVestChecked || !identityVerified)
      ) {
        throw new HttpError(
          400,
          'RF-011: Check-in BRM exige confirmação de identidade, capacete, farol dianteiro, lanterna traseira e colete refletivo.',
        );
      }

      const existing = store.checkins.find((c) => c.registrationId === reg.id);
      if (existing) {
        res.json({ checkin: existing, duplicate: true });
        return;
      }

      const checkin = {
        id: uid('chk'),
        eventId: event.id,
        registrationId: reg.id,
        riderId: reg.riderId,
        helmetChecked: Boolean(helmetChecked),
        frontLightChecked: Boolean(frontLightChecked),
        rearLightChecked: Boolean(rearLightChecked),
        reflectiveVestChecked: Boolean(reflectiveVestChecked),
        identityVerified: Boolean(identityVerified),
        operatorName: actor.actorName,
        recordedAtUtc: new Date().toISOString(),
      };
      store.checkins.push(checkin);
      saveStore(store);
      res.status(201).json({ checkin });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao registrar check-in.' });
    }
  });

  // POST /api/events/:id/starts (RF-012)
  app.post('/api/events/:id/starts', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);
      const { registrationId, waveName } = req.body as { registrationId: string; waveName?: string };

      const reg = store.registrations.find((r) => r.id === registrationId && r.eventId === event.id);
      if (!reg) throw new HttpError(404, 'Inscrição não encontrada.');

      const existing = store.starts.find((s) => s.registrationId === reg.id);
      if (existing) {
        res.json({ start: existing, duplicate: true });
        return;
      }

      const officialStartUtc = buildEventStartUtc(event.dateLocal, event.startTimeLocal, event.timezone);
      const start = {
        id: uid('str'),
        eventId: event.id,
        registrationId: reg.id,
        riderId: reg.riderId,
        waveName: waveName || 'Pelotão Principal',
        officialStartUtc,
        operatorName: actor.actorName,
      };
      store.starts.push(start);

      // Also append start control passage automatically if start control exists
      const startCtrl = store.controls.find((c) => c.eventId === event.id && c.type === 'largada');
      if (startCtrl) {
        store.passages.push({
          id: uid('pas'),
          idempotencyKey: `start-${reg.id}`,
          eventId: event.id,
          tenantId: event.tenantId,
          controlId: startCtrl.id,
          riderId: reg.riderId,
          bibNumber: reg.bibNumber,
          deviceTimestampUtc: officialStartUtc,
          serverReceivedUtc: new Date().toISOString(),
          eventTimezone: event.timezone,
          origin: 'online_panel',
          fiscalName: actor.actorName,
          deviceId: actor.deviceId,
          evidenceType: 'qr_digital',
          evidenceNote: `Largada oficial (${start.waveName})`,
          anomalyFlags: [],
        });
      }
      saveStore(store);
      res.status(201).json({ start });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao registrar largada.' });
    }
  });

  function processSinglePassage(params: {
    event: CyclingEvent;
    controlId: string;
    riderId: string;
    idempotencyKey: string;
    deviceTimestampUtc: string;
    origin: PassageRecord['origin'];
    fiscalName: string;
    deviceId: string;
    evidenceType: EvidenceRequirement;
    evidenceNote: string;
  }): { status: 'created' | 'duplicate_idempotent' | 'conflict'; passage?: PassageRecord; message: string } {
    const store = getStore();
    const { event, controlId, riderId, idempotencyKey } = params;

    // RF-023 / RNF-003: Idempotency check
    const existingByKey = store.passages.find((p) => p.idempotencyKey === idempotencyKey);
    if (existingByKey) {
      return {
        status: 'duplicate_idempotent',
        passage: existingByKey,
        message: 'Operação já sincronizada anteriormente (chave idempotente preservada sem duplicar).',
      };
    }

    const control = store.controls.find((c) => c.id === controlId && c.eventId === event.id);
    if (!control) {
      return { status: 'conflict', message: 'Ponto de controle não pertence ao evento.' };
    }

    const reg = store.registrations.find(
      (r) => r.eventId === event.id && r.riderId === riderId && r.status !== 'cancelled',
    );
    if (!reg) {
      return { status: 'conflict', message: 'Ciclista não possui inscrição ativa neste evento.' };
    }

    // Check if another device/team already logged the same rider at the same control (Section 15 Offline test!)
    const existingSameRiderControl = store.passages.find(
      (p) => p.eventId === event.id && p.controlId === controlId && p.riderId === riderId,
    );

    const anomalyFlags: string[] = [];
    const ts = new Date(params.deviceTimestampUtc).getTime();
    const openMs = new Date(control.openTimeUtc).getTime();
    const closeMs = new Date(control.closeTimeUtc).getTime();
    const nowMs = Date.now();

    if (Number.isNaN(ts)) {
      return { status: 'conflict', message: 'Timestamp do dispositivo inválido.' };
    }
    if (ts < openMs) {
      anomalyFlags.push('PASSAGEM_ANTES_ABERTURA');
    }
    if (ts > closeMs) {
      anomalyFlags.push('PASSAGEM_APOS_FECHAMENTO');
    }
    if (Math.abs(nowMs - ts) > 36 * 3600_000 && params.origin === 'mobile_offline_sync') {
      anomalyFlags.push('RELOGIO_DISPOSITIVO_DIVERGENTE');
    }
    if (existingSameRiderControl) {
      anomalyFlags.push('DUPLICIDADE_CONTROLE_MESMO_CICLISTA');
    }

    // Append-only: never overwrite existing records (Section 7.2 / RN-015)
    const passage: PassageRecord = {
      id: uid('pas'),
      idempotencyKey,
      eventId: event.id,
      tenantId: event.tenantId,
      controlId,
      riderId,
      bibNumber: reg.bibNumber,
      deviceTimestampUtc: new Date(ts).toISOString(),
      serverReceivedUtc: new Date().toISOString(),
      eventTimezone: event.timezone,
      origin: params.origin,
      fiscalName: params.fiscalName,
      deviceId: params.deviceId,
      evidenceType: params.evidenceType,
      evidenceNote: params.evidenceNote || '',
      anomalyFlags,
    };

    store.passages.push(passage);
    return {
      status: 'created',
      passage,
      message:
        anomalyFlags.length > 0
          ? `Passagem registrada com sinalização para revisão (${anomalyFlags.join(', ')}).`
          : 'Passagem registrada com sucesso.',
    };
  }

  // POST /api/events/:id/controls/:controlId/passages (RF-013, RN-014, RN-015)
  app.post('/api/events/:id/controls/:controlId/passages', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);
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

      const result = processSinglePassage({
        event,
        controlId: req.params.controlId,
        riderId,
        idempotencyKey,
        deviceTimestampUtc: deviceTimestampUtc || new Date().toISOString(),
        origin: origin || 'online_panel',
        fiscalName: actor.actorName,
        deviceId: actor.deviceId,
        evidenceType: evidenceType || 'cartao_passaporte',
        evidenceNote: evidenceNote || '',
      });

      if (result.status === 'conflict') {
        throw new HttpError(409, result.message);
      }

      saveStore(store);
      res.status(result.status === 'created' ? 201 : 200).json(result);
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao registrar passagem.' });
    }
  });

  // POST /api/events/:id/passages/sync-batch (RF-023 Offline Idempotent Sync)
  app.post('/api/events/:id/passages/sync-batch', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);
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

      if (!Array.isArray(items)) throw new HttpError(400, 'Lista de sincronização inválida.');

      const outcomes = items.map((item) => {
        const outcome = processSinglePassage({
          event,
          controlId: item.controlId,
          riderId: item.riderId,
          idempotencyKey: item.idempotencyKey,
          deviceTimestampUtc: item.deviceTimestampUtc,
          origin: 'mobile_offline_sync',
          fiscalName: item.fiscalName || actor.actorName,
          deviceId: item.deviceId || actor.deviceId,
          evidenceType: item.evidenceType,
          evidenceNote: item.evidenceNote,
        });
        return {
          idempotencyKey: item.idempotencyKey,
          ...outcome,
        };
      });

      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'OFFLINE_BATCH_SYNCED',
        entityType: 'event',
        entityId: event.id,
        deviceId: actor.deviceId,
        reason: `Sincronização em lote de ${items.length} registro(s) offline`,
        afterSummary: outcomes.map((o) => `${o.idempotencyKey.slice(0, 8)}:${o.status}`).join(', '),
      });

      saveStore(store);
      res.json({ outcomes });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao sincronizar lote offline.' });
    }
  });

  // POST /api/events/:id/incidents (RF-016)
  app.post('/api/events/:id/incidents', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);
      const { riderId, controlId, severity, description, evidenceNote } = req.body as {
        riderId: string;
        controlId?: string;
        severity: 'observacao' | 'infracao' | 'seguranca';
        description: string;
        evidenceNote?: string;
      };

      if (!description) throw new HttpError(400, 'Descrição da ocorrência é obrigatória.');

      const incident = {
        id: uid('inc'),
        eventId: event.id,
        tenantId: event.tenantId,
        riderId,
        controlId,
        severity: severity || 'observacao',
        description: description.trim(),
        evidenceNote: evidenceNote?.trim() || '',
        recordedBy: actor.actorName,
        recordedAtUtc: new Date().toISOString(),
      };
      store.incidents.unshift(incident);
      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'INCIDENT_RECORDED',
        entityType: 'incident',
        entityId: incident.id,
        deviceId: actor.deviceId,
        reason: description.trim(),
      });
      saveStore(store);
      res.status(201).json({ incident });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao registrar ocorrência.' });
    }
  });

  // POST /api/events/:id/abandonments (RF-015)
  app.post('/api/events/:id/abandonments', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);
      const { riderId, locationLabel, reason } = req.body as {
        riderId: string;
        locationLabel: string;
        reason: string;
      };

      if (!riderId || !reason) throw new HttpError(400, 'Ciclista e motivo do abandono são obrigatórios.');

      const abandonment = {
        id: uid('abn'),
        eventId: event.id,
        tenantId: event.tenantId,
        riderId,
        locationLabel: locationLabel?.trim() || 'Em rota',
        reason: reason.trim(),
        recordedBy: actor.actorName,
        recordedAtUtc: new Date().toISOString(),
      };
      store.abandonments.unshift(abandonment);

      // Update result if exists
      const resRow = store.results.find((r) => r.eventId === event.id && r.riderId === riderId);
      if (resRow) {
        resRow.internalStatus = 'dnf';
      }

      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'ABANDONMENT_RECORDED',
        entityType: 'abandonment',
        entityId: abandonment.id,
        deviceId: actor.deviceId,
        reason: reason.trim(),
      });
      saveStore(store);
      res.status(201).json({ abandonment });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao registrar abandono.' });
    }
  });

  // POST /api/events/:id/results/recalculate (RF-018, RN-006)
  app.post('/api/events/:id/results/recalculate', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);

      const rule = store.ruleVersions.find((r) => r.id === event.ruleVersionId);
      const maxAllowedMinutes =
        event.context === 'brm'
          ? getBrmMaxMinutes(event.nominalDistanceKm, rule)
          : Math.max(360, Math.round((event.nominalDistanceKm / 12) * 60));

      const eventControls = store.controls
        .filter((c) => c.eventId === event.id)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      const finishControl = eventControls.find((c) => c.type === 'chegada');

      const eventRegs = store.registrations.filter(
        (r) => r.eventId === event.id && r.status !== 'cancelled' && r.status !== 'waitlist',
      );

      const recalculated: ResultCalculation[] = eventRegs.map((reg) => {
        const rider = store.riders.find((rd) => rd.id === reg.riderId);
        const existingRes = store.results.find(
          (r) => r.eventId === event.id && r.riderId === reg.riderId,
        );

        const riderPassages = store.passages.filter(
          (p) => p.eventId === event.id && p.riderId === reg.riderId,
        );
        const startRec = store.starts.find(
          (s) => s.eventId === event.id && s.registrationId === reg.id,
        );
        const abandonment = store.abandonments.find(
          (a) => a.eventId === event.id && a.riderId === reg.riderId,
        );

        const passedControlIds = new Set(riderPassages.map((p) => p.controlId));
        const missingControlNames = eventControls
          .filter((c) => !passedControlIds.has(c.id))
          .map((c) => c.name);

        const anomalies = Array.from(new Set(riderPassages.flatMap((p) => p.anomalyFlags)));
        const finishPassage = finishControl
          ? riderPassages
              .filter((p) => p.controlId === finishControl.id)
              .sort((a, b) => a.deviceTimestampUtc.localeCompare(b.deviceTimestampUtc))[0]
          : undefined;

        const startTimeUtc = startRec?.officialStartUtc ?? null;
        const finishTimeUtc = finishPassage?.deviceTimestampUtc ?? null;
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

        let internalStatus: InternalResultStatus = existingRes?.internalStatus ?? 'pending';
        if (abandonment) {
          internalStatus = 'dnf';
        } else if (existingRes?.internalStatus === 'approved_by_organizer' || existingRes?.internalStatus === 'rectified' || existingRes?.internalStatus === 'dsq') {
          internalStatus = existingRes.internalStatus;
        } else {
          internalStatus = 'pending';
        }

        return {
          id: existingRes?.id ?? uid('res'),
          eventId: event.id,
          tenantId: event.tenantId,
          riderId: reg.riderId,
          bibNumber: reg.bibNumber,
          riderName: rider?.fullName ?? 'Ciclista',
          category: reg.category,
          startTimeUtc,
          finishTimeUtc,
          elapsedMinutes,
          maxAllowedMinutes,
          controlsPassedCount: passedControlIds.size,
          totalRequiredControlsCount: eventControls.length,
          missingControlNames,
          anomalies,
          internalStatus,
          homologationStatus:
            event.context === 'amateur'
              ? 'not_applicable'
              : existingRes?.homologationStatus ?? 'not_submitted',
          officialHomologationNumber: existingRes?.officialHomologationNumber ?? null,
          homologationSourceEntity: existingRes?.homologationSourceEntity ?? null,
          homologationConfirmedAt: existingRes?.homologationConfirmedAt ?? null,
          lastCalculatedUtc: new Date().toISOString(),
        };
      });

      store.results = [
        ...store.results.filter((r) => r.eventId !== event.id),
        ...recalculated,
      ];
      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'RESULTS_RECALCULATED',
        entityType: 'event',
        entityId: event.id,
        deviceId: actor.deviceId,
        reason: 'Recálculo preliminar de tempos e conferência de controles',
        afterSummary: `${recalculated.length} resultado(s) atualizado(s)`,
      });
      saveStore(store);

      res.json({ results: recalculated });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao recalcular resultados.' });
    }
  });

  // POST /api/events/:id/results/:riderId/review (RF-019, RN-008, RN-015)
  app.post('/api/events/:id/results/:riderId/review', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);
      const { newStatus, justification, rectifiedFinishUtc } = req.body as {
        newStatus: InternalResultStatus;
        justification: string;
        rectifiedFinishUtc?: string;
      };

      if (!justification || justification.trim().length < 5) {
        throw new HttpError(400, 'RN-008: Toda revisão ou retificação exige justificativa auditada.');
      }

      const resRow = store.results.find(
        (r) => r.eventId === event.id && r.riderId === req.params.riderId,
      );
      if (!resRow) throw new HttpError(404, 'Resultado não encontrado para este ciclista.');

      const previousStatus = resRow.internalStatus;
      resRow.internalStatus = newStatus;

      // RN-015: Never delete original passage; if rectifiedFinishUtc is provided, append a new rectification passage!
      if (rectifiedFinishUtc) {
        const finishCtrl = store.controls.find((c) => c.eventId === event.id && c.type === 'chegada');
        if (finishCtrl) {
          const prevFinish = store.passages.find(
            (p) => p.eventId === event.id && p.riderId === resRow.riderId && p.controlId === finishCtrl.id,
          );
          store.passages.push({
            id: uid('pas'),
            idempotencyKey: uid('rect'),
            eventId: event.id,
            tenantId: event.tenantId,
            controlId: finishCtrl.id,
            riderId: resRow.riderId,
            bibNumber: resRow.bibNumber,
            deviceTimestampUtc: rectifiedFinishUtc,
            serverReceivedUtc: new Date().toISOString(),
            eventTimezone: event.timezone,
            origin: 'manual_rectification',
            fiscalName: actor.actorName,
            deviceId: actor.deviceId,
            evidenceType: 'cartao_passaporte',
            evidenceNote: `Retificação auditada: ${justification.trim()}`,
            anomalyFlags: [],
            supersedesPassageId: prevFinish?.id,
          });
          resRow.finishTimeUtc = rectifiedFinishUtc;
          if (resRow.startTimeUtc) {
            resRow.elapsedMinutes = Math.max(
              1,
              Math.round(
                (new Date(rectifiedFinishUtc).getTime() - new Date(resRow.startTimeUtc).getTime()) /
                  60_000,
              ),
            );
          }
        }
      }

      const revision = {
        id: uid('rev'),
        eventId: event.id,
        riderId: resRow.riderId,
        previousStatus,
        newStatus,
        justification: justification.trim(),
        revisedBy: actor.actorName,
        revisedAtUtc: new Date().toISOString(),
      };
      store.resultRevisions.unshift(revision);

      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'RESULT_REVIEWED',
        entityType: 'result_calculation',
        entityId: resRow.id,
        deviceId: actor.deviceId,
        reason: justification.trim(),
        beforeSummary: `status=${previousStatus}`,
        afterSummary: `status=${newStatus}`,
      });
      saveStore(store);

      res.json({ result: resRow, revision });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao revisar resultado.' });
    }
  });

  // POST /api/events/:id/homologation/export (RF-020, RN-002, RN-009)
  app.post('/api/events/:id/homologation/export', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);

      // RN-009: Amateur events never generate BRM homologation
      if (event.context !== 'brm') {
        throw new HttpError(400, 'RN-009: Provas amadoras não geram planilha de homologação BRM.');
      }

      const tenant = store.tenants.find((t) => t.id === event.tenantId);
      const approved = store.results.filter(
        (r) =>
          r.eventId === event.id &&
          (r.internalStatus === 'approved_by_organizer' || r.internalStatus === 'rectified'),
      );

      if (approved.length === 0) {
        throw new HttpError(
          400,
          'Não há resultados validados pelo organizador para exportar. Revise e aprove os resultados primeiro.',
        );
      }

      const lines = [
        'ACP_CLUB;EVENT_REF;MODALITY;EVENT_DATE;BIB;RIDER_NAME;BIRTH_DATE;ELAPSED_TIME;INTERNAL_STATUS;OFFICIAL_HOMOLOGATION_NUMBER',
        ...approved.map((r) => {
          const rider = store.riders.find((rd) => rd.id === r.riderId);
          return [
            tenant?.acpCode || 'SEM_ACP',
            event.sanctionReference,
            event.modality,
            event.dateLocal,
            r.bibNumber,
            r.riderName,
            rider?.birthDate || '',
            formatMinutesToDuration(r.elapsedMinutes),
            r.internalStatus,
            r.officialHomologationNumber || 'PENDENTE_ENTIDADE',
          ].join(';');
        }),
      ];

      // RN-002 & RN-007: Mark as 'submitted' only, NEVER invent ACP numbers!
      for (const r of approved) {
        if (r.homologationStatus === 'not_submitted') {
          r.homologationStatus = 'submitted';
        }
      }

      const submission = {
        id: uid('hom'),
        eventId: event.id,
        tenantId: event.tenantId,
        ruleVersionId: event.ruleVersionId,
        layoutVersion: 'ACP-RB-CSV-2027',
        exportedBy: actor.actorName,
        exportedAtUtc: new Date().toISOString(),
        riderCount: approved.length,
        status: 'submitted' as const,
        externalReferenceCode: null,
        notes: 'Arquivo gerado para submissão à Randonneurs Brasil / ACP. Aguardando retorno oficial.',
        csvPayload: lines.join('\n'),
      };

      store.homologations.unshift({ ...submission, status: 'exported' });
      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'HOMOLOGATION_EXPORTED',
        entityType: 'homologation_submission',
        entityId: submission.id,
        deviceId: actor.deviceId,
        reason: `Exportação oficial para ${approved.length} ciclista(s) sem declaração automática de homologação`,
      });
      saveStore(store);

      res.status(201).json({ submission: { ...submission, status: 'exported' } });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao gerar arquivo de homologação.' });
    }
  });

  // POST /api/events/:id/homologation/confirm (RN-007: Only verifiable external confirmation marks homologated)
  app.post('/api/events/:id/homologation/confirm', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const event = assertEventTenantAccess(req.params.id, actor.tenantId, actor.actorRole);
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

      const submission = store.homologations.find((h) => h.id === submissionId && h.eventId === event.id);
      if (!submission) throw new HttpError(404, 'Lote de submissão não encontrado.');

      submission.status = 'confirmed';
      submission.externalReferenceCode = externalReferenceCode.trim();
      submission.notes = `Confirmado externamente por ${sourceEntity || 'ACP / Randonneurs Brasil'}`;

      const eligibleResults = store.results.filter(
        (r) =>
          r.eventId === event.id &&
          (r.internalStatus === 'approved_by_organizer' || r.internalStatus === 'rectified'),
      );

      eligibleResults.forEach((r, idx) => {
        r.homologationStatus = 'homologated';
        r.officialHomologationNumber = `${numberPrefix.trim()}-${String(idx + 1).padStart(3, '0')}`;
        r.homologationSourceEntity = sourceEntity || 'ACP / Randonneurs Brasil';
        r.homologationConfirmedAt = new Date().toISOString();
      });

      appendAudit({
        tenantId: event.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'HOMOLOGATION_CONFIRMED_EXTERNAL',
        entityType: 'homologation_submission',
        entityId: submission.id,
        deviceId: actor.deviceId,
        reason: `Confirmação externa ${externalReferenceCode}`,
        afterSummary: `${eligibleResults.length} ciclista(s) homologado(s) oficialmente`,
      });
      saveStore(store);

      res.json({ submission, results: eligibleResults });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao confirmar homologação externa.' });
    }
  });

  // POST /api/rules (US-07: Publish new rule version without altering historical events)
  app.post('/api/rules', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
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

      const newRule = {
        id: uid('rule'),
        authorityName: authorityName || 'ACP',
        scope: scope || 'BRM',
        versionLabel: versionLabel.trim(),
        language: 'pt-BR',
        publishedAt: new Date().toISOString(),
        effectiveFrom,
        effectiveUntil: null,
        sourceUrl: sourceUrl?.trim() || 'https://www.randonneursbrasil.org/regulamentos/',
        validationState: 'reviewed' as const,
        reviewedBy: actor.actorName,
        reviewedAt: new Date().toISOString(),
        parameters: {
          distancesKm: [200, 300, 400, 600, 1000],
          maxHoursByDistance: { '200': 13.5, '300': 20, '400': 27, '600': 40, '1000': 75 },
          minAgeYears: 18,
          startToleranceMinutes: 60,
          formulaNotes: formulaNotes?.trim() || 'Nova versão normativa publicada sem alterar eventos passados.',
        },
      };

      store.ruleVersions.unshift(newRule);
      appendAudit({
        tenantId: actor.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'RULE_VERSION_PUBLISHED',
        entityType: 'rule_version',
        entityId: newRule.id,
        deviceId: actor.deviceId,
        reason: 'Publicação de nova versão normativa preservando histórico imutável de eventos.',
        afterSummary: `${newRule.versionLabel} (${newRule.validationState})`,
      });
      saveStore(store);

      res.status(201).json({ ruleVersion: newRule });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao publicar versão de regra.' });
    }
  });

  // PATCH /api/riders/:id/consents (Section 12 LGPD consent management)
  app.patch('/api/riders/:id/consents', (req, res) => {
    try {
      const store = getStore();
      const actor = getActorContext(req);
      const rider = store.riders.find((r) => r.id === req.params.id);
      if (!rider) throw new HttpError(404, 'Ciclista não encontrado.');

      const { marketingOptIn, emergencyContactName, emergencyContactPhone } = req.body as {
        marketingOptIn?: boolean;
        emergencyContactName?: string;
        emergencyContactPhone?: string;
      };

      if (typeof marketingOptIn === 'boolean') rider.marketingOptIn = marketingOptIn;
      if (emergencyContactName) rider.emergencyContactName = emergencyContactName.trim();
      if (emergencyContactPhone) rider.emergencyContactPhone = emergencyContactPhone.trim();

      appendAudit({
        tenantId: actor.tenantId,
        actorName: actor.actorName,
        actorRole: actor.actorRole,
        action: 'LGPD_CONSENT_UPDATED',
        entityType: 'rider',
        entityId: rider.id,
        deviceId: actor.deviceId,
        reason: 'Atualização de preferências LGPD e contato de emergência pelo titular.',
      });
      saveStore(store);
      res.json({ rider });
    } catch (err) {
      if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
      else res.status(500).json({ error: 'Erro ao atualizar preferências LGPD.' });
    }
  });

  // GET /api/riders/:id/qualifications/:edition
  app.get('/api/riders/:id/qualifications/:edition', (req, res) => {
    const store = getStore();
    const rider = store.riders.find((r) => r.id === req.params.id);
    if (!rider) {
      res.status(404).json({ error: 'Ciclista não encontrado.' });
      return;
    }
    const editionParam = req.params.edition;
    const edition =
      editionParam === 'SR-2026' || editionParam === 'SR-2027' ? editionParam : 'PBP-2027';
    const evaluation = evaluateRiderQualification({
      rider,
      edition,
      events: store.events,
      results: store.results,
    });
    res.json({ qualification: evaluation });
  });

  // Vite middleware in development, static dist in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`RotaBrevet server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
