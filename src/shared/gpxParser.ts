import { XMLParser } from 'fast-xml-parser';
import type { RouteCoordinate } from './types.ts';

export interface ParsedGpxResult {
  valid: boolean;
  error?: string;
  technicalDistanceKm: number;
  elevationGainM: number;
  pointCount: number;
  duplicatePointsDetected: number;
  previewPoints: RouteCoordinate[];
  trackPoints: Array<{ lat: number; lon: number; ele: number }>;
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

const gpxXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: true,
  parseAttributeValue: false,
  isArray: (tagName) =>
    tagName === 'trk' ||
    tagName === 'trkseg' ||
    tagName === 'trkpt' ||
    tagName === 'rte' ||
    tagName === 'rtept',
});

function toArray<T>(val: T | T[] | undefined | null): T[] {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

function parseRawPoint(pt: unknown): { lat: number; lon: number; ele: number } | null {
  if (!pt || typeof pt !== 'object') return null;
  const record = pt as Record<string, unknown>;
  const lat = Number(record['@_lat']);
  const lon = Number(record['@_lon']);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return null;
  }
  const rawEle = record.ele;
  const eleNum =
    typeof rawEle === 'object' && rawEle !== null && '#text' in rawEle
      ? Number((rawEle as Record<string, unknown>)['#text'])
      : Number(rawEle);
  const ele = Number.isFinite(eleNum) ? eleNum : 0;
  return { lat, lon, ele };
}

/**
 * Standards-compliant GPX XML parser backed by fast-xml-parser (Node.js + Browser).
 * Handles XML declarations, namespaces, CDATA, <trk>/<trkseg>/<trkpt> and <rte>/<rtept>,
 * computes Haversine distance, cumulative elevation gain (D+), and duplicate point detection.
 */
export function parseGpxXml(xml: string): ParsedGpxResult {
  if (!xml || typeof xml !== 'string') {
    return {
      valid: false,
      error: 'Arquivo GPX inválido: conteúdo vazio.',
      technicalDistanceKm: 0,
      elevationGainM: 0,
      pointCount: 0,
      duplicatePointsDetected: 0,
      previewPoints: [],
      trackPoints: [],
    };
  }

  let doc: Record<string, unknown>;
  try {
    doc = gpxXmlParser.parse(xml) as Record<string, unknown>;
  } catch {
    return {
      valid: false,
      error: 'Arquivo GPX inválido: erro ao interpretar XML.',
      technicalDistanceKm: 0,
      elevationGainM: 0,
      pointCount: 0,
      duplicatePointsDetected: 0,
      previewPoints: [],
      trackPoints: [],
    };
  }

  const gpxNode = doc?.gpx as Record<string, unknown> | undefined;
  if (!gpxNode || typeof gpxNode !== 'object') {
    return {
      valid: false,
      error: 'Arquivo GPX inválido: tag raiz <gpx> não encontrada.',
      technicalDistanceKm: 0,
      elevationGainM: 0,
      pointCount: 0,
      duplicatePointsDetected: 0,
      previewPoints: [],
      trackPoints: [],
    };
  }

  const rawPoints: Array<{ lat: number; lon: number; ele: number }> = [];

  for (const trk of toArray(gpxNode.trk as Record<string, unknown>[])) {
    for (const seg of toArray(trk?.trkseg as Record<string, unknown>[])) {
      for (const pt of toArray(seg?.trkpt)) {
        const parsed = parseRawPoint(pt);
        if (parsed) rawPoints.push(parsed);
      }
    }
  }

  if (rawPoints.length === 0) {
    for (const rte of toArray(gpxNode.rte as Record<string, unknown>[])) {
      for (const pt of toArray(rte?.rtept)) {
        const parsed = parseRawPoint(pt);
        if (parsed) rawPoints.push(parsed);
      }
    }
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
      trackPoints: rawPoints,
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
    trackPoints: rawPoints,
  };
}

/**
 * Converts parsed GPX track points into PostGIS EWKT LineString (SRID 4326).
 */
export function buildRouteEwkt(points: Array<{ lat: number; lon: number }>): string {
  const nonDup: Array<{ lat: number; lon: number }> = [];
  for (const pt of points) {
    const prev = nonDup[nonDup.length - 1];
    if (!prev || prev.lat !== pt.lat || prev.lon !== pt.lon) {
      nonDup.push(pt);
    }
  }
  const source = nonDup.length >= 2 ? nonDup : points;
  const coordList = source.map((p) => `${p.lon.toFixed(6)} ${p.lat.toFixed(6)}`).join(', ');
  return `SRID=4326;LINESTRING(${coordList})`;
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
