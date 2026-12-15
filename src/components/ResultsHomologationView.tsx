import React, { useMemo, useState } from 'react';
import {
  Calculator,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
  Download,
  ShieldCheck,
} from 'lucide-react';
import type { ApiSession, BootstrapData } from '../lib/api.ts';
import { apiRequest } from '../lib/api.ts';
import { formatMinutesToDuration, formatUtcInTimezone } from '../shared/brmRules.ts';
import type { InternalResultStatus, ResultCalculation } from '../shared/types.ts';

interface Props {
  data: BootstrapData;
  session: ApiSession;
  onRefresh: () => Promise<void>;
}

const INTERNAL_STATUS_LABEL: Record<InternalResultStatus, string> = {
  pending: 'Preliminar (Pendente)',
  approved_by_organizer: 'Validado pelo Organizador',
  dnf: 'Abandono (DNF)',
  dsq: 'Desclassificado (DSQ)',
  rectified: 'Retificado (Auditado)',
};

const HOMOLOGATION_LABEL: Record<string, string> = {
  not_applicable: 'Não aplicável (Amador)',
  not_submitted: 'Não enviado',
  submitted: 'Enviado (Aguardando entidade)',
  questioned: 'Questionado',
  homologated: 'Homologado Oficialmente',
  rejected: 'Rejeitado',
};

export const ResultsHomologationView: React.FC<Props> = ({ data, session, onRefresh }) => {
  const [selectedEventId, setSelectedEventId] = useState<string>(data.events[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Review / Rectify modal state
  const [reviewTarget, setReviewTarget] = useState<ResultCalculation | null>(null);
  const [newStatus, setNewStatus] = useState<InternalResultStatus>('approved_by_organizer');
  const [justification, setJustification] = useState('');
  const [rectifiedFinishLocal, setRectifiedFinishLocal] = useState('');

  // External confirmation modal state
  const [confirmSubId, setConfirmSubId] = useState<string | null>(null);
  const [extProtocol, setExtProtocol] = useState('RB-RET-2027-001');
  const [numberPrefix, setNumberPrefix] = useState('ACP-BR-2027-910');

  const currentEvent = useMemo(
    () => data.events.find((e) => e.id === selectedEventId) ?? data.events[0],
    [data.events, selectedEventId],
  );

  const eventResults = useMemo(
    () => data.results.filter((r) => r.eventId === currentEvent?.id),
    [data.results, currentEvent?.id],
  );

  const eventRevisions = useMemo(
    () => data.resultRevisions.filter((rv) => rv.eventId === currentEvent?.id),
    [data.resultRevisions, currentEvent?.id],
  );

  const eventSubmissions = useMemo(
    () => data.homologations.filter((h) => h.eventId === currentEvent?.id),
    [data.homologations, currentEvent?.id],
  );

  const handleRecalculate = async () => {
    if (!currentEvent) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/events/${currentEvent.id}/results/recalculate`, session, {
        method: 'POST',
      });
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: 'Apuração preliminar recalculada. Verifique pendências e aprove antes de exportar.',
      });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro no recálculo.' });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentEvent || !reviewTarget) return;
    setBusy(true);
    setFeedback(null);
    try {
      let rectifiedFinishUtc: string | undefined;
      if (rectifiedFinishLocal.trim()) {
        rectifiedFinishUtc = new Date(rectifiedFinishLocal).toISOString();
      }
      await apiRequest(
        `/api/events/${currentEvent.id}/results/${reviewTarget.riderId}/review`,
        session,
        {
          method: 'POST',
          body: JSON.stringify({
            newStatus,
            justification,
            rectifiedFinishUtc,
          }),
        },
      );
      setReviewTarget(null);
      setJustification('');
      setRectifiedFinishLocal('');
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: 'Revisão registrada com trilha de auditoria. Passagens originais permanecem preservadas.',
      });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro ao revisar resultado.' });
    } finally {
      setBusy(false);
    }
  };

  const handleExportHomologation = async () => {
    if (!currentEvent) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/events/${currentEvent.id}/homologation/export`, session, {
        method: 'POST',
      });
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: 'Planilha oficial gerada e marcada como enviada. O sistema não declara homologação sem retorno externo.',
      });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro na exportação.' });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmExternal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentEvent || !confirmSubId) return;
    setBusy(true);
    setFeedback(null);
    try {
      await apiRequest(`/api/events/${currentEvent.id}/homologation/confirm`, session, {
        method: 'POST',
        body: JSON.stringify({
          submissionId: confirmSubId,
          externalReferenceCode: extProtocol,
          numberPrefix,
          sourceEntity: 'ACP / Randonneurs Brasil',
        }),
      });
      setConfirmSubId(null);
      await onRefresh();
      setFeedback({
        type: 'ok',
        text: 'Confirmação oficial externa registrada com números ACP verificáveis.',
      });
    } catch (err) {
      setFeedback({ type: 'err', text: err instanceof Error ? err.message : 'Erro ao confirmar retorno.' });
    } finally {
      setBusy(false);
    }
  };

  const downloadCsv = (csvPayload: string, fileName: string) => {
    const blob = new Blob([csvPayload], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      {/* Explicit 3-Stage Pipeline Explanation (Section 1.2 & RN-006/RN-007) */}
      <div className="border border-slate-200 bg-white rounded-xl p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold font-display text-slate-900">
              Apuração de Resultados e Homologação
            </h2>
            <p className="text-xs text-slate-600 mt-1">
              Separação explícita: 1. Resultado Operacional Preliminar → 2. Resultado Validado pelo Organizador → 3. Homologação Oficial (somente após retorno da ACP / Randonneurs Brasil).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <select
              value={currentEvent?.id ?? ''}
              onChange={(e) => setSelectedEventId(e.target.value)}
              className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
            >
              {data.events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy || !currentEvent}
              onClick={handleRecalculate}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              <Calculator className="w-3.5 h-3.5" />
              <span>Recalcular Preliminar</span>
            </button>
            {currentEvent?.context === 'brm' && (
              <button
                type="button"
                disabled={busy}
                onClick={handleExportHomologation}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-700 text-white text-xs font-medium hover:bg-blue-800 cursor-pointer whitespace-nowrap"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>Gerar Planilha ACP/RB</span>
              </button>
            )}
          </div>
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

      {/* Results Table */}
      <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
          <span className="text-xs font-semibold text-slate-700">
            Quadro de Apuração ({currentEvent?.name})
          </span>
          <span className="text-xs font-mono text-slate-500">
            {currentEvent?.context === 'brm'
              ? 'Fluxo BRM com homologação externa'
              : 'Prova amadora (RN-009: sem homologação BRM)'}
          </span>
        </div>

        {eventResults.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Nenhum resultado calculado. Clique em "Recalcular Preliminar" para processar as passagens registradas.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 text-xs text-slate-500">
                <tr>
                  <th className="py-3 px-4">Nº / Ciclista</th>
                  <th className="py-3 px-4">Tempo / Limite</th>
                  <th className="py-3 px-4">Controles</th>
                  <th className="py-3 px-4">Anomalias</th>
                  <th className="py-3 px-4">Resultado Interno</th>
                  <th className="py-3 px-4">Homologação Oficial</th>
                  <th className="py-3 px-4 text-right">Revisão</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {eventResults.map((res) => (
                  <tr key={res.id}>
                    <td className="py-3.5 px-4">
                      <div className="font-semibold text-slate-900">
                        <span className="font-mono">#{res.bibNumber}</span> · {res.riderName}
                      </div>
                      <div className="text-xs text-slate-500">{res.category}</div>
                    </td>
                    <td className="py-3.5 px-4 font-mono tabular-nums text-xs">
                      <div className="font-semibold text-slate-900">
                        {formatMinutesToDuration(res.elapsedMinutes)}
                      </div>
                      <div className="text-slate-500">
                        Máx {formatMinutesToDuration(res.maxAllowedMinutes)}
                      </div>
                    </td>
                    <td className="py-3.5 px-4 text-xs">
                      <div className="font-mono tabular-nums font-medium">
                        {res.controlsPassedCount}/{res.totalRequiredControlsCount}
                      </div>
                      {res.missingControlNames.length > 0 && (
                        <div className="text-amber-700 truncate max-w-[200px]">
                          Faltam: {res.missingControlNames.join(', ')}
                        </div>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-xs">
                      {res.anomalies.length === 0 ? (
                        <span className="text-slate-500">Nenhuma</span>
                      ) : (
                        <span className="text-amber-800 font-medium">
                          {res.anomalies.join(', ')}
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-xs font-medium">
                      <span
                        className={
                          res.internalStatus === 'approved_by_organizer' ||
                          res.internalStatus === 'rectified'
                            ? 'text-emerald-700'
                            : res.internalStatus === 'dnf' || res.internalStatus === 'dsq'
                              ? 'text-red-700'
                              : 'text-amber-700'
                        }
                      >
                        {INTERNAL_STATUS_LABEL[res.internalStatus]}
                      </span>
                    </td>
                    <td className="py-3.5 px-4 text-xs">
                      {res.homologationStatus === 'homologated' ? (
                        <div>
                          <span className="text-emerald-700 font-semibold">
                            {res.officialHomologationNumber}
                          </span>
                          <div className="text-[11px] text-slate-500">
                            {res.homologationSourceEntity}
                          </div>
                        </div>
                      ) : (
                        <span className="text-slate-600">
                          {HOMOLOGATION_LABEL[res.homologationStatus] ?? res.homologationStatus}
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => {
                          setReviewTarget(res);
                          setNewStatus(
                            res.internalStatus === 'pending'
                              ? 'approved_by_organizer'
                              : res.internalStatus,
                          );
                          setJustification('');
                        }}
                        className="px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded-md cursor-pointer"
                      >
                        Revisar / Retificar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Homologation Submissions & External Return Confirmation */}
      {currentEvent?.context === 'brm' && (
        <div className="border border-slate-200 bg-white rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Submissões de Homologação BRM (RF-020 / RN-002 / RN-007)
              </h3>
              <p className="text-xs text-slate-500">
                O SaaS gera a planilha conforme layout vigente e somente marca homologação após retorno verificável da entidade nacional/ACP.
              </p>
            </div>
          </div>

          {eventSubmissions.length === 0 ? (
            <p className="text-xs text-slate-500">
              Nenhuma planilha exportada para este BRM ainda. Aprove pelo menos um resultado e clique em "Gerar Planilha ACP/RB".
            </p>
          ) : (
            <div className="divide-y divide-slate-200">
              {eventSubmissions.map((sub) => (
                <div
                  key={sub.id}
                  className="py-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs"
                >
                  <div>
                    <div className="font-semibold text-slate-900">
                      Lote <span className="font-mono">{sub.id}</span> · {sub.layoutVersion} ·{' '}
                      {sub.riderCount} ciclista(s)
                    </div>
                    <div className="text-slate-600 mt-0.5">
                      Exportado em {formatUtcInTimezone(sub.exportedAtUtc, currentEvent.timezone)} por{' '}
                      {sub.exportedBy} · Status: <strong>{sub.status}</strong>
                      {sub.externalReferenceCode && ` · Protocolo: ${sub.externalReferenceCode}`}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => downloadCsv(sub.csvPayload, `${sub.id}_homologacao.csv`)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 rounded-md text-slate-700 hover:bg-slate-50 font-medium cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Baixar CSV</span>
                    </button>
                    {sub.status !== 'confirmed' && (
                      <button
                        type="button"
                        onClick={() => setConfirmSubId(sub.id)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-700 text-white rounded-md hover:bg-emerald-800 font-medium cursor-pointer"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                        <span>Registrar Retorno Externo</span>
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Revisions Audit Log */}
      {eventRevisions.length > 0 && (
        <div className="border border-slate-200 bg-white rounded-xl p-5 space-y-3">
          <h3 className="text-sm font-semibold text-slate-900">
            Histórico de Retificações Auditadas (RN-008)
          </h3>
          <ul className="divide-y divide-slate-200 text-xs">
            {eventRevisions.map((rev) => {
              const rider = data.riders.find((r) => r.id === rev.riderId);
              return (
                <li key={rev.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <span className="font-semibold text-slate-900">{rider?.fullName}</span>:{' '}
                    {rev.previousStatus} → <strong>{rev.newStatus}</strong> · "{rev.justification}"
                  </div>
                  <span className="font-mono text-slate-500">
                    {rev.revisedBy} · {rev.revisedAtUtc.slice(0, 16).replace('T', ' ')}Z
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Review / Rectification Modal */}
      {reviewTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSubmitReview}
            className="bg-white border border-slate-200 rounded-xl max-w-lg w-full p-6 space-y-4"
          >
            <div>
              <h3 className="text-base font-bold text-slate-900">
                Revisar Resultado · #{reviewTarget.bibNumber} {reviewTarget.riderName}
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                Passagens originais nunca são apagadas; retificações geram nova entidade auditada (RN-008 / RN-015).
              </p>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Decisão do responsável
              </label>
              <select
                value={newStatus}
                onChange={(e) => setNewStatus(e.target.value as InternalResultStatus)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
              >
                <option value="approved_by_organizer">Aprovar resultado (Organizador)</option>
                <option value="rectified">Retificar tempo/passagem (Auditado)</option>
                <option value="dnf">Marcar como Abandono (DNF)</option>
                <option value="dsq">Desclassificar (DSQ)</option>
              </select>
            </div>
            {newStatus === 'rectified' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Novo horário de chegada (opcional, gera nova passagem vinculada)
                </label>
                <input
                  type="datetime-local"
                  value={rectifiedFinishLocal}
                  onChange={(e) => setRectifiedFinishLocal(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Justificativa obrigatória
              </label>
              <textarea
                required
                minLength={5}
                rows={3}
                value={justification}
                onChange={(e) => setJustification(e.target.value)}
                placeholder="Ex.: Passaporte físico conferido com carimbo legível do PC2."
                className="w-full p-3 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setReviewTarget(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 text-xs font-semibold bg-blue-700 text-white rounded-lg hover:bg-blue-800 cursor-pointer"
              >
                Salvar Decisão Auditada
              </button>
            </div>
          </form>
        </div>
      )}

      {/* External Homologation Confirmation Modal */}
      {confirmSubId && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmExternal}
            className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 space-y-4"
          >
            <div>
              <h3 className="text-base font-bold text-slate-900">
                Registrar Retorno Oficial da Entidade (RN-007)
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                Informe o protocolo e os códigos atribuídos externamente pela ACP / Randonneurs Brasil.
              </p>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Protocolo de retorno externo
              </label>
              <input
                type="text"
                required
                value={extProtocol}
                onChange={(e) => setExtProtocol(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Prefixo de número de homologação oficial
              </label>
              <input
                type="text"
                required
                value={numberPrefix}
                onChange={(e) => setNumberPrefix(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmSubId(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 text-xs font-semibold bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 cursor-pointer"
              >
                Confirmar Homologação Oficial
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
