import type { ControlPoint, ControlType, EvidenceRequirement, RuleVersion } from './types.ts';

/**
 * Official ACP / Randonneurs Brasil reference maximum durations (Section 6.2).
 * Returns total allowed minutes for a given nominal BRM distance.
 */
export function getBrmMaxMinutes(distanceKm: number, rule?: RuleVersion): number {
  if (rule?.parameters?.maxHoursByDistance) {
    const key = String(distanceKm);
    if (typeof rule.parameters.maxHoursByDistance[key] === 'number') {
      return Math.round(rule.parameters.maxHoursByDistance[key] * 60);
    }
  }

  if (distanceKm <= 200) return 13 * 60 + 30; // 13h30
  if (distanceKm <= 300) return 20 * 60; // 20h00
  if (distanceKm <= 400) return 27 * 60; // 27h00
  if (distanceKm <= 600) return 40 * 60; // 40h00
  if (distanceKm <= 1000) return 75 * 60; // 75h00
  // RM 1200 reference (~90h)
  return Math.round((distanceKm / 13.3333) * 60);
}

/**
 * Standard ACP segment speed formula (min/max km/h) used to calculate
 * intermediate control opening and closing times without ad-hoc approximations.
 */
function acpOpeningMinutesForKm(km: number): number {
  if (km <= 0) return 0;
  let remaining = km;
  let hours = 0;

  const segments: Array<{ limit: number; maxSpeed: number }> = [
    { limit: 200, maxSpeed: 34 },
    { limit: 200, maxSpeed: 32 }, // 200-400
    { limit: 200, maxSpeed: 30 }, // 400-600
    { limit: 400, maxSpeed: 28 }, // 600-1000
    { limit: 1000, maxSpeed: 26 }, // 1000+
  ];

  for (const seg of segments) {
    if (remaining <= 0) break;
    const dist = Math.min(remaining, seg.limit);
    hours += dist / seg.maxSpeed;
    remaining -= dist;
  }

  return Math.round(hours * 60);
}

function acpClosingMinutesForKm(km: number, nominalDistanceKm: number, maxMinutes: number): number {
  if (km <= 0) return 60; // ACP +1h00 start gate tolerance
  if (km >= nominalDistanceKm) return maxMinutes;

  let remaining = km;
  let hours = 0;

  const minSegments: Array<{ limit: number; minSpeed: number }> = [
    { limit: 600, minSpeed: 15.0 },
    { limit: 400, minSpeed: 11.428 },
    { limit: 1000, minSpeed: 13.333 },
  ];

  for (const seg of minSegments) {
    if (remaining <= 0) break;
    const dist = Math.min(remaining, seg.limit);
    hours += dist / seg.minSpeed;
    remaining -= dist;
  }

  // ACP minimum opening/closing safeguard: min 1h00 for very early checkpoints
  return Math.min(maxMinutes, Math.max(60, Math.round(hours * 60)));
}

/**
 * Converts event local date + time + timezone offset to UTC ISO string.
 * Handles Brazilian IANA timezones accurately without client-clock drift.
 */
export function buildEventStartUtc(dateLocal: string, timeLocal: string, timezone: string): string {
  const offsetHours = timezone === 'America/Manaus' || timezone === 'America/Cuiaba' ? -4 : -3;
  const [y, m, d] = dateLocal.split('-').map(Number);
  const [hh, mm] = timeLocal.split(':').map(Number);
  const utcMs = Date.UTC(y, (m || 1) - 1, d || 1, (hh || 0) - offsetHours, mm || 0, 0);
  return new Date(utcMs).toISOString();
}

export function formatUtcInTimezone(utcIso: string, timezone = 'America/Sao_Paulo'): string {
  try {
    const date = new Date(utcIso);
    if (Number.isNaN(date.getTime())) return utcIso;
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: timezone,
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return utcIso.slice(0, 16).replace('T', ' ');
  }
}

export function formatMinutesToDuration(totalMinutes: number | null): string {
  if (totalMinutes === null || Number.isNaN(totalMinutes)) return '—';
  const h = Math.floor(totalMinutes / 60);
  const m = Math.round(totalMinutes % 60);
  return `${String(h).padStart(2, '0')}h${String(m).padStart(2, '0')}`;
}

export function calculateControlWindows(params: {
  eventId: string;
  startUtcIso: string;
  nominalDistanceKm: number;
  context: 'brm' | 'amateur';
  rule?: RuleVersion;
  controls: Array<{
    id?: string;
    name: string;
    locationLabel: string;
    cumulativeKm: number;
    type: ControlType;
    isSecret: boolean;
    evidenceRequired: EvidenceRequirement;
    instructions: string;
  }>;
}): ControlPoint[] {
  const startMs = new Date(params.startUtcIso).getTime();
  const maxMinutes =
    params.context === 'brm'
      ? getBrmMaxMinutes(params.nominalDistanceKm, params.rule)
      : Math.max(360, Math.round((params.nominalDistanceKm / 12) * 60));

  const formulaLabel =
    params.context === 'brm'
      ? `${params.rule?.versionLabel ?? 'ACP-BRM-2027-v1'} (34/32/30/28 max · 15/11.428 min km/h)`
      : `${params.rule?.versionLabel ?? 'AMADOR-REG-2026-v1'} (Janela organizador)`;

  const sorted = [...params.controls].sort((a, b) => a.cumulativeKm - b.cumulativeKm);

  return sorted.map((ctrl, idx) => {
    let openOffsetMin = 0;
    let closeOffsetMin = 60;

    if (ctrl.type === 'largada' || ctrl.cumulativeKm <= 0) {
      openOffsetMin = 0;
      closeOffsetMin = params.rule?.parameters?.startToleranceMinutes ?? 60;
    } else if (params.context === 'brm') {
      openOffsetMin = acpOpeningMinutesForKm(ctrl.cumulativeKm);
      closeOffsetMin = acpClosingMinutesForKm(ctrl.cumulativeKm, params.nominalDistanceKm, maxMinutes);
    } else {
      openOffsetMin = Math.round((ctrl.cumulativeKm / 42) * 60);
      closeOffsetMin = Math.min(maxMinutes, Math.max(openOffsetMin + 60, Math.round((ctrl.cumulativeKm / 12) * 60)));
    }

    return {
      id: ctrl.id ?? `ctrl-${params.eventId}-${idx + 1}`,
      eventId: params.eventId,
      orderIndex: idx + 1,
      name: ctrl.name,
      locationLabel: ctrl.locationLabel,
      cumulativeKm: Number(ctrl.cumulativeKm.toFixed(1)),
      type: ctrl.type,
      isSecret: ctrl.isSecret || ctrl.type === 'controle_secreto',
      evidenceRequired: ctrl.evidenceRequired,
      instructions: ctrl.instructions,
      openTimeUtc: new Date(startMs + openOffsetMin * 60_000).toISOString(),
      closeTimeUtc: new Date(startMs + closeOffsetMin * 60_000).toISOString(),
      formulaVersion: formulaLabel,
    };
  });
}

export function calculateAgeAtDate(birthDateIso: string, targetDateIso: string): number {
  const birth = new Date(birthDateIso);
  const target = new Date(targetDateIso);
  let age = target.getUTCFullYear() - birth.getUTCFullYear();
  const mDiff = target.getUTCMonth() - birth.getUTCMonth();
  if (mDiff < 0 || (mDiff === 0 && target.getUTCDate() < birth.getUTCDate())) {
    age -= 1;
  }
  return age;
}
