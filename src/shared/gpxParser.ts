import type { RouteCoordinate } from './types.ts';

export interface ParsedGpxResult {
  valid: boolean;
  error?: string;
  technicalDistanceKm: number;
  elevationGainM: number;
  pointCount: number;
  duplicatePointsDetected: number;
  previewPoints: RouteCoordinate[];
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Lightweight, dependency-free GPX XML parser usable in both Node.js and Browser.
 * Extracts <trkpt> and <rtept> points, validates geometry, detects duplicate coordinates,
 * and computes technical distance and cumulative elevation gain (D+).
 */
export function parseGpxXml(xml: string): ParsedGpxResult {
  if (!xml || !xml.includes('<gpx')) {
    return {
      valid: false,
      error: 'Arquivo GPX inválido: tag raiz <gpx> não encontrada.',
      technicalDistanceKm: 0,
      elevationGainM: 0,
      pointCount: 0,
      duplicatePointsDetected: 0,
      previewPoints: [],
    };
  }

  const pointRegex = /<(?:trkpt|rtept)\b([^>]*)>([\s\S]*?)<\/(?:trkpt|rtept)>|<(?:trkpt|rtept)\b([^>]*)\/>/gi;
  const rawPoints: Array<{ lat: number; lon: number; ele: number }> = [];

  let match: RegExpExecArray | null;
  while ((match = pointRegex.exec(xml)) !== null) {
    const attrs = match[1] || match[3] || '';
    const inner = match[2] || '';
    const latMatch = /lat=["']([^"']+)["']/i.exec(attrs);
    const lonMatch = /lon=["']([^"']+)["']/i.exec(attrs);
    if (!latMatch || !lonMatch) continue;

    const lat = Number(latMatch[1]);
    const lon = Number(lonMatch[1]);
    if (Number.isNaN(lat) || Number.isNaN(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      continue;
    }

    const eleMatch = /<ele>\s*([^<\s]+)\s*<\/ele>/i.exec(inner);
    const ele = eleMatch && !Number.isNaN(Number(eleMatch[1])) ? Number(eleMatch[1]) : 0;
    rawPoints.push({ lat, lon, ele });
  }

  if (rawPoints.length < 2) {
    return {
      valid: false,
      error: 'Geometria GPX insuficiente: são necessários pelo menos 2 pontos válidos.',
      technicalDistanceKm: 0,
      elevationGainM: 0,
      pointCount: rawPoints.length,
      duplicatePointsDetected: 0,
      previewPoints: [],
    };
  }

  let totalKm = 0;
  let elevationGain = 0;
  let duplicates = 0;
  const coords: RouteCoordinate[] = [];

  for (let i = 0; i < rawPoints.length; i++) {
    const curr = rawPoints[i];
    if (i > 0) {
      const prev = rawPoints[i - 1];
      if (curr.lat === prev.lat && curr.lon === prev.lon) {
        duplicates += 1;
      } else {
        totalKm += haversineKm(prev.lat, prev.lon, curr.lat, curr.lon);
      }
      if (curr.ele > prev.ele) {
        elevationGain += curr.ele - prev.ele;
      }
    }
    coords.push({
      lat: Number(curr.lat.toFixed(6)),
      lon: Number(curr.lon.toFixed(6)),
      ele: Math.round(curr.ele),
      cumKm: Number(totalKm.toFixed(2)),
    });
  }

  // Downsample previewPoints to <= 120 points for fast map & elevation rendering
  const step = Math.max(1, Math.floor(coords.length / 100));
  const previewPoints = coords.filter((_, idx) => idx % step === 0 || idx === coords.length - 1);

  return {
    valid: true,
    technicalDistanceKm: Number(totalKm.toFixed(1)),
    elevationGainM: Math.round(elevationGain),
    pointCount: rawPoints.length,
    duplicatePointsDetected: duplicates,
    previewPoints,
  };
}

/**
 * Generates realistic Brazilian cycling route GPX XML for testing & seed routes.
 */
export function buildSyntheticGpx(params: {
  name: string;
  baseLat: number;
  baseLon: number;
  targetKm: number;
  baseEle?: number;
  climbFactor?: number;
}): string {
  const segments = 48;
  const radiusDeg = params.targetKm / (2 * Math.PI * 111);
  const baseEle = params.baseEle ?? 740;
  const climb = params.climbFactor ?? 240;

  const trkpts: string[] = [];
  for (let i = 0; i <= segments; i++) {
    const theta = (i / segments) * 2 * Math.PI;
    const wobble = Math.sin(theta * 3) * 0.14 + Math.cos(theta * 2) * 0.08;
    const lat = params.baseLat + radiusDeg * Math.sin(theta) * (1 + wobble);
    const lon = params.baseLon + radiusDeg * Math.cos(theta) * (1 - wobble * 0.7);
    const ele = Math.round(baseEle + Math.sin(theta * 2) * climb + Math.cos(theta * 5) * (climb * 0.35));
    trkpts.push(`      <trkpt lat="${lat.toFixed(5)}" lon="${lon.toFixed(5)}"><ele>${ele}</ele></trkpt>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="RotaBrevet">
  <metadata><name>${params.name}</name></metadata>
  <trk>
    <name>${params.name}</name>
    <trkseg>
${trkpts.join('\n')}
    </trkseg>
  </trk>
</gpx>`;
}
