import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEventStartUtc,
  calculateControlWindows,
  getBrmMaxMinutes,
} from '../src/shared/brmRules.ts';
import { buildRouteEwkt, buildSyntheticGpx, parseGpxXml } from '../src/shared/gpxParser.ts';
import { evaluateRiderQualification } from '../src/shared/qualification.ts';
import type { CyclingEvent, ResultCalculation, RiderProfile } from '../src/shared/types.ts';

function makeRider(overrides: Partial<RiderProfile> = {}): RiderProfile {
  return {
    id: 'rider-1',
    fullName: 'Marina Almeida',
    email: 'marina@example.com',
    birthDate: '1991-04-18',
    cityState: 'Campinas / SP',
    clubAffiliation: 'Audax Planalto Paulista',
    emergencyContactName: 'Ricardo Almeida',
    emergencyContactPhone: '(19) 99104-2281',
    participationConsentAt: '2026-10-20T14:15:00Z',
    marketingOptIn: false,
    retentionPolicyUntil: '2031-10-20',
    ...overrides,
  };
}

function makeBrmEvent(
  id: string,
  distanceKm: number,
  dateLocal: string,
  context: 'brm' | 'amateur' = 'brm',
): CyclingEvent {
  return {
    id,
    tenantId: 'org-1',
    name: `${context === 'brm' ? 'BRM' : 'Amador'} ${distanceKm} km`,
    context,
    modality: context === 'brm' ? (`BRM ${distanceKm}` as CyclingEvent['modality']) : 'Gravel',
    nominalDistanceKm: distanceKm,
    dateLocal,
    startTimeLocal: '06:00',
    timezone: 'America/Sao_Paulo',
    capacity: 100,
    status: 'closed',
    ruleVersionId: 'rv-1',
    sanctionStatus: context === 'brm' ? 'verified_official' : 'amateur_local',
    sanctionEntity: 'ACP / RB',
    sanctionReference: `REF-${id}`,
    activeRouteVersionId: null,
    categories: ['BRM Único'],
    amateurFeeCents: 0,
    createdAtUtc: '2026-10-01T12:00:00Z',
  };
}

function makeResult(
  eventId: string,
  homologationStatus: ResultCalculation['homologationStatus'] = 'homologated',
  internalStatus: ResultCalculation['internalStatus'] = 'approved_by_organizer',
): ResultCalculation {
  return {
    id: `res-${eventId}`,
    eventId,
    tenantId: 'org-1',
    riderId: 'rider-1',
    bibNumber: '101',
    riderName: 'Marina Almeida',
    category: 'BRM Único',
    startTimeUtc: '2026-11-15T09:00:00Z',
    finishTimeUtc: '2026-11-15T20:00:00Z',
    elapsedMinutes: 660,
    maxAllowedMinutes: 810,
    controlsPassedCount: 4,
    totalRequiredControlsCount: 4,
    missingControlNames: [],
    anomalies: [],
    internalStatus,
    homologationStatus,
    officialHomologationNumber: homologationStatus === 'homologated' ? `ACP-${eventId}` : null,
    homologationSourceEntity: homologationStatus === 'homologated' ? 'ACP / RB' : null,
    homologationConfirmedAt: homologationStatus === 'homologated' ? '2026-11-25T12:00:00Z' : null,
    lastCalculatedUtc: '2026-11-16T10:00:00Z',
  };
}

test('brmRules: official ACP reference maximum times and UTC/IANA conversion', () => {
  assert.equal(getBrmMaxMinutes(200), 13 * 60 + 30);
  assert.equal(getBrmMaxMinutes(300), 20 * 60);
  assert.equal(getBrmMaxMinutes(400), 27 * 60);
  assert.equal(getBrmMaxMinutes(600), 40 * 60);
  assert.equal(getBrmMaxMinutes(1000), 75 * 60);

  // America/Sao_Paulo (-03:00): 06:00 local == 09:00Z
  assert.equal(
    buildEventStartUtc('2026-12-15', '06:00', 'America/Sao_Paulo'),
    '2026-12-15T09:00:00.000Z',
  );
  // America/Manaus (-04:00): 06:00 local == 10:00Z
  assert.equal(
    buildEventStartUtc('2026-12-15', '06:00', 'America/Manaus'),
    '2026-12-15T10:00:00.000Z',
  );

  const controls = calculateControlWindows({
    eventId: 'evt-200',
    startUtcIso: '2026-12-15T09:00:00.000Z',
    nominalDistanceKm: 200,
    context: 'brm',
    controls: [
      {
        name: 'Largada',
        locationLabel: 'Praça',
        cumulativeKm: 0,
        type: 'largada',
        isSecret: false,
        evidenceRequired: 'qr_digital',
        instructions: 'Start',
      },
      {
        name: 'PC1',
        locationLabel: 'Km 100',
        cumulativeKm: 100,
        type: 'controle_humano',
        isSecret: false,
        evidenceRequired: 'cartao_passaporte',
        instructions: 'Carimbo',
      },
      {
        name: 'Chegada',
        locationLabel: 'Praça',
        cumulativeKm: 200,
        type: 'chegada',
        isSecret: false,
        evidenceRequired: 'cartao_passaporte',
        instructions: 'Fim',
      },
    ],
  });

  assert.equal(controls.length, 3);
  assert.equal(controls[0].openTimeUtc, '2026-12-15T09:00:00.000Z');
  assert.equal(controls[0].closeTimeUtc, '2026-12-15T10:00:00.000Z');
  // 200km finish closes at +13h30 = 22:30Z
  assert.equal(controls[2].closeTimeUtc, '2026-12-15T22:30:00.000Z');
});

test('qualification: PBP-2027 enforces 4 distinct events, RN-011 upward substitution, RN-009 amateur exclusion, RN-016 age', () => {
  const adult = makeRider();
  const minor = makeRider({ birthDate: '2010-05-01' });

  const events = [
    makeBrmEvent('e200', 200, '2026-11-15'),
    makeBrmEvent('e300', 300, '2026-12-06'),
    makeBrmEvent('e600a', 600, '2027-02-14'),
    makeBrmEvent('e600b', 600, '2027-04-10'),
    makeBrmEvent('e-amateur', 400, '2027-03-01', 'amateur'),
  ];
  const results = [
    makeResult('e200', 'homologated'),
    makeResult('e300', 'homologated'),
    makeResult('e600a', 'homologated'),
    makeResult('e600b', 'homologated'),
    makeResult('e-amateur', 'homologated'),
  ];

  // Second 600km substitutes 400km bucket (RN-011); amateur 400km is ignored (RN-009)
  const evalAdult = evaluateRiderQualification({
    rider: adult,
    edition: 'PBP-2027',
    events,
    results,
  });
  assert.equal(evalAdult.state, 'Série completa');
  assert.equal(evalAdult.selectedItems.length, 4);
  const sub400 = evalAdult.selectedItems.find((i) => i.bucketKm === 400);
  assert.equal(sub400?.substitutedFromKm, 600);
  assert.notEqual(sub400?.eventId, 'e-amateur');

  // Pending homologation is distinguished from confirmed homologation (RN-007)
  const evalPending = evaluateRiderQualification({
    rider: adult,
    edition: 'PBP-2027',
    events,
    results: [
      makeResult('e200', 'homologated'),
      makeResult('e300', 'homologated'),
      makeResult('e600a', 'submitted'),
      makeResult('e600b', 'homologated'),
    ],
  });
  assert.equal(evalPending.state, 'Homologações pendentes');
  assert.equal(evalPending.pendingHomologationCount, 1);

  // Under 18 on 2027-08-22 is ineligible (RN-016)
  const evalMinor = evaluateRiderQualification({
    rider: minor,
    edition: 'PBP-2027',
    events,
    results,
  });
  assert.equal(evalMinor.eligibleAge, false);
  assert.equal(evalMinor.state, 'Não elegível');
});

test('qualification: respects dynamic editionConfig from database', () => {
  const rider = makeRider();
  const events = [
    makeBrmEvent('e200', 200, '2028-02-10'),
    makeBrmEvent('e300', 300, '2028-03-10'),
  ];
  const results = [makeResult('e200', 'homologated'), makeResult('e300', 'homologated')];

  const evalCustom = evaluateRiderQualification({
    rider,
    edition: 'SR-2028',
    events,
    results,
    editionConfig: {
      editionCode: 'SR-2028',
      scope: 'Super Randonneur',
      windowStart: '2028-01-01',
      windowEnd: '2028-12-31',
      referenceEventDate: '2028-12-31',
      requiredDistancesKm: [200, 300, 400, 600],
      minAgeYears: 18,
      allowUpwardSubstitution: true,
      requireDistinctEvents: true,
    },
  });
  assert.equal(evalCustom.state, 'Qualificação em andamento');
  assert.deepEqual(evalCustom.completedBuckets, [200, 300]);
  assert.deepEqual(evalCustom.missingBuckets, [400, 600]);
});

test('gpxParser: parses trkpt, rtept, duplicate detection, invalid GPX, and builds PostGIS EWKT', () => {
  const synthetic = buildSyntheticGpx({
    name: 'BRM 200 Teste',
    baseLat: -22.735,
    baseLon: -45.59,
    targetKm: 200,
  });
  const parsed = parseGpxXml(synthetic);
  assert.equal(parsed.valid, true);
  assert.ok(parsed.technicalDistanceKm > 150);
  assert.ok(parsed.trackPoints.length >= 40);
  const ewkt = buildRouteEwkt(parsed.trackPoints);
  assert.ok(ewkt.startsWith('SRID=4326;LINESTRING('));

  // Route with <rtept> and duplicate point
  const rteXml = `<?xml version="1.0" encoding="UTF-8"?>
  <gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
    <rte>
      <rtept lat="-23.55000" lon="-46.63000"><ele>760</ele></rtept>
      <rtept lat="-23.55000" lon="-46.63000"><ele>760</ele></rtept>
      <rtept lat="-23.56000" lon="-46.64000"><ele>800</ele></rtept>
    </rte>
  </gpx>`;
  const parsedRte = parseGpxXml(rteXml);
  assert.equal(parsedRte.valid, true);
  assert.equal(parsedRte.pointCount, 3);
  assert.equal(parsedRte.duplicatePointsDetected, 1);
  assert.equal(parsedRte.elevationGainM, 40);

  // Invalid XML / missing <gpx>
  assert.equal(parseGpxXml('<not-gpx />').valid, false);
  assert.equal(parseGpxXml('').valid, false);
});
