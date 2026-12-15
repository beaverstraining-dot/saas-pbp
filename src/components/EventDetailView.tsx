import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Lock,
  Upload,
  AlertTriangle,
  Plus,
  Flag,
  UserCheck,
} from 'lucide-react';
import type { ApiSession, BootstrapData } from '../lib/api.ts';
import { apiRequest } from '../lib/api.ts';
import { formatUtcInTimezone } from '../shared/brmRules.ts';
import { buildSyntheticGpx } from '../shared/gpxParser.ts';
import type {
  ControlType,
  CyclingEvent,
  EvidenceRequirement,
} from '../shared/types.ts';
import { RouteMapAndElevation } from './RouteMapAndElevation.tsx';

interface Props {
  event: CyclingEvent;
  data: BootstrapData;
  session: ApiSession;
  onBack: () => void;
  onRefresh: () => Promise<void>;
}

type EventTab = 'route' | 'controls' | 'registrations' | 'operations';

const CONTROL_TYPE_LABEL: Record<ControlType, string> = {
  largada: 'Largada',
  controle_humano: 'Controle Humano',
  controle_autonomo: 'Controle Autônomo',
  controle_secreto: 'Controle Secreto',
  controle_digital: 'Controle Digital',
  chegada: 'Chegada',
};

export const EventDetailView: React.FC<Props> = ({
  event,
  data,
  session,
  onBack,
  onRefresh,
}) => {
  const [tab, setTab] = useState<EventTab>('route');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // GPX import state
  const [gpxFileName, setGpxFileName] = useState('');
  const [gpxXml, setGpxXml] = useState('');
  const [gpxJustification, setGpxJustification] = useState('');

  // Add control state
  const [ctrlName, setCtrlName] = useState('');
  const [ctrlLoc, setCtrlLoc] = useState('');
  const [ctrlKm, setCtrlKm] = useState(Math.round(event.nominalDistanceKm * 0.6));
  const [ctrlType, setCtrlType] = useState<ControlType>('controle_humano');
  const [ctrlEvidence, setCtrlEvidence] = useState<EvidenceRequirement>('cartao_passaporte');
  const [ctrlInstructions, setCtrlInstructions] = useState('');

  // Registration state
  const [selectedRiderId, setSelectedRiderId] = useState(data.riders[0]?.id ?? '');
  const [selectedCategory, setSelectedCategory] = useState(event.categories[0] ?? 'Geral');
  const [termsAccepted, setTermsAccepted] = useState(true);

  const eventRoutes = useMemo(
    () =>
      data.routeVersions
        .filter((r) => r.eventId === event.id)
        .sort((a, b) => b.versionNumber - a.versionNumber),
    [data.routeVersions, event.id],
  );
  const activeRoute =
    eventRoutes.find((r) => r.id === event.activeRouteVersionId) ?? eventRoutes[0];

  const eventControls = useMemo(
    () =>
      data.controls
        .filter((c) => c.eventId === event.id)
        .sort((a, b) => a.cumulativeKm - b.cumulativeKm),
    [data.controls, event.id],
  );

  const eventRegs = useMemo(
    () => data.registrations.filter((r) => r.eventId === event.id),
    [data.registrations, event.id],
  );

  const eventPassages = useMemo(
    () =>
      data.passages
        .filter((p) => p.eventId === event.id)
        .sort((a, b) => b.serverReceivedUtc.localeCompare(a.serverReceivedUtc)),
    [data.passages, event.id],
  );

  const eventIncidents = useMemo(
    () => data.incidents.filter((i) => i.eventId === event.id),
    [data.incidents, event.id],
  );

  const eventAbandonments = useMemo(
    () => data.abandonments.filter((a) => a.eventId === event.id),
    [data.abandonments, event.id],
  );

  const rule = data.ruleVersions.find((r) => r.id === event.ruleVersionId);
  const isClosed = event.status === 'closed' || event.status === 'archived';

  const handleStatusChange = async (nextStatus: CyclingEvent['status']) => {
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/events/${event.id}/status`, session, {
        method: 'PATCH',
        body: JSON.stringify({
          status: nextStatus,
          reason: `Transição operacional para ${nextStatus}`,
        }),
      });
      await onRefresh();
      setFeedback({ type: 'ok', text: `Estado do evento atualizado para "${nextStatus}".` });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro ao atualizar estado.' });
    } finally {
      setBusy(false);
    }
  };

  const handleGpxFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setGpxFileName(file.name);
    setGpxXml(text);
  };

  const loadSampleGpx = (discrepant: boolean) => {
    const targetKm = discrepant ? Math.round(event.nominalDistanceKm * 0.78) : event.nominalDistanceKm + 1.5;
    const sample = buildSyntheticGpx({
      name: `${event.name} ${discrepant ? 'Variante Curta' : 'Revisão Oficial'}`,
      baseLat: -22.85,
      baseLon: -45.45,
      targetKm,
      baseEle: 710,
      climbFactor: 380,
    });
    setGpxFileName(discrepant ? 'percurso_discrepante.gpx' : `percurso_revisado_${event.nominalDistanceKm}km.gpx`);
    setGpxXml(sample);
  };

  const handleImportGpx = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/events/${event.id}/routes/import-gpx`, session, {
        method: 'POST',
        body: JSON.stringify({
          fileName: gpxFileName || 'rota_importada.gpx',
          gpxXml,
          justification: gpxJustification,
        }),
      });
      setGpxXml('');
      setGpxJustification('');
      await onRefresh();
      setFeedback({ type: 'ok', text: 'Nova versão de percurso GPX importada e registrada com sucesso.' });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro ao importar GPX.' });
    } finally {
      setBusy(false);
    }
  };

  const handleAddControl = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/events/${event.id}/controls`, session, {
        method: 'POST',
        body: JSON.stringify({
          name: ctrlName,
          locationLabel: ctrlLoc,
          cumulativeKm: Number(ctrlKm),
          type: ctrlType,
          isSecret: ctrlType === 'controle_secreto',
          evidenceRequired: ctrlEvidence,
          instructions: ctrlInstructions,
        }),
      });
      setCtrlName('');
      setCtrlLoc('');
      setCtrlInstructions('');
      await onRefresh();
      setFeedback({ type: 'ok', text: 'Ponto de controle adicionado e janelas recalculadas pelo motor versionado.' });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro ao adicionar controle.' });
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterRider = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/events/${event.id}/registrations`, session, {
        method: 'POST',
        body: JSON.stringify({
          riderId: selectedRiderId,
          category: selectedCategory,
          termsAccepted,
        }),
      });
      await onRefresh();
      setFeedback({ type: 'ok', text: 'Inscrição registrada com validação etária e de elegibilidade.' });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro na inscrição.' });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmAmateurPayment = async (registrationId: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest('/api/webhooks/payment', session, {
        method: 'POST',
        body: JSON.stringify({
          registrationId,
          idempotencyKey: `pix-${registrationId}`,
        }),
      });
      await onRefresh();
      setFeedback({ type: 'ok', text: 'Pagamento conciliado via webhook idempotente (inscrição confirmada).' });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro no webhook financeiro.' });
    } finally {
      setBusy(false);
    }
  };

  const handleCheckinAndStart = async (registrationId: string, action: 'checkin' | 'start') => {
    setBusy(true);
    setFeedback(null);
    try {
      if (action === 'checkin') {
        await apiRequest(`/api/events/${event.id}/checkins`, session, {
          method: 'POST',
          body: JSON.stringify({
            registrationId,
            helmetChecked: true,
            frontLightChecked: true,
            rearLightChecked: true,
            reflectiveVestChecked: true,
            identityVerified: true,
          }),
        });
        setFeedback({ type: 'ok', text: 'Check-in e vistoria de itens obrigatórios concluídos.' });
      } else {
        await apiRequest(`/api/events/${event.id}/starts`, session, {
          method: 'POST',
          body: JSON.stringify({ registrationId, waveName: `Pelotão ${event.startTimeLocal}` }),
        });
        setFeedback({ type: 'ok', text: 'Largada oficial registrada com timestamp UTC e local.' });
      }
      await onRefresh();
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro operacional.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Lifecycle Actions */}
      <div className="border border-slate-200 bg-white rounded-xl p-6">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 mb-3 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Voltar ao calendário</span>
            </button>
            <h2 className="text-2xl font-bold font-display text-slate-900">{event.name}</h2>
            <p className="text-sm text-slate-600 mt-1">
              {event.modality} · <span className="font-mono tabular-nums">{event.nominalDistanceKm} km</span> ·{' '}
              <span className="font-mono">{event.dateLocal} {event.startTimeLocal}</span> ({event.timezone}) ·{' '}
              Regra pinada: <span className="font-mono">{rule?.versionLabel}</span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {isClosed ? (
              <span className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-100 text-slate-700 text-xs font-medium">
                <Lock className="w-3.5 h-3.5" />
                <span>Prova encerrada (percurso e regras congelados)</span>
              </span>
            ) : (
              <>
                {event.status === 'published' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleStatusChange('in_operation')}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-700 text-white text-xs font-medium hover:bg-emerald-800 cursor-pointer"
                  >
                    <Flag className="w-3.5 h-3.5" />
                    <span>Iniciar Operação</span>
                  </button>
                )}
                {event.status === 'in_operation' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleStatusChange('closed')}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 cursor-pointer"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>Encerrar Prova</span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {/* Sub-navigation tabs */}
        <div className="mt-6 pt-4 border-t border-slate-200 flex flex-wrap gap-2">
          {(
            [
              ['route', 'Percurso GPX e Versões'],
              ['controls', `Pontos de Controle (${eventControls.length})`],
              ['registrations', `Inscrições e Largada (${eventRegs.length})`],
              ['operations', `Passagens e Ocorrências (${eventPassages.length})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`px-3.5 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                tab === key
                  ? 'bg-blue-700 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {feedback && (
        <div
          className={`p-4 rounded-xl border text-sm flex items-start gap-2.5 ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          {feedback.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* TAB 1: GPX ROUTE & VERSIONING */}
      {tab === 'route' && (
        <div className="space-y-6">
          <RouteMapAndElevation
            route={activeRoute}
            controls={eventControls}
            hideSecretControls={session.role === 'rider'}
          />

          {activeRoute?.distanceDiscrepancyFlag && (
            <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-900 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Alerta técnico: a distância calculada no GPX ({activeRoute.technicalDistanceKm} km) diverge mais de 8% da distância nominal do evento ({event.nominalDistanceKm} km). Verifique antes de publicar controles.
              </span>
            </div>
          )}

          {!isClosed && (
            <form
              onSubmit={handleImportGpx}
              className="border border-slate-200 bg-white rounded-xl p-6 space-y-4"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Importar ou Versionar Percurso GPX (RF-006 / RF-007)
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Mudanças após publicação geram nova versão imutável e preservam o XML original.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => loadSampleGpx(false)}
                    className="px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-md cursor-pointer"
                  >
                    Carregar GPX Exemplo Válido
                  </button>
                  <button
                    type="button"
                    onClick={() => loadSampleGpx(true)}
                    className="px-3 py-1.5 text-xs font-medium bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 rounded-md cursor-pointer"
                  >
                    Simular GPX Discrepante
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Arquivo GPX (.gpx)
                  </label>
                  <input
                    type="file"
                    accept=".gpx,application/gpx+xml,text/xml"
                    onChange={handleGpxFileInput}
                    className="block w-full text-xs text-slate-700 file:mr-3 file:py-2 file:px-3 file:rounded-md file:border file:border-slate-300 file:text-xs file:font-medium file:bg-slate-50 hover:file:bg-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Justificativa da nova versão {eventRoutes.length > 0 ? '(obrigatória)' : ''}
                  </label>
                  <input
                    type="text"
                    value={gpxJustification}
                    onChange={(e) => setGpxJustification(e.target.value)}
                    placeholder="Ex.: Desvio no Km 84 por obra na rodovia estadual"
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              {gpxXml && (
                <div className="text-xs font-mono text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">
                  Arquivo pronto para importação: <strong>{gpxFileName}</strong> ({gpxXml.length} bytes)
                </div>
              )}

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busy || !gpxXml}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Processar GPX e Publicar Versão</span>
                </button>
              </div>
            </form>
          )}

          {/* Version History Table */}
          <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700">
              Histórico de Versões de Percurso
            </div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="py-2.5 px-4">Versão</th>
                  <th className="py-2.5 px-4">Arquivo Original</th>
                  <th className="py-2.5 px-4 text-right">Distância</th>
                  <th className="py-2.5 px-4 text-right">Ganho D+</th>
                  <th className="py-2.5 px-4">Justificativa</th>
                  <th className="py-2.5 px-4">Estado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {eventRoutes.map((rv) => (
                  <tr key={rv.id}>
                    <td className="py-3 px-4 font-mono font-semibold">v{rv.versionNumber}</td>
                    <td className="py-3 px-4 font-mono text-slate-700">{rv.fileName}</td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums">
                      {rv.technicalDistanceKm.toFixed(1)} km
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums">
                      +{rv.elevationGainM} m
                    </td>
                    <td className="py-3 px-4 text-slate-600">{rv.justification}</td>
                    <td className="py-3 px-4">
                      {rv.frozen
                        ? 'Congelada'
                        : rv.id === event.activeRouteVersionId
                          ? 'Ativa'
                          : 'Histórica'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: CONTROL POINTS & WINDOWS */}
      {tab === 'controls' && (
        <div className="space-y-6">
          <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700">
                Janelas Calculadas pelo Motor Normativo (Horário Local {event.timezone} e UTC)
              </span>
              <span className="text-xs font-mono text-slate-500">
                {eventControls[0]?.formulaVersion}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 text-xs text-slate-500">
                  <tr>
                    <th className="py-3 px-4">Ordem</th>
                    <th className="py-3 px-4">Ponto de Controle</th>
                    <th className="py-3 px-4">Tipo & Evidência</th>
                    <th className="py-3 px-4 text-right">Km Acum.</th>
                    <th className="py-3 px-4">Abertura (Local / UTC)</th>
                    <th className="py-3 px-4">Fechamento (Local / UTC)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {eventControls.map((ctrl) => (
                    <tr key={ctrl.id} className={ctrl.isSecret ? 'bg-amber-50/40' : ''}>
                      <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-500">
                        {String(ctrl.orderIndex).padStart(2, '0')}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900">
                          {ctrl.name}
                          {ctrl.isSecret && (
                            <span className="ml-2 text-xs font-medium text-amber-800">
                              · Secreto (restrito à equipe)
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 mt-0.5">{ctrl.locationLabel}</div>
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-700">
                        <div>{CONTROL_TYPE_LABEL[ctrl.type]}</div>
                        <div className="text-slate-500 font-mono">{ctrl.evidenceRequired}</div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums font-medium">
                        {ctrl.cumulativeKm.toFixed(1)} km
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-800">
                        <div>{formatUtcInTimezone(ctrl.openTimeUtc, event.timezone)}</div>
                        <div className="text-slate-400">{ctrl.openTimeUtc.slice(11, 16)} UTC</div>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-800">
                        <div>{formatUtcInTimezone(ctrl.closeTimeUtc, event.timezone)}</div>
                        <div className="text-slate-400">{ctrl.closeTimeUtc.slice(11, 16)} UTC</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {!isClosed && (
            <form
              onSubmit={handleAddControl}
              className="border border-slate-200 bg-white rounded-xl p-6 space-y-4"
            >
              <h3 className="text-sm font-semibold text-slate-900">
                Adicionar Ponto de Controle (RF-008 / RF-009 / RF-014)
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Nome do PC</label>
                  <input
                    type="text"
                    required
                    value={ctrlName}
                    onChange={(e) => setCtrlName(e.target.value)}
                    placeholder="Ex.: PC Secreto Fazenda Boa Vista"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Localização</label>
                  <input
                    type="text"
                    value={ctrlLoc}
                    onChange={(e) => setCtrlLoc(e.target.value)}
                    placeholder="Ex.: Rodovia SP-050 Km 142"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Quilometragem acumulada (km)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    required
                    min={0}
                    max={event.nominalDistanceKm + 20}
                    value={ctrlKm}
                    onChange={(e) => setCtrlKm(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Tipo</label>
                  <select
                    value={ctrlType}
                    onChange={(e) => setCtrlType(e.target.value as ControlType)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="controle_humano">Controle Humano</option>
                    <option value="controle_autonomo">Controle Autônomo</option>
                    <option value="controle_secreto">Controle Secreto (oculto ao ciclista)</option>
                    <option value="controle_digital">Controle Digital</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Evidência exigida
                  </label>
                  <select
                    value={ctrlEvidence}
                    onChange={(e) => setCtrlEvidence(e.target.value as EvidenceRequirement)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="cartao_passaporte">Cartão / Passaporte</option>
                    <option value="qr_digital">QR Digital</option>
                    <option value="foto_recibo">Foto / Recibo comercial</option>
                    <option value="assinatura_fiscal">Assinatura do Fiscal</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Instruções</label>
                  <input
                    type="text"
                    value={ctrlInstructions}
                    onChange={(e) => setCtrlInstructions(e.target.value)}
                    placeholder="Protocolo de comprovação"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-blue-700 text-white rounded-lg hover:bg-blue-800 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Adicionar Controle e Recalcular Janelas</span>
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* TAB 3: REGISTRATIONS, CHECK-IN & START */}
      {tab === 'registrations' && (
        <div className="space-y-6">
          <form
            onSubmit={handleRegisterRider}
            className="border border-slate-200 bg-white rounded-xl p-6 space-y-4"
          >
            <h3 className="text-sm font-semibold text-slate-900">
              Nova Inscrição de Ciclista (RF-010 / RN-016 / RN-018)
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Ciclista</label>
                <select
                  value={selectedRiderId}
                  onChange={(e) => setSelectedRiderId(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                >
                  {data.riders.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.fullName} (nasc. {r.birthDate})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Categoria</label>
                <select
                  value={selectedCategory}
                  onChange={(e) => setSelectedCategory(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                >
                  {event.categories.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-2 pb-2">
                <input
                  id="terms-accept"
                  type="checkbox"
                  checked={termsAccepted}
                  onChange={(e) => setTermsAccepted(e.target.checked)}
                  className="w-4 h-4"
                />
                <label htmlFor="terms-accept" className="text-xs text-slate-700">
                  Termo de responsabilidade aceito
                </label>
              </div>
            </div>
            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-slate-500">
                {event.context === 'brm'
                  ? 'BRM: isento de cobrança SaaS (RN-018) · Idade mínima 18 anos (RN-016).'
                  : `Prova amadora: taxa R$ ${(event.amateurFeeCents / 100).toFixed(2)} com conciliação via webhook.`}
              </span>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 text-xs font-medium bg-blue-700 text-white rounded-lg hover:bg-blue-800 cursor-pointer"
              >
                Inscrever Ciclista
              </button>
            </div>
          </form>

          <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700">
              Lista de Inscritos, Vistoria de Check-in e Largada
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 text-xs text-slate-500">
                  <tr>
                    <th className="py-3 px-4">Nº Peito</th>
                    <th className="py-3 px-4">Ciclista</th>
                    <th className="py-3 px-4">Categoria</th>
                    <th className="py-3 px-4">Pagamento</th>
                    <th className="py-3 px-4">Check-in</th>
                    <th className="py-3 px-4">Largada</th>
                    <th className="py-3 px-4 text-right">Operação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {eventRegs.map((reg) => {
                    const rider = data.riders.find((r) => r.id === reg.riderId);
                    const chk = data.checkins.find((c) => c.registrationId === reg.id);
                    const str = data.starts.find((s) => s.registrationId === reg.id);
                    return (
                      <tr key={reg.id}>
                        <td className="py-3 px-4 font-mono tabular-nums font-semibold">
                          #{reg.bibNumber}
                        </td>
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900">{rider?.fullName}</div>
                          <div className="text-xs text-slate-500">{reg.status}</div>
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-700">{reg.category}</td>
                        <td className="py-3 px-4 text-xs">
                          {reg.paymentStatus === 'not_applicable_brm' && (
                            <span className="text-slate-500">N/A (BRM)</span>
                          )}
                          {reg.paymentStatus === 'paid' && (
                            <span className="text-emerald-700 font-medium">Pago e conciliado</span>
                          )}
                          {reg.paymentStatus === 'pending' && (
                            <button
                              type="button"
                              onClick={() => handleConfirmAmateurPayment(reg.id)}
                              className="text-blue-700 underline font-medium cursor-pointer"
                            >
                              Simular Webhook Pix
                            </button>
                          )}
                        </td>
                        <td className="py-3 px-4 text-xs">
                          {chk ? (
                            <span className="text-emerald-700 font-medium">
                              Vistoriado · {formatUtcInTimezone(chk.recordedAtUtc, event.timezone)}
                            </span>
                          ) : (
                            <span className="text-slate-500">Pendente</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-xs font-mono tabular-nums">
                          {str
                            ? formatUtcInTimezone(str.officialStartUtc, event.timezone)
                            : 'Não largou'}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap space-x-2">
                          {!chk && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleCheckinAndStart(reg.id, 'checkin')}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-md cursor-pointer"
                            >
                              <UserCheck className="w-3.5 h-3.5" />
                              <span>Check-in</span>
                            </button>
                          )}
                          {chk && !str && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleCheckinAndStart(reg.id, 'start')}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-blue-700 hover:bg-blue-800 text-white rounded-md cursor-pointer"
                            >
                              <Flag className="w-3.5 h-3.5" />
                              <span>Registrar Largada</span>
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: PASSAGES, INCIDENTS & ABANDONMENTS */}
      {tab === 'operations' && (
        <div className="space-y-6">
          <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700">
              Registro Append-Only de Passagens (RN-014 / RN-015)
            </div>
            {eventPassages.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                Nenhuma passagem registrada até o momento. Use o Console do Fiscal para registrar passagens online ou offline.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="py-2.5 px-4">Nº / Ciclista</th>
                      <th className="py-2.5 px-4">Controle</th>
                      <th className="py-2.5 px-4">Hora Dispositivo (Local / UTC)</th>
                      <th className="py-2.5 px-4">Recepção Servidor</th>
                      <th className="py-2.5 px-4">Origem & Fiscal</th>
                      <th className="py-2.5 px-4">Sinalizações</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {eventPassages.map((p) => {
                      const rider = data.riders.find((r) => r.id === p.riderId);
                      const ctrl = eventControls.find((c) => c.id === p.controlId);
                      return (
                        <tr key={p.id}>
                          <td className="py-3 px-4 font-medium text-slate-900">
                            <span className="font-mono">#{p.bibNumber}</span> · {rider?.fullName}
                          </td>
                          <td className="py-3 px-4 text-slate-700">{ctrl?.name ?? p.controlId}</td>
                          <td className="py-3 px-4 font-mono tabular-nums text-slate-800">
                            <div>{formatUtcInTimezone(p.deviceTimestampUtc, p.eventTimezone)}</div>
                            <div className="text-slate-400">{p.deviceTimestampUtc.slice(11, 19)}Z</div>
                          </td>
                          <td className="py-3 px-4 font-mono tabular-nums text-slate-500">
                            {p.serverReceivedUtc.slice(11, 19)}Z
                          </td>
                          <td className="py-3 px-4 text-slate-600">
                            <div>{p.origin}</div>
                            <div>{p.fiscalName} · {p.deviceId}</div>
                          </td>
                          <td className="py-3 px-4">
                            {p.anomalyFlags.length === 0 ? (
                              <span className="text-emerald-700 font-medium">Conforme janela</span>
                            ) : (
                              <span className="text-amber-800 font-medium">
                                {p.anomalyFlags.join(' · ')}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="border border-slate-200 bg-white rounded-xl p-5">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">
                Ocorrências ({eventIncidents.length})
              </h4>
              {eventIncidents.length === 0 ? (
                <p className="text-xs text-slate-500">Sem ocorrências registradas.</p>
              ) : (
                <ul className="divide-y divide-slate-200 text-xs">
                  {eventIncidents.map((inc) => {
                    const rider = data.riders.find((r) => r.id === inc.riderId);
                    return (
                      <li key={inc.id} className="py-2.5">
                        <div className="font-semibold text-slate-900">
                          {rider?.fullName} · {inc.severity.toUpperCase()}
                        </div>
                        <p className="text-slate-600 mt-0.5">{inc.description}</p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <div className="border border-slate-200 bg-white rounded-xl p-5">
              <h4 className="text-sm font-semibold text-slate-900 mb-3">
                Abandonos / DNF ({eventAbandonments.length})
              </h4>
              {eventAbandonments.length === 0 ? (
                <p className="text-xs text-slate-500">Sem abandonos registrados.</p>
              ) : (
                <ul className="divide-y divide-slate-200 text-xs">
                  {eventAbandonments.map((abn) => {
                    const rider = data.riders.find((r) => r.id === abn.riderId);
                    return (
                      <li key={abn.id} className="py-2.5">
                        <div className="font-semibold text-slate-900">
                          {rider?.fullName} · {abn.locationLabel}
                        </div>
                        <p className="text-slate-600 mt-0.5">Motivo: {abn.reason}</p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
