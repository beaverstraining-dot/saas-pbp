import { calculateAgeAtDate } from './brmRules.ts';
import type {
  CyclingEvent,
  QualificationEvaluation,
  QualificationItem,
  ResultCalculation,
  RiderProfile,
} from './types.ts';

const REQUIRED_BUCKETS: Array<200 | 300 | 400 | 600> = [200, 300, 400, 600];

/**
 * Evaluates PBP 2027 (or Super Randonneur) qualification according to Section 6.3 and 6.4.
 * Strictly separates operational/validated results from externally confirmed homologations (RN-007, RN-011).
 */
export function evaluateRiderQualification(params: {
  rider: RiderProfile;
  edition: 'PBP-2027' | 'SR-2026' | 'SR-2027';
  events: CyclingEvent[];
  results: ResultCalculation[];
}): QualificationEvaluation {
  const isPbp = params.edition === 'PBP-2027';
  const windowStart = isPbp
    ? '2026-11-01'
    : params.edition === 'SR-2026'
      ? '2026-01-01'
      : '2027-01-01';
  const windowEnd = isPbp
    ? '2027-06-30'
    : params.edition === 'SR-2026'
      ? '2026-12-31'
      : '2027-12-31';

  const targetAgeCheckDate = isPbp ? '2027-08-22' : windowEnd;
  const ageAtTargetDate = calculateAgeAtDate(params.rider.birthDate, targetAgeCheckDate);
  const eligibleAge = !isPbp || ageAtTargetDate >= 18;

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
  const bucketsTopDown: Array<200 | 300 | 400 | 600> = [600, 400, 300, 200];

  // Pass 1: exact distance match
  for (const bucket of bucketsTopDown) {
    const exact = candidateResults.find(
      (c) => !usedEventIds.has(c.event.id) && c.event.nominalDistanceKm === bucket,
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
  for (const bucket of bucketsTopDown) {
    if (selectedByBucket.has(bucket)) continue;
    const sub = candidateResults.find(
      (c) => !usedEventIds.has(c.event.id) && c.event.nominalDistanceKm > bucket,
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

  const selectedItems = REQUIRED_BUCKETS.map((b) => selectedByBucket.get(b)).filter(
    (item): item is QualificationItem => Boolean(item),
  );
  const completedBuckets = selectedItems.map((i) => i.bucketKm);
  const missingBuckets = REQUIRED_BUCKETS.filter((b) => !selectedByBucket.has(b));
  const homologatedItems = selectedItems.filter((i) => i.homologationStatus === 'homologated');
  const pendingItems = selectedItems.filter((i) => i.homologationStatus !== 'homologated');

  let state: QualificationEvaluation['state'] = 'Sem histórico elegível';
  let justification = '';

  if (!eligibleAge) {
    state = 'Não elegível';
    justification = `Ciclista com ${ageAtTargetDate} anos na data de referência (${targetAgeCheckDate}); o regulamento PBP exige idade mínima de 18 anos.`;
  } else if (selectedItems.length === 0) {
    state = 'Sem histórico elegível';
    justification = `Nenhum brevet BRM válido encontrado na janela ${windowStart} a ${windowEnd}.`;
  } else if (selectedItems.length === 4) {
    if (pendingItems.length === 0) {
      state = 'Série completa';
      justification = buildSelectionJustification(selectedItems, true);
    } else {
      state = 'Homologações pendentes';
      justification = `${buildSelectionJustification(selectedItems, false)} Faltam ${pendingItems.length} confirmação(ões) oficial(is) externa(s) da ACP/Randonneurs Brasil.`;
    }
  } else if (isPbp && selectedItems.length === 3) {
    if (homologatedItems.length === 3) {
      state = 'Pode iniciar inscrição';
      justification = `3 de 4 brevets homologados (${completedBuckets.join(', ')} km). Atende ao marco mínimo para pré-inscrição PBP; falta concluir e homologar ${missingBuckets[0]} km.`;
    } else {
      state = 'Aguardando 4º brevet';
      justification = `3 brevets registrados na janela (${completedBuckets.join(', ')} km), sendo ${pendingItems.length} ainda pendente(s) de homologação oficial. Falta ${missingBuckets[0]} km.`;
    }
  } else {
    state = 'Qualificação em andamento';
    justification = `${selectedItems.length} de 4 distâncias preenchidas (${completedBuckets.join(', ')} km). Faltam: ${missingBuckets.map((b) => `${b} km`).join(', ')}.`;
  }

  return {
    edition: params.edition,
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
