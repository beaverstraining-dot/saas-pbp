import React, { useMemo, useState } from 'react';
import { Calendar, Plus, ShieldAlert, ArrowRight } from 'lucide-react';
import type { BootstrapData, ApiSession } from '../lib/api.ts';
import { apiRequest } from '../lib/api.ts';
import type { EventContext, EventModality, Tenant } from '../shared/types.ts';

interface Props {
  data: BootstrapData;
  session: ApiSession;
  activeTenant: Tenant;
  onSelectEvent: (eventId: string) => void;
  onRefresh: () => Promise<void>;
}

type EventFilter = 'all' | 'brm' | 'amateur' | 'in_operation' | 'closed';

const STATUS_LABEL: Record<string, string> = {
  draft: 'Rascunho',
  published: 'Publicado',
  in_operation: 'Em operação',
  closed: 'Encerrado',
  archived: 'Arquivado',
};

export const EventsDashboardView: React.FC<Props> = ({
  data,
  session,
  activeTenant,
  onSelectEvent,
  onRefresh,
}) => {
  const [filter, setFilter] = useState<EventFilter>('all');
  const [showCreate, setShowCreate] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Create form state
  const [name, setName] = useState('');
  const [context, setContext] = useState<EventContext>(activeTenant.allowBrm ? 'brm' : 'amateur');
  const [modality, setModality] = useState<EventModality>(
    activeTenant.allowBrm ? 'BRM 200' : 'Gravel',
  );
  const [nominalDistanceKm, setNominalDistanceKm] = useState<number>(
    activeTenant.allowBrm ? 200 : 120,
  );
  const [dateLocal, setDateLocal] = useState('2027-03-13');
  const [startTimeLocal, setStartTimeLocal] = useState('06:00');
  const [capacity, setCapacity] = useState(120);
  const [ruleVersionId, setRuleVersionId] = useState(
    activeTenant.allowBrm ? 'rule-acp-brm-2027' : 'rule-amateur-2026',
  );
  const [categoriesText, setCategoriesText] = useState('Elite Masculino, Elite Feminino, Open');
  const [amateurFeeBrl, setAmateurFeeBrl] = useState('150.00');

  const filteredEvents = useMemo(() => {
    return data.events.filter((e) => {
      if (filter === 'brm') return e.context === 'brm';
      if (filter === 'amateur') return e.context === 'amateur';
      if (filter === 'in_operation') return e.status === 'in_operation';
      if (filter === 'closed') return e.status === 'closed';
      return true;
    });
  }, [data.events, filter]);

  const metrics = useMemo(() => {
    const activeOps = data.events.filter((e) => e.status === 'in_operation').length;
    const totalRegs = data.registrations.filter((r) => r.status !== 'cancelled').length;
    const pendingReviews = data.results.filter((r) => r.internalStatus === 'pending').length;
    const homologatedCount = data.results.filter(
      (r) => r.homologationStatus === 'homologated',
    ).length;
    return { activeOps, totalRegs, pendingReviews, homologatedCount };
  }, [data]);

  const handleContextChange = (nextCtx: EventContext) => {
    setContext(nextCtx);
    setErrorMsg(null);
    if (nextCtx === 'brm') {
      setModality('BRM 200');
      setNominalDistanceKm(200);
      setRuleVersionId('rule-acp-brm-2027');
    } else {
      setModality('Gravel');
      setNominalDistanceKm(120);
      setRuleVersionId('rule-amateur-2026');
    }
  };

  const handleCreateEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const feeCents =
        context === 'brm' ? 0 : Math.round(Number(amateurFeeBrl.replace(',', '.')) * 100) || 0;
      const categories =
        context === 'brm'
          ? ['BRM Único']
          : categoriesText
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);

      const res = await apiRequest<{ event: { id: string } }>('/api/events', session, {
        method: 'POST',
        body: JSON.stringify({
          name,
          context,
          modality,
          nominalDistanceKm: Number(nominalDistanceKm),
          dateLocal,
          startTimeLocal,
          timezone: 'America/Sao_Paulo',
          capacity: Number(capacity),
          ruleVersionId,
          categories,
          amateurFeeCents: feeCents,
        }),
      });
      await onRefresh();
      setShowCreate(false);
      setName('');
      onSelectEvent(res.event.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Falha ao cadastrar evento.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* KPI Strip — flat single-elevation surface with hairline dividers */}
      <section aria-label="Resumo operacional" className="grid grid-cols-2 lg:grid-cols-4 border border-slate-200 bg-white rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-5">
          <p className="text-xs font-medium text-slate-500">Eventos Visíveis no Tenant</p>
          <p className="mt-2 text-2xl font-bold font-display tabular-nums text-slate-900">
            {data.events.length}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {metrics.activeOps} em operação agora
          </p>
        </div>
        <div className="p-5">
          <p className="text-xs font-medium text-slate-500">Inscrições Ativas</p>
          <p className="mt-2 text-2xl font-bold font-display tabular-nums text-slate-900">
            {metrics.totalRegs}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Isolamento: {activeTenant.name}
          </p>
        </div>
        <div className="p-5">
          <p className="text-xs font-medium text-slate-500">Apurações Pendentes</p>
          <p className="mt-2 text-2xl font-bold font-display tabular-nums text-amber-700">
            {metrics.pendingReviews}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Exigem revisão auditada antes do envio
          </p>
        </div>
        <div className="p-5">
          <p className="text-xs font-medium text-slate-500">Homologações Confirmadas</p>
          <p className="mt-2 text-2xl font-bold font-display tabular-nums text-emerald-700">
            {metrics.homologatedCount}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Somente retorno oficial ACP/RB
          </p>
        </div>
      </section>

      {/* Regulatory Separation Notice */}
      <div className="border border-slate-200 bg-white rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="text-sm text-slate-700">
          <span className="font-semibold text-slate-900">Status de Sanção e Conformidade:</span>{' '}
          {activeTenant.allowBrm ? (
            <>
              {activeTenant.name} · Código ACP <span className="font-mono tabular-nums">{activeTenant.acpCode}</span> · Autorizada para BRM oficial ({activeTenant.sanctionReference}). Cobrança SaaS desabilitada em BRM (RN-018).
            </>
          ) : (
            <>
              {activeTenant.name} · Organização Amadora (sem código ACP). Provas cadastradas não geram homologação BRM nem qualificação PBP (RN-001 / RN-009).
            </>
          )}
        </div>
        <button
          type="button"
          onClick={() => {
            setErrorMsg(null);
            setShowCreate((v) => !v);
          }}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[40px] rounded-lg bg-blue-700 text-white text-sm font-medium hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>{showCreate ? 'Fechar formulário' : 'Novo Evento'}</span>
        </button>
      </div>

      {/* Create Event Form */}
      {showCreate && (
        <form
          onSubmit={handleCreateEvent}
          className="border border-slate-200 bg-white rounded-xl p-6 space-y-5"
        >
          <div className="flex items-center justify-between gap-4 border-b border-slate-200 pb-4">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Cadastrar Evento ({activeTenant.name})
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                O evento será vinculado de forma imutável à versão de regulamento selecionada.
              </p>
            </div>
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() => handleContextChange('brm')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  context === 'brm'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                BRM Oficial
              </button>
              <button
                type="button"
                onClick={() => handleContextChange('amateur')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  context === 'amateur'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Prova Amadora
              </button>
            </div>
          </div>

          {context === 'brm' && !activeTenant.allowBrm && (
            <div className="flex items-start gap-3 p-3.5 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800">
              <ShieldAlert className="w-5 h-5 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">Regra RN-001 ativa: Organização não autorizada para BRM</p>
                <p className="text-xs mt-0.5">
                  Você pode testar o envio para validar o bloqueio no servidor, ou alternar para "Prova Amadora".
                </p>
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800">
              {errorMsg}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Nome oficial do evento
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={
                  context === 'brm'
                    ? 'Ex.: BRM 200 km Circuito das Águas'
                    : 'Ex.: Granfondo Serra Gaúcha 140 km'
                }
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">Modalidade</label>
              <select
                value={modality}
                onChange={(e) => {
                  const val = e.target.value as EventModality;
                  setModality(val);
                  if (val.startsWith('BRM ')) {
                    setNominalDistanceKm(Number(val.replace('BRM ', '')));
                  }
                }}
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
              >
                {context === 'brm' ? (
                  <>
                    <option value="BRM 200">BRM 200</option>
                    <option value="BRM 300">BRM 300</option>
                    <option value="BRM 400">BRM 400</option>
                    <option value="BRM 600">BRM 600</option>
                    <option value="BRM 1000">BRM 1000</option>
                  </>
                ) : (
                  <>
                    <option value="Estrada Amadora">Estrada Amadora</option>
                    <option value="Gravel">Gravel</option>
                    <option value="MTB">MTB</option>
                    <option value="Contrarrelógio">Contrarrelógio</option>
                    <option value="Passeio / Desafio">Passeio / Desafio</option>
                  </>
                )}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Distância nominal (km)
              </label>
              <input
                type="number"
                required
                min={20}
                max={1500}
                value={nominalDistanceKm}
                onChange={(e) => setNominalDistanceKm(Number(e.target.value))}
                className="w-full px-3.5 py-2.5 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">Data (local)</label>
              <input
                type="date"
                required
                value={dateLocal}
                onChange={(e) => setDateLocal(e.target.value)}
                className="w-full px-3.5 py-2.5 text-sm font-mono border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Hora de largada (local)
              </label>
              <input
                type="time"
                required
                value={startTimeLocal}
                onChange={(e) => setStartTimeLocal(e.target.value)}
                className="w-full px-3.5 py-2.5 text-sm font-mono border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Versão de regulamento pinada
              </label>
              <select
                value={ruleVersionId}
                onChange={(e) => setRuleVersionId(e.target.value)}
                className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
              >
                {data.ruleVersions.map((rv) => (
                  <option key={rv.id} value={rv.id}>
                    {rv.versionLabel} ({rv.authorityName})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Capacidade de vagas
              </label>
              <input
                type="number"
                min={10}
                max={2000}
                value={capacity}
                onChange={(e) => setCapacity(Number(e.target.value))}
                className="w-full px-3.5 py-2.5 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>

            {context === 'amateur' ? (
              <>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Taxa de inscrição (R$)
                  </label>
                  <input
                    type="text"
                    value={amateurFeeBrl}
                    onChange={(e) => setAmateurFeeBrl(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm font-mono tabular-nums border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>
                <div className="md:col-span-3">
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Categorias configuráveis (separadas por vírgula)
                  </label>
                  <input
                    type="text"
                    value={categoriesText}
                    onChange={(e) => setCategoriesText(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>
              </>
            ) : (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Cobrança SaaS / Taxa (RN-018)
                </label>
                <div className="px-3.5 py-2.5 text-xs text-slate-600 bg-slate-100 border border-slate-200 rounded-lg">
                  Desabilitada para BRM até validação formal
                </div>
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="px-4 py-2 text-sm font-medium text-slate-700 hover:text-slate-900 cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-5 py-2.5 text-sm font-medium bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Salvando...' : 'Publicar Evento e Calcular Controles'}
            </button>
          </div>
        </form>
      )}

      {/* Filter Bar + Events Table */}
      <section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <h2 className="text-lg font-semibold text-slate-900">Calendário e Provas</h2>
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
            {(
              [
                ['all', 'Todos'],
                ['brm', 'BRM Oficial'],
                ['amateur', 'Provas Amadoras'],
                ['in_operation', 'Em Operação'],
                ['closed', 'Encerrados'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  filter === key
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {filteredEvents.length === 0 ? (
          <div className="border border-slate-200 bg-white rounded-xl p-10 text-center">
            <Calendar className="w-8 h-8 text-slate-400 mx-auto mb-3" />
            <p className="text-sm font-medium text-slate-900">Nenhum evento encontrado neste filtro.</p>
            <p className="text-xs text-slate-500 mt-1">
              Ajuste o filtro ou cadastre um novo evento para esta organização.
            </p>
          </div>
        ) : (
          <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                    <th className="py-3 px-4">Evento & Sanção</th>
                    <th className="py-3 px-4">Modalidade</th>
                    <th className="py-3 px-4">Data / Largada</th>
                    <th className="py-3 px-4">Regra Pinada</th>
                    <th className="py-3 px-4 text-right">Inscritos</th>
                    <th className="py-3 px-4">Estado</th>
                    <th className="py-3 px-4 text-right">Ação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-sm">
                  {filteredEvents.map((ev) => {
                    const rule = data.ruleVersions.find((r) => r.id === ev.ruleVersionId);
                    const regCount = data.registrations.filter(
                      (r) => r.eventId === ev.id && r.status !== 'cancelled',
                    ).length;

                    return (
                      <tr key={ev.id} className="hover:bg-slate-50 transition-colors">
                        <td className="py-3.5 px-4">
                          <div className="font-semibold text-slate-900">{ev.name}</div>
                          <div className="text-xs text-slate-500 mt-0.5">
                            {ev.context === 'brm' ? 'BRM Sancionado' : 'Evento Amador'} ·{' '}
                            <span className="font-mono">{ev.sanctionReference}</span>
                          </div>
                        </td>
                        <td className="py-3.5 px-4 text-slate-700 whitespace-nowrap">
                          <span>{ev.modality}</span>
                          <span className="text-slate-400 mx-1.5">·</span>
                          <span className="font-mono tabular-nums">{ev.nominalDistanceKm} km</span>
                        </td>
                        <td className="py-3.5 px-4 font-mono tabular-nums text-xs text-slate-700 whitespace-nowrap">
                          {ev.dateLocal} · {ev.startTimeLocal}
                        </td>
                        <td className="py-3.5 px-4 text-xs text-slate-600 font-mono whitespace-nowrap">
                          {rule?.versionLabel ?? ev.ruleVersionId}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono tabular-nums text-slate-800 whitespace-nowrap">
                          {regCount}/{ev.capacity}
                        </td>
                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <span
                            className={`text-xs font-medium ${
                              ev.status === 'in_operation'
                                ? 'text-emerald-700'
                                : ev.status === 'closed'
                                  ? 'text-slate-600'
                                  : 'text-blue-700'
                            }`}
                          >
                            {STATUS_LABEL[ev.status] ?? ev.status}
                          </span>
                        </td>
                        <td className="py-3.5 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => onSelectEvent(ev.id)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 hover:text-blue-900 hover:bg-blue-50 rounded-md transition-colors cursor-pointer"
                          >
                            <span>Gerenciar</span>
                            <ArrowRight className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
