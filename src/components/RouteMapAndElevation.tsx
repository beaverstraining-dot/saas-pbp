import React from 'react';
import type { ControlPoint, RouteVersion } from '../shared/types.ts';

interface Props {
  route: RouteVersion | undefined;
  controls: ControlPoint[];
  hideSecretControls?: boolean;
}

export const RouteMapAndElevation: React.FC<Props> = ({
  route,
  controls,
  hideSecretControls = false,
}) => {
  if (!route || route.previewPoints.length < 2) {
    return (
      <div className="border border-slate-200 bg-white rounded-xl p-8 text-center text-sm text-slate-600">
        Nenhum percurso GPX importado para este evento. Importe um arquivo GPX para visualizar traçado, distância técnica e altimetria.
      </div>
    );
  }

  const pts = route.previewPoints;
  const visibleControls = hideSecretControls ? controls.filter((c) => !c.isSecret) : controls;

  // Compute map bounding box
  const lats = pts.map((p) => p.lat);
  const lons = pts.map((p) => p.lon);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLon = Math.min(...lons);
  const maxLon = Math.max(...lons);
  const latSpan = Math.max(0.01, maxLat - minLat);
  const lonSpan = Math.max(0.01, maxLon - minLon);

  const mapW = 520;
  const mapH = 260;
  const pad = 26;

  const project = (lat: number, lon: number) => {
    const x = pad + ((lon - minLon) / lonSpan) * (mapW - pad * 2);
    const y = mapH - pad - ((lat - minLat) / latSpan) * (mapH - pad * 2);
    return { x, y };
  };

  const trackPath = pts
    .map((p, idx) => {
      const { x, y } = project(p.lat, p.lon);
      return `${idx === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');

  // Map each control onto nearest cumulative km point
  const totalKm = Math.max(1, route.technicalDistanceKm);
  const controlMarkers = visibleControls.map((ctrl) => {
    const ratio = Math.min(1, Math.max(0, ctrl.cumulativeKm / totalKm));
    const idx = Math.min(pts.length - 1, Math.round(ratio * (pts.length - 1)));
    const pt = pts[idx];
    const pos = project(pt.lat, pt.lon);
    return { ctrl, ...pos };
  });

  // Elevation profile SVG
  const eles = pts.map((p) => p.ele);
  const minEle = Math.min(...eles);
  const maxEle = Math.max(minEle + 50, ...eles);
  const eleW = 520;
  const eleH = 140;
  const elePad = 20;

  const elePoints = pts.map((p, idx) => {
    const x = elePad + (idx / (pts.length - 1)) * (eleW - elePad * 2);
    const y = eleH - elePad - ((p.ele - minEle) / (maxEle - minEle)) * (eleH - elePad * 2);
    return { x, y, ele: p.ele, km: p.cumKm };
  });

  const eleLine = elePoints
    .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' ');
  const eleArea = `${eleLine} L ${elePoints[elePoints.length - 1].x.toFixed(1)} ${eleH - elePad} L ${elePoints[0].x.toFixed(1)} ${eleH - elePad} Z`;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      {/* SVG Route Geometry */}
      <div className="border border-slate-200 bg-white rounded-xl p-5">
        <div className="flex items-baseline justify-between gap-4 mb-3">
          <h4 className="text-sm font-semibold text-slate-900">Geometria do Percurso (GPX)</h4>
          <span className="text-xs font-mono tabular-nums text-slate-500">
            {route.fileName} · v{route.versionNumber}
          </span>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-lg overflow-hidden">
          <svg
            viewBox={`0 0 ${mapW} ${mapH}`}
            className="w-full h-56 block"
            role="img"
            aria-label={`Mapa vetorial do percurso ${route.fileName}`}
          >
            {/* Subtle coordinate grid */}
            <g stroke="#e2e8f0" strokeWidth="1">
              <line x1="0" y1="65" x2={mapW} y2="65" />
              <line x1="0" y1="130" x2={mapW} y2="130" />
              <line x1="0" y1="195" x2={mapW} y2="195" />
              <line x1="130" y1="0" x2="130" y2={mapH} />
              <line x1="260" y1="0" x2="260" y2={mapH} />
              <line x1="390" y1="0" x2="390" y2={mapH} />
            </g>

            {/* Route polyline */}
            <path
              d={trackPath}
              fill="none"
              stroke="#1d4ed8"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />

            {/* Control markers */}
            {controlMarkers.map((m) => {
              const fill = m.ctrl.isSecret
                ? '#b45309'
                : m.ctrl.type === 'largada'
                  ? '#15803d'
                  : m.ctrl.type === 'chegada'
                    ? '#0f172a'
                    : '#1d4ed8';
              return (
                <g key={m.ctrl.id}>
                  <circle cx={m.x} cy={m.y} r="6.5" fill="#ffffff" stroke={fill} strokeWidth="2.5" />
                  <text
                    x={m.x + 9}
                    y={m.y + 4}
                    fontSize="10"
                    fontWeight="600"
                    fill="#0f172a"
                    className="font-mono"
                  >
                    {m.ctrl.cumulativeKm}km
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-slate-600 tabular-nums">
          <span>Distância técnica: {route.technicalDistanceKm.toFixed(1)} km</span>
          <span aria-hidden="true">·</span>
          <span>Pontos GPX: {route.pointCount}</span>
          <span aria-hidden="true">·</span>
          <span>Duplicados: {route.duplicatePointsDetected}</span>
        </div>
      </div>

      {/* Elevation Profile */}
      <div className="border border-slate-200 bg-white rounded-xl p-5">
        <div className="flex items-baseline justify-between gap-4 mb-3">
          <h4 className="text-sm font-semibold text-slate-900">Perfil Altimétrico (D+)</h4>
          <span className="text-xs font-mono tabular-nums text-slate-700 font-semibold">
            Ganho acumulado: +{route.elevationGainM} m
          </span>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded-lg overflow-hidden">
          <svg
            viewBox={`0 0 ${eleW} ${eleH}`}
            className="w-full h-56 block"
            role="img"
            aria-label={`Perfil de elevação com ganho acumulado de ${route.elevationGainM} metros`}
          >
            <g stroke="#e2e8f0" strokeWidth="1" strokeDasharray="3 3">
              <line x1={elePad} y1="40" x2={eleW - elePad} y2="40" />
              <line x1={elePad} y1="80" x2={eleW - elePad} y2="80" />
              <line x1={elePad} y1="120" x2={eleW - elePad} y2="120" />
            </g>
            <path d={eleArea} fill="#1d4ed8" fillOpacity="0.12" />
            <path d={eleLine} fill="none" stroke="#1d4ed8" strokeWidth="2.2" />
            <text x={elePad} y="16" fontSize="10" fill="#475569" className="font-mono">
              Máx {maxEle} m
            </text>
            <text x={elePad} y={eleH - 5} fontSize="10" fill="#475569" className="font-mono">
              Mín {minEle} m · 0 km
            </text>
            <text
              x={eleW - elePad}
              y={eleH - 5}
              fontSize="10"
              textAnchor="end"
              fill="#475569"
              className="font-mono"
            >
              {route.technicalDistanceKm.toFixed(1)} km
            </text>
          </svg>
        </div>
        <div className="mt-3 text-xs text-slate-600 flex items-center justify-between gap-4">
          <span className="truncate">Justificativa: {route.justification}</span>
          <span className="font-mono shrink-0 text-slate-700">
            {route.frozen ? 'Versão congelada' : 'Editável pré-encerramento'}
          </span>
        </div>
      </div>
    </div>
  );
};
