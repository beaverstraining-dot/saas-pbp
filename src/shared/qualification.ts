import { calculateAgeAtDate } from './brmRules.ts';
import type {
  CyclingEvent,
  QualificationEvaluation,
  QualificationItem,
  ResultCalculation,
  RiderProfile,
} from './types.ts';

export interface QualificationEditionConfig {
  editionCode: string;
  scope: 'PBP' | 'Super Randonneur' | 'Outro';
  windowStart: string;
  windowEnd: string;
  referenceEventDate: string;
  requiredDistancesKm?: Array<200 | 300 | 400 | 600>;
  minAgeYears?: number;
  allowUpwardSubstitution?: boolean;
  requireDistinctEvents?: boolean;
  preRegistrationMinCompleted?: number;
  requireExternalHomologation?: boolean;
}

const DEFAULT_REQUIRED_BUCKETS: Array<200 | 300 | 400 | 600> = [200, 300, 400, 600];

function resolveDefaultConfig(edition: string): QualificationEditionConfig {
  if (edition === 'SR-2026') {
    return {
      editionCode: 'SR-2026',
      scope: 'Super Randonneur',
      windowStart: '2026-01-01',
      windowEnd: '2026-12-31',
      referenceEventDate: '2026-12-31',
      requiredDistancesKm: [200, 300, 400, 600],
      minAgeYears: 18,
      allowUpwardSubstitution: true,
      requireDistinctEvents: true,
      preRegistrationMinCompleted: 0,
      requireExternalHomologation: true,
    };
  }
  if (edition === 'SR-2027') {
    return {
      editionCode: 'SR-2027',
      scope: 'Super Randonneur',
      windowStart: '2027-01-01',
      windowEnd: '2027-12-31',
      referenceEventDate: '2027-12-31',
      requiredDistancesKm: [200, 300, 400, 600],
      minAgeYears: 18,
      allowUpwardSubstitution: true,
      requireDistinctEvents: true,
      preRegistrationMinCompleted: 0,
      requireExternalHomologation: true,
    };
  }
  return {
    editionCode: edition || 'PBP-2027',
    scope: 'PBP',
    windowStart: '2026-11-01',
    windowEnd: '2027-06-30',
    referenceEventDate: '2027-08-22',
    requiredDistancesKm: [200, 300, 400, 600],
    minAgeYears: 18,
    allowUpwardSubstitution: true,
    requireDistinctEvents: true,
    preRegistrationMinCompleted: 3,
    requireExternalHomologation: true,
  };
}

/**
 * Evaluates PBP / Super Randonneur qualification using database-configured edition rules
 * (or regulatory reference defaults when editionConfig is omitted).
 * Strictly separates operational/validated results from externally confirmed homologations (RN-007, RN-011).
 */
export function evaluateRiderQualification(params: {
  rider: RiderProfile;
  edition: 'PBP-2027' | 'SR-2026' | 'SR-2027' | (string & {});
  events: CyclingEvent[];
  results: ResultCalculation[];
  editionConfig?: QualificationEditionConfig;
}): QualificationEvaluation {
  const cfg = params.editionConfig ?? resolveDefaultConfig(params.edition);
  const isPbp = cfg.scope === 'PBP';
  const windowStart = cfg.windowStart;
  const windowEnd = cfg.windowEnd;
  const targetAgeCheckDate = cfg.referenceEventDate || windowEnd;
  const minAgeYears = cfg.minAgeYears ?? (isPbp ? 18 : 0);
  const allowUpwardSub = cfg.allowUpwardSubstitution ?? true;
  const requireDistinct = cfg.requireDistinctEvents ?? true;
  const preRegMin = cfg.preRegistrationMinCompleted ?? (isPbp ? 3 : 0);
  const requiredBuckets = cfg.requiredDistancesKm?.length
    ? cfg.requiredDistancesKm
    : DEFAULT_REQUIRED_BUCKETS;

  const ageAtTargetDate = calculateAgeAtDate(params.rider.birthDate, targetAgeCheckDate);
  const eligibleAge = minAgeYears <= 0 || ageAtTargetDate >= minAgeYears;

  // Only BRM (or RM 1200+ if present) events within the edition date window count.
  // Amateur events NEVER qualify (RN-009).
  const eventMap = new Map(params.events.map((e) => [e.id, e]));

  const candidateResults = params.results
    .filter((r) => r.riderId === params.rider.id)
    .map((r) => ({ result: r, event: eventMap.get(r.eventId) }))
    .filter((pair): pair is { result: ResultCalculation; event: CyclingEvent } => {
      if (!pair.event) return false;
      if (pair.event.context !== 'brm') return false; // RN-009
      if (pair.event.dateLocal < windowStart || pair.event.dateLocal > windowEnd) return false;
      if (pair.result.internalStatus === 'dnf' || pair.result.internalStatus === 'dsq') return false;
      if (pair.result.homologationStatus === 'rejected') return false;
      return true;
    })
    // Prioritize officially homologated brevets first, then lowest distance >= bucket (preserve distinct events)
    .sort((a, b) => {
      const aHom = a.result.homologationStatus === 'homologated' ? 0 : 1;
      const bHom = b.result.homologationStatus === 'homologated' ? 0 : 1;
      if (aHom !== bHom) return aHom - bHom;
      return a.event.nominalDistanceKm - b.event.nominalDistanceKm;
    });

  // Match 600 -> 400 -> 300 -> 200 greedily from highest bucket down so upward substitution (RN-011)
  // prefers exact matches before consuming a higher distance brevet for a lower bucket.
  const usedEventIds = new Set<string>();
  const selectedByBucket = new Map<200 | 300 | 400 | 600, QualificationItem>();
  const bucketsTopDown = [...requiredBuckets].sort((a, b) => b - a);

  // Pass 1: exact distance match
  for (const bucket of bucketsTopDown) {
    const exact = candidateResults.find(
      (c) => (!requireDistinct || !usedEventIds.has(c.event.id)) && c.event.nominalDistanceKm === bucket,
    );
    if (exact) {
      usedEventIds.add(exact.event.id);
      selectedByBucket.set(bucket, {
        eventId: exact.event.id,
        eventName: exact.event.name,
        dateLocal: exact.event.dateLocal,
        distanceKm: exact.event.nominalDistanceKm,
        bucketKm: bucket,
        internalStatus: exact.result.internalStatus,
        homologationStatus: exact.result.homologationStatus,
        officialHomologationNumber: exact.result.officialHomologationNumber,
        sourceEntity: exact.result.homologationSourceEntity,
      });
    }
  }

  // Pass 2: upward substitution (RN-011: superior distance substitutes inferior, distinct events)
  if (allowUpwardSub) {
    for (const bucket of bucketsTopDown) {
      if (selectedByBucket.has(bucket)) continue;
      const sub = candidateResults.find(
        (c) => (!requireDistinct || !usedEventIds.has(c.event.id)) && c.event.nominalDistanceKm > bucket,
      );
      if (sub) {
        usedEventIds.add(sub.event.id);
        selectedByBucket.set(bucket, {
          eventId: sub.event.id,
          eventName: sub.event.name,
          dateLocal: sub.event.dateLocal,
          distanceKm: sub.event.nominalDistanceKm,
          bucketKm: bucket,
          substitutedFromKm: sub.event.nominalDistanceKm,
          internalStatus: sub.result.internalStatus,
          homologationStatus: sub.result.homologationStatus,
          officialHomologationNumber: sub.result.officialHomologationNumber,
          sourceEntity: sub.result.homologationSourceEntity,
        });
      }
    }
  }

  const selectedItems = requiredBuckets
    .map((b) => selectedByBucket.get(b))
    .filter((item): item is QualificationItem => Boolean(item));
  const completedBuckets = selectedItems.map((i) => i.bucketKm);
  const missingBuckets = requiredBuckets.filter((b) => !selectedByBucket.has(b));
  const homologatedItems = selectedItems.filter((i) => i.homologationStatus === 'homologated');
  const pendingItems = selectedItems.filter((i) => i.homologationStatus !== 'homologated');

  let state: QualificationEvaluation['state'] = 'Sem histórico elegível';
  let justification = '';

  if (!eligibleAge) {
    state = 'Não elegível';
    justification = `Ciclista com ${ageAtTargetDate} anos na data de referência (${targetAgeCheckDate}); o regulamento exige idade mínima de ${minAgeYears} anos.`;
  } else if (selectedItems.length === 0) {
    state = 'Sem histórico elegível';
    justification = `Nenhum brevet BRM válido encontrado na janela ${windowStart} a ${windowEnd}.`;
  } else if (selectedItems.length === requiredBuckets.length) {
    if (pendingItems.length === 0 || cfg.requireExternalHomologation === false) {
      state = 'Série completa';
      justification = buildSelectionJustification(selectedItems, true);
    } else {
      state = 'Homologações pendentes';
      justification = `${buildSelectionJustification(selectedItems, false)} Faltam ${pendingItems.length} confirmação(ões) oficial(is) externa(s) da ACP/Randonneurs Brasil.`;
    }
  } else if (isPbp && preRegMin > 0 && selectedItems.length === preRegMin) {
    if (homologatedItems.length === preRegMin) {
      state = 'Pode iniciar inscrição';
      justification = `${preRegMin} de ${requiredBuckets.length} brevets homologados (${completedBuckets.join(', ')} km). Atende ao marco mínimo para pré-inscrição PBP; falta concluir e homologar ${missingBuckets[0]} km.`;
    } else {
      state = 'Aguardando 4º brevet';
      justification = `${preRegMin} brevets registrados na janela (${completedBuckets.join(', ')} km), sendo ${pendingItems.length} ainda pendente(s) de homologação oficial. Falta ${missingBuckets[0]} km.`;
    }
  } else {
    state = 'Qualificação em andamento';
    justification = `${selectedItems.length} de ${requiredBuckets.length} distâncias preenchidas (${completedBuckets.join(', ')} km). Faltam: ${missingBuckets.map((b) => `${b} km`).join(', ')}.`;
  }

  return {
    edition: params.edition as QualificationEvaluation['edition'],
    riderId: params.rider.id,
    riderName: params.rider.fullName,
    ageAtTargetDate,
    eligibleAge,
    windowStart,
    windowEnd,
    state,
    completedBuckets,
    missingBuckets,
    selectedItems,
    pendingHomologationCount: pendingItems.length,
    justification,
  };
}

function buildSelectionJustification(items: QualificationItem[], allHomologated: boolean): string {
  const subs = items.filter((i) => i.substitutedFromKm);
  const base = allHomologated
    ? 'Quatro brevets distintos e oficialmente homologados na janela normativa.'
    : 'Quatro brevets distintos registrados na janela normativa.';
  if (subs.length === 0) return base;
  const subText = subs
    .map((s) => `BRM ${s.substitutedFromKm} km substituindo faixa ${s.bucketKm} km (${s.eventName})`)
    .join('; ');
  return `${base} Substituições aplicadas conforme regulamento: ${subText}.`;
}
