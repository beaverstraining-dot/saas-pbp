import React, { useEffect, useMemo, useState } from 'react';
import {
  Wifi,
  WifiOff,
  Download,
  RefreshCw,
  QrCode,
  AlertTriangle,
  CheckCircle2,
  XCircle,
} from 'lucide-react';
import type { ApiSession, BootstrapData } from '../lib/api.ts';
import { apiRequest } from '../lib/api.ts';
import { formatUtcInTimezone } from '../shared/brmRules.ts';
import type {
  ControlPoint,
  EvidenceRequirement,
  OfflineQueueItem,
  Registration,
  RiderProfile,
} from '../shared/types.ts';

interface Props {
  data: BootstrapData;
  session: ApiSession;
  onRefresh: () => Promise<void>;
}

interface OfflinePacket {
  downloadedAtUtc: string;
  eventId: string;
  eventName: string;
  timezone: string;
  controls: ControlPoint[];
  riders: Array<{
    riderId: string;
    bibNumber: string;
    fullName: string;
    category: string;
  }>;
}

const PACKET_STORAGE_KEY = 'rotabrevet_offline_packet_v1';
const QUEUE_STORAGE_KEY = 'rotabrevet_offline_queue_v1';

function generateIdempotencyUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const FiscalOfflineConsole: React.FC<Props> = ({ data, session, onRefresh }) => {
  const activeEvents = useMemo(
    () => data.events.filter((e) => e.status === 'in_operation' || e.status === 'published'),
    [data.events],
  );

  const [selectedEventId, setSelectedEventId] = useState<string>(
    activeEvents[0]?.id ?? data.events[0]?.id ?? '',
  );
  const [selectedControlId, setSelectedControlId] = useState<string>('');
  const [isOfflineSim, setIsOfflineSim] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [evidenceType, setEvidenceType] = useState<EvidenceRequirement>('cartao_passaporte');
  const [evidenceNote, setEvidenceNote] = useState('');
  const [clockSkewTest, setClockSkewTest] = useState(false);

  // Abandonment / Incident quick modal state
  const [actionRider, setActionRider] = useState<{
    riderId: string;
    bibNumber: string;
    fullName: string;
  } | null>(null);
  const [actionMode, setActionMode] = useState<'incident' | 'abandonment'>('incident');
  const [actionReason, setActionReason] = useState('');

  const [packet, setPacket] = useState<OfflinePacket | null>(() => {
    try {
      const raw = localStorage.getItem(PACKET_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as OfflinePacket) : null;
    } catch {
      return null;
    }
  });

  const [queue, setQueue] = useState<OfflineQueueItem[]>(() => {
    try {
      const raw = localStorage.getItem(QUEUE_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as OfflineQueueItem[]) : [];
    } catch {
      return [];
    }
  });

  const [feedback, setFeedback] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(
    null,
  );
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(queue));
  }, [queue]);

  const currentEvent = useMemo(
    () => data.events.find((e) => e.id === selectedEventId) ?? activeEvents[0] ?? data.events[0],
    [data.events, activeEvents, selectedEventId],
  );

  // Use offline packet controls/riders when offline if downloaded for this event
  const controlsForEvent = useMemo(() => {
    if (isOfflineSim && packet && packet.eventId === currentEvent?.id) {
      return packet.controls;
    }
    return data.controls
      .filter((c) => c.eventId === currentEvent?.id)
      .sort((a, b) => a.cumulativeKm - b.cumulativeKm);
  }, [isOfflineSim, packet, currentEvent?.id, data.controls]);

  useEffect(() => {
    if (controlsForEvent.length > 0 && !controlsForEvent.some((c) => c.id === selectedControlId)) {
      const preferred =
        controlsForEvent.find((c) => c.type !== 'largada') ?? controlsForEvent[0];
      setSelectedControlId(preferred.id);
    }
  }, [controlsForEvent, selectedControlId]);

  const selectedControl = controlsForEvent.find((c) => c.id === selectedControlId);

  const rosterForEvent = useMemo(() => {
    if (isOfflineSim && packet && packet.eventId === currentEvent?.id) {
      return packet.riders;
    }
    const regs = data.registrations.filter(
      (r: Registration) => r.eventId === currentEvent?.id && r.status !== 'cancelled',
    );
    return regs.map((r) => {
      const rider = data.riders.find((rd: RiderProfile) => rd.id === r.riderId);
      return {
        riderId: r.riderId,
        bibNumber: r.bibNumber,
        fullName: rider?.fullName ?? 'Ciclista',
        category: r.category,
      };
    });
  }, [isOfflineSim, packet, currentEvent?.id, data.registrations, data.riders]);

  const filteredRoster = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return rosterForEvent;
    return rosterForEvent.filter(
      (r) =>
        r.bibNumber.toLowerCase().includes(q) ||
        r.fullName.toLowerCase().includes(q) ||
        `qr-${r.bibNumber}`.includes(q),
    );
  }, [rosterForEvent, searchQuery]);

  const handleDownloadPacket = () => {
    if (!currentEvent) return;
    const nextPacket: OfflinePacket = {
      downloadedAtUtc: new Date().toISOString(),
      eventId: currentEvent.id,
      eventName: currentEvent.name,
      timezone: currentEvent.timezone,
      controls: data.controls
        .filter((c) => c.eventId === currentEvent.id)
        .sort((a, b) => a.cumulativeKm - b.cumulativeKm),
      riders: data.registrations
        .filter((r) => r.eventId === currentEvent.id && r.status !== 'cancelled')
        .map((r) => ({
          riderId: r.riderId,
          bibNumber: r.bibNumber,
          fullName: data.riders.find((rd) => rd.id === r.riderId)?.fullName ?? 'Ciclista',
          category: r.category,
        })),
    };
    localStorage.setItem(PACKET_STORAGE_KEY, JSON.stringify(nextPacket));
    setPacket(nextPacket);
    setFeedback({
      type: 'ok',
      text: `Pacote offline armazenado (${nextPacket.controls.length} controles, ${nextPacket.riders.length} ciclistas).`,
    });
  };

  const handleRevokePacket = () => {
    localStorage.removeItem(PACKET_STORAGE_KEY);
    setPacket(null);
    setFeedback({ type: 'warn', text: 'Pacote offline revogado deste dispositivo.' });
  };

  const handleRecordPassage = async (rider: {
    riderId: string;
    bibNumber: string;
    fullName: string;
  }) => {
    if (!currentEvent || !selectedControl) return;
    setFeedback(null);

    const idempotencyKey = generateIdempotencyUuid();
    // Simulate clock skew (+48h) if test toggle active (Section 15 Offline test!)
    const deviceTime = clockSkewTest
      ? new Date(Date.now() + 48 * 3600_000).toISOString()
      : new Date().toISOString();

    if (isOfflineSim) {
      const item: OfflineQueueItem = {
        idempotencyKey,
        eventId: currentEvent.id,
        controlId: selectedControl.id,
        riderId: rider.riderId,
        bibNumber: rider.bibNumber,
        riderName: rider.fullName,
        deviceTimestampUtc: deviceTime,
        deviceId: session.deviceId,
        fiscalName: session.actorName,
        evidenceType,
        evidenceNote: evidenceNote || `Registro offline em ${selectedControl.name}`,
        status: 'queued',
      };
      setQueue((prev) => [item, ...prev]);
      setEvidenceNote('');
      setFeedback({
        type: 'warn',
        text: `Passagem de #${rider.bibNumber} (${rider.fullName}) salva na fila offline (UUID ${idempotencyKey.slice(0, 8)}).`,
      });
      return;
    }

    try {
      const res = await apiRequest<{ status: string; message: string }>(
        `/api/events/${currentEvent.id}/controls/${selectedControl.id}/passages`,
        session,
        {
          method: 'POST',
          body: JSON.stringify({
            riderId: rider.riderId,
            idempotencyKey,
            deviceTimestampUtc: deviceTime,
            origin: 'qr_scan',
            evidenceType,
            evidenceNote: evidenceNote || `Passagem em ${selectedControl.name}`,
          }),
        },
      );
      setEvidenceNote('');
      await onRefresh();
      setFeedback({
        type: res.message.includes('sinalização') ? 'warn' : 'ok',
        text: `#${rider.bibNumber} ${rider.fullName}: ${res.message}`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Erro ao registrar passagem.',
      });
    }
  };

  const handleSyncQueue = async () => {
    if (!currentEvent) return;
    const pendingItems = queue.filter(
      (q) => q.status === 'queued' || q.status === 'conflict',
    );
    if (pendingItems.length === 0) return;

    setSyncing(true);
    setFeedback(null);
    try {
      const byEvent = new Map<string, OfflineQueueItem[]>();
      for (const item of pendingItems) {
        const list = byEvent.get(item.eventId) ?? [];
        list.push(item);
        byEvent.set(item.eventId, list);
      }

      const outcomeMap = new Map<string, { status: string; message: string }>();
      for (const [evId, items] of byEvent.entries()) {
        const res = await apiRequest<{
          outcomes: Array<{ idempotencyKey: string; status: string; message: string }>;
        }>(`/api/events/${evId}/passages/sync-batch`, session, {
          method: 'POST',
          body: JSON.stringify({ items }),
        });
        for (const o of res.outcomes) {
          outcomeMap.set(o.idempotencyKey, { status: o.status, message: o.message });
        }
      }

      setQueue((prev) =>
        prev.map((q) => {
          const out = outcomeMap.get(q.idempotencyKey);
          if (!out) return q;
          return {
            ...q,
            status:
              out.status === 'created'
                ? 'synced'
                : out.status === 'duplicate_idempotent'
                  ? 'duplicate_idempotent'
                  : 'conflict',
            serverMessage: out.message,
          };
        }),
      );
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: `Sincronização concluída para ${pendingItems.length} operação(ões) com garantia de idempotência.`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Falha na sincronização offline.',
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleRequeueForIdempotencyTest = (item: OfflineQueueItem) => {
    setQueue((prev) =>
      prev.map((q) =>
        q.idempotencyKey === item.idempotencyKey ? { ...q, status: 'queued' } : q,
      ),
    );
    setFeedback({
      type: 'warn',
      text: `Registro ${item.idempotencyKey.slice(0, 8)} recolocado na fila para testar reenvio idempotente sem duplicação.`,
    });
  };

  const handleSubmitIncidentOrAbandonment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentEvent || !actionRider) return;
    try {
      if (actionMode === 'incident') {
        await apiRequest(`/api/events/${currentEvent.id}/incidents`, session, {
          method: 'POST',
          body: JSON.stringify({
            riderId: actionRider.riderId,
            controlId: selectedControl?.id,
            severity: 'observacao',
            description: actionReason,
          }),
        });
        setFeedback({ type: 'ok', text: `Ocorrência registrada para #${actionRider.bibNumber}.` });
      } else {
        await apiRequest(`/api/events/${currentEvent.id}/abandonments`, session, {
          method: 'POST',
          body: JSON.stringify({
            riderId: actionRider.riderId,
            locationLabel: selectedControl?.name || 'Em rota',
            reason: actionReason,
          }),
        });
        setFeedback({ type: 'warn', text: `Abandono (DNF) registrado para #${actionRider.bibNumber}.` });
      }
      setActionRider(null);
      setActionReason('');
      await onRefresh();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Erro ao registrar ocorrência/abandono.',
      });
    }
  };

  const pendingQueueCount = queue.filter((q) => q.status === 'queued').length;

  return (
    <div className="space-y-6">
      {/* High-Contrast Field Operation Top Control Bar */}
      <div className="border-2 border-slate-900 bg-white rounded-xl p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h2 className="text-xl font-bold font-display text-slate-900">
              Operação de Controle em Campo
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Interface de alto contraste para uso externo · Registros append-only com chave UUID idempotente.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => setIsOfflineSim((v) => !v)}
              className={`inline-flex items-center gap-2 px-4 min-h-[44px] rounded-lg text-sm font-semibold border-2 transition-colors cursor-pointer whitespace-nowrap ${
                isOfflineSim
                  ? 'bg-amber-100 border-amber-700 text-amber-950'
                  : 'bg-emerald-50 border-emerald-700 text-emerald-950'
              }`}
            >
              {isOfflineSim ? <WifiOff className="w-4 h-4" /> : <Wifi className="w-4 h-4" />}
              <span>{isOfflineSim ? 'Modo Offline (Sem Rede)' : 'Conectado (Online)'}</span>
            </button>

            <button
              type="button"
              onClick={handleDownloadPacket}
              className="inline-flex items-center gap-2 px-4 min-h-[44px] rounded-lg bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              <Download className="w-4 h-4" />
              <span>Baixar Pacote Offline</span>
            </button>

            {pendingQueueCount > 0 && !isOfflineSim && (
              <button
                type="button"
                disabled={syncing}
                onClick={handleSyncQueue}
                className="inline-flex items-center gap-2 px-4 min-h-[44px] rounded-lg bg-blue-700 text-white text-sm font-semibold hover:bg-blue-800 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
                <span>Sincronizar Fila ({pendingQueueCount})</span>
              </button>
            )}
          </div>
        </div>

        {/* Event & Control Selectors */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-4 border-t border-slate-200">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Evento</label>
            <select
              value={currentEvent?.id ?? ''}
              onChange={(e) => setSelectedEventId(e.target.value)}
              className="w-full min-h-[44px] px-3 text-sm font-medium border border-slate-400 rounded-lg bg-white text-slate-900"
            >
              {data.events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.name} ({ev.dateLocal})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Ponto de Controle Atribuído
            </label>
            <select
              value={selectedControlId}
              onChange={(e) => setSelectedControlId(e.target.value)}
              className="w-full min-h-[44px] px-3 text-sm font-medium border border-slate-400 rounded-lg bg-white text-slate-900"
            >
              {controlsForEvent.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.cumulativeKm} km) {c.isSecret ? '[SECRETO]' : ''}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Evidência do Controle
            </label>
            <select
              value={evidenceType}
              onChange={(e) => setEvidenceType(e.target.value as EvidenceRequirement)}
              className="w-full min-h-[44px] px-3 text-sm font-medium border border-slate-400 rounded-lg bg-white text-slate-900"
            >
              <option value="cartao_passaporte">Cartão / Passaporte carimbado</option>
              <option value="qr_digital">Leitura QR Digital</option>
              <option value="foto_recibo">Foto / Recibo comercial</option>
              <option value="assinatura_fiscal">Assinatura do Fiscal</option>
              <option value="gps_complementar">GPS complementar</option>
            </select>
          </div>
        </div>

        {selectedControl && currentEvent && (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 text-xs text-slate-700">
            <div>
              <strong>Janela oficial:</strong>{' '}
              <span className="font-mono tabular-nums">
                {formatUtcInTimezone(selectedControl.openTimeUtc, currentEvent.timezone)} até{' '}
                {formatUtcInTimezone(selectedControl.closeTimeUtc, currentEvent.timezone)}
              </span>{' '}
              · {selectedControl.instructions}
            </div>
            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={clockSkewTest}
                onChange={(e) => setClockSkewTest(e.target.checked)}
                className="w-4 h-4"
              />
              <span>Simular relógio +48h (teste de anomalia)</span>
            </label>
          </div>
        )}
      </div>

      {feedback && (
        <div
          className={`p-4 rounded-xl border-2 text-sm font-medium flex items-start gap-2.5 ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-700 text-emerald-950'
              : feedback.type === 'warn'
                ? 'bg-amber-50 border-amber-700 text-amber-950'
                : 'bg-red-50 border-red-700 text-red-950'
          }`}
        >
          {feedback.type === 'ok' ? (
            <CheckCircle2 className="w-5 h-5 shrink-0" />
          ) : feedback.type === 'warn' ? (
            <AlertTriangle className="w-5 h-5 shrink-0" />
          ) : (
            <XCircle className="w-5 h-5 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left/Center: Rapid Rider Lookup & Large Tap Registration */}
        <div className="lg:col-span-2 space-y-4">
          <div className="border border-slate-300 bg-white rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="flex-1">
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Identificar Ciclista (QR, Nº de Peito ou Nome)
                </label>
                <div className="relative">
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Digite nº 101, nome ou código QR-101..."
                    className="w-full min-h-[48px] pl-3.5 pr-10 text-base border-2 border-slate-300 rounded-lg"
                  />
                  <QrCode className="w-5 h-5 text-slate-500 absolute right-3 top-3.5" />
                </div>
              </div>
              <div className="sm:w-64">
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Observação / Recibo
                </label>
                <input
                  type="text"
                  value={evidenceNote}
                  onChange={(e) => setEvidenceNote(e.target.value)}
                  placeholder="Opcional (ex.: carimbo ok)"
                  className="w-full min-h-[48px] px-3.5 text-sm border-2 border-slate-300 rounded-lg"
                />
              </div>
            </div>

            {filteredRoster.length === 0 ? (
              <p className="text-sm text-slate-600 py-6 text-center">
                Nenhum ciclista encontrado para "{searchQuery}".
              </p>
            ) : (
              <div className="divide-y divide-slate-200">
                {filteredRoster.map((rider) => {
                  const alreadyPassed = data.passages.some(
                    (p) =>
                      p.eventId === currentEvent?.id &&
                      p.controlId === selectedControl?.id &&
                      p.riderId === rider.riderId,
                  );

                  return (
                    <div
                      key={rider.riderId}
                      className="py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div>
                        <div className="flex items-baseline gap-2.5">
                          <span className="font-mono text-lg font-bold tabular-nums text-slate-900">
                            #{rider.bibNumber}
                          </span>
                          <span className="text-base font-semibold text-slate-900">
                            {rider.fullName}
                          </span>
                        </div>
                        <div className="text-xs text-slate-600 mt-0.5">
                          {rider.category} ·{' '}
                          {alreadyPassed
                            ? 'Já possui passagem neste controle (novo registro gera alerta de duplicidade)'
                            : 'Aguardando passagem'}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleRecordPassage(rider)}
                          className="min-h-[48px] px-5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap"
                        >
                          {isOfflineSim ? 'Salvar Offline' : 'Registrar Passagem'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActionRider(rider);
                            setActionMode('incident');
                            setActionReason('');
                          }}
                          className="min-h-[48px] px-3.5 rounded-lg border border-slate-300 hover:bg-slate-100 text-slate-800 text-xs font-semibold cursor-pointer"
                        >
                          Ocorrência
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActionRider(rider);
                            setActionMode('abandonment');
                            setActionReason('');
                          }}
                          className="min-h-[48px] px-3.5 rounded-lg border border-red-300 hover:bg-red-50 text-red-800 text-xs font-semibold cursor-pointer"
                        >
                          Abandono
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right: Offline Packet & Sync Queue */}
        <div className="space-y-4">
          <div className="border border-slate-300 bg-white rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Pacote Offline Local</h3>
              {packet && (
                <button
                  type="button"
                  onClick={handleRevokePacket}
                  className="text-xs text-red-700 hover:underline cursor-pointer"
                >
                  Revogar pacote
                </button>
              )}
            </div>
            {packet ? (
              <div className="text-xs text-slate-700 space-y-1">
                <p className="font-semibold text-slate-900">{packet.eventName}</p>
                <p className="font-mono text-slate-500">
                  Baixado em {formatUtcInTimezone(packet.downloadedAtUtc, packet.timezone)}
                </p>
                <p>
                  {packet.controls.length} controles · {packet.riders.length} ciclistas em cache local
                </p>
              </div>
            ) : (
              <p className="text-xs text-slate-500">
                Nenhum pacote baixado neste dispositivo. Clique em "Baixar Pacote Offline" antes de ir para áreas sem cobertura.
              </p>
            )}
          </div>

          <div className="border border-slate-300 bg-white rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                Fila de Sincronização ({queue.length})
              </h3>
              {queue.length > 0 && (
                <button
                  type="button"
                  onClick={() => setQueue((prev) => prev.filter((q) => q.status === 'queued'))}
                  className="text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
                >
                  Limpar sincronizados
                </button>
              )}
            </div>

            {queue.length === 0 ? (
              <p className="text-xs text-slate-500">
                Fila vazia. Operações salvas em Modo Offline aparecerão aqui com chave UUID idempotente.
              </p>
            ) : (
              <ul className="divide-y divide-slate-200 text-xs">
                {queue.map((item) => (
                  <li key={item.idempotencyKey} className="py-3 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900">
                        #{item.bibNumber} {item.riderName}
                      </span>
                      <span
                        className={`font-semibold ${
                          item.status === 'synced'
                            ? 'text-emerald-700'
                            : item.status === 'duplicate_idempotent'
                              ? 'text-blue-700'
                              : item.status === 'conflict'
                                ? 'text-red-700'
                                : 'text-amber-800'
                        }`}
                      >
                        {item.status === 'queued'
                          ? 'Aguardando rede'
                          : item.status === 'synced'
                            ? 'Sincronizado'
                            : item.status === 'duplicate_idempotent'
                              ? 'Idempotente (sem duplicar)'
                              : 'Conflito'}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-slate-500">
                      UUID: {item.idempotencyKey.slice(0, 13)} · {item.deviceTimestampUtc.slice(11, 19)}Z
                    </div>
                    {item.serverMessage && (
                      <p className="text-slate-600">{item.serverMessage}</p>
                    )}
                    {(item.status === 'synced' || item.status === 'duplicate_idempotent') && (
                      <button
                        type="button"
                        onClick={() => handleRequeueForIdempotencyTest(item)}
                        className="text-blue-700 hover:underline font-medium cursor-pointer"
                      >
                        Testar reenvio com mesma chave
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* Modal for Incident / Abandonment */}
      {actionRider && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSubmitIncidentOrAbandonment}
            className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 space-y-4"
          >
            <h3 className="text-base font-bold text-slate-900">
              {actionMode === 'incident' ? 'Registrar Ocorrência' : 'Registrar Abandono (DNF)'} · #
              {actionRider.bibNumber} {actionRider.fullName}
            </h3>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {actionMode === 'incident' ? 'Descrição da ocorrência / infração' : 'Motivo informado pelo ciclista'}
              </label>
              <textarea
                required
                rows={3}
                value={actionReason}
                onChange={(e) => setActionReason(e.target.value)}
                placeholder={
                  actionMode === 'incident'
                    ? 'Ex.: Sem lanterna traseira ligada no trecho noturno.'
                    : 'Ex.: Problema mecânico irreversível no Km 118.'
                }
                className="w-full p-3 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setActionRider(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 hover:text-slate-900 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs font-semibold bg-slate-900 text-white rounded-lg hover:bg-slate-800 cursor-pointer"
              >
                Confirmar Registro
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
