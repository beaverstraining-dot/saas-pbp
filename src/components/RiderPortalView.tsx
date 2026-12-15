import React, { useEffect, useState } from 'react';
import { Award, CheckCircle2, Clock, Download, Shield, AlertCircle } from 'lucide-react';
import type { ApiSession, BootstrapData } from '../lib/api.ts';
import { apiRequest } from '../lib/api.ts';
import { formatMinutesToDuration, formatUtcInTimezone } from '../shared/brmRules.ts';
import type { QualificationEvaluation } from '../shared/types.ts';

interface Props {
  data: BootstrapData;
  session: ApiSession;
  activeRiderId: string;
  onChangeRider: (riderId: string) => void;
  onRefresh: () => Promise<void>;
}

function DeterministicQrSvg({ value }: { value: string }) {
  // Renders a crisp deterministic 11x11 visual QR matrix for the rider's digital passport
  const size = 11;
  const cells: boolean[] = [];
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const isCorner =
        (x < 3 && y < 3) || (x >= size - 3 && y < 3) || (x < 3 && y >= size - 3);
      if (isCorner) {
        const border = x === 0 || y === 0 || x === 2 || y === 2 || x === size - 1 || y === size - 1 || x === size - 3 || y === size - 3;
        cells.push(border || (x === 1 && y === 1) || (x === size - 2 && y === 1) || (x === 1 && y === size - 2));
      } else {
        const bit = ((hash >> ((x * 7 + y * 13) % 24)) ^ (x + y)) & 1;
        cells.push(bit === 1);
      }
    }
  }

  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      className="w-24 h-24 bg-white p-1.5 border border-slate-300 rounded-lg shrink-0"
      role="img"
      aria-label={`QR Code do passaporte ${value}`}
    >
      {cells.map((filled, idx) => {
        if (!filled) return null;
        const x = idx % size;
        const y = Math.floor(idx / size);
        return <rect key={idx} x={x} y={y} width="1" height="1" fill="#0f172a" />;
      })}
    </svg>
  );
}

export const RiderPortalView: React.FC<Props> = ({
  data,
  session,
  activeRiderId,
  onChangeRider,
  onRefresh,
}) => {
  const rider = data.riders.find((r) => r.id === activeRiderId) ?? data.riders[0];
  const [edition, setEdition] = useState<'PBP-2027' | 'SR-2026'>('PBP-2027');
  const [qualification, setQualification] = useState<QualificationEvaluation>(
    data.qualifications.pbp2027,
  );
  const [marketingOptIn, setMarketingOptIn] = useState(rider?.marketingOptIn ?? false);
  const [emergencyName, setEmergencyName] = useState(rider?.emergencyContactName ?? '');
  const [emergencyPhone, setEmergencyPhone] = useState(rider?.emergencyContactPhone ?? '');
  const [savingLgpd, setSavingLgpd] = useState(false);
  const [lgpdMsg, setLgpdMsg] = useState<string | null>(null);

  useEffect(() => {
    setMarketingOptIn(rider?.marketingOptIn ?? false);
    setEmergencyName(rider?.emergencyContactName ?? '');
    setEmergencyPhone(rider?.emergencyContactPhone ?? '');
  }, [rider]);

  useEffect(() => {
    let active = true;
    apiRequest<{ qualification: QualificationEvaluation }>(
      `/api/riders/${activeRiderId}/qualifications/${edition}`,
      session,
    )
      .then((res) => {
        if (active) setQualification(res.qualification);
      })
      .catch(() => {
        if (active) {
          setQualification(
            edition === 'PBP-2027' ? data.qualifications.pbp2027 : data.qualifications.sr2026,
          );
        }
      });
    return () => {
      active = false;
    };
  }, [activeRiderId, edition, data.qualifications, session]);

  const riderResults = data.results.filter((r) => r.riderId === rider?.id);
  const riderRegs = data.registrations.filter((r) => r.riderId === rider?.id);

  const handleSaveLgpd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rider) return;
    setSavingLgpd(true);
    setLgpdMsg(null);
    try {
      await apiRequest(`/api/riders/${rider.id}/consents`, session, {
        method: 'PATCH',
        body: JSON.stringify({
          marketingOptIn,
          emergencyContactName: emergencyName,
          emergencyContactPhone: emergencyPhone,
        }),
      });
      await onRefresh();
      setLgpdMsg('Preferências LGPD e contato de emergência atualizados.');
    } catch (err) {
      setLgpdMsg(err instanceof Error ? err.message : 'Erro ao atualizar preferências.');
    } finally {
      setSavingLgpd(false);
    }
  };

  const handleExportPersonalData = () => {
    if (!rider) return;
    const payload = {
      exportedAtUtc: new Date().toISOString(),
      lgpdNotice: 'Exportação de dados pessoais conforme Art. 18 da LGPD.',
      profile: rider,
      registrations: riderRegs,
      results: riderResults,
      qualifications: qualification,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lgpd_dados_${rider.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const buckets: Array<200 | 300 | 400 | 600> = [200, 300, 400, 600];

  return (
    <div className="space-y-8">
      {/* Rider Selector & Profile Header */}
      <div className="border border-slate-200 bg-white rounded-xl p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold font-display text-slate-900">
            Portal do Ciclista · {rider?.fullName}
          </h2>
          <p className="text-xs text-slate-600 mt-1">
            {rider?.cityState} · Clube base: {rider?.clubAffiliation} · Nasc.:{' '}
            <span className="font-mono">{rider?.birthDate}</span> · Retenção LGPD até{' '}
            <span className="font-mono">{rider?.retentionPolicyUntil}</span>
          </p>
        </div>
        <div className="flex items-center gap-3">
          <label className="text-xs font-medium text-slate-600 whitespace-nowrap">
            Perfil do ciclista:
          </label>
          <select
            value={activeRiderId}
            onChange={(e) => onChangeRider(e.target.value)}
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
          >
            {data.riders.map((r) => (
              <option key={r.id} value={r.id}>
                {r.fullName}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* PBP 2027 & Super Randonneur Qualification Tracker (RF-022 / US-05) */}
      <section className="border border-slate-200 bg-white rounded-xl p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 pb-4">
          <div>
            <div className="flex items-center gap-2">
              <Award className="w-5 h-5 text-blue-700" />
              <h3 className="text-base font-bold font-display text-slate-900">
                Acompanhamento de Qualificação ({edition})
              </h3>
            </div>
            <p className="text-xs text-slate-600 mt-1">
              Janela normativa: <span className="font-mono">{qualification.windowStart}</span> até{' '}
              <span className="font-mono">{qualification.windowEnd}</span> · Idade na data-alvo:{' '}
              <span className="font-mono tabular-nums">{qualification.ageAtTargetDate} anos</span>
            </p>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
            <button
              type="button"
              onClick={() => setEdition('PBP-2027')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                edition === 'PBP-2027'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              PBP 2027
            </button>
            <button
              type="button"
              onClick={() => setEdition('SR-2026')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                edition === 'SR-2026'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Super Randonneur 2026
            </button>
          </div>
        </div>

        {/* Status Banner */}
        <div
          className={`p-4 rounded-xl border text-sm flex items-start gap-3 ${
            qualification.state === 'Série completa'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
              : qualification.state === 'Não elegível'
                ? 'bg-red-50 border-red-200 text-red-950'
                : 'bg-slate-50 border-slate-200 text-slate-900'
          }`}
        >
          {qualification.state === 'Série completa' ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
          ) : qualification.state === 'Não elegível' ? (
            <AlertCircle className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
          ) : (
            <Clock className="w-5 h-5 text-blue-700 shrink-0 mt-0.5" />
          )}
          <div>
            <p className="font-semibold">Estado atual: {qualification.state}</p>
            <p className="text-xs text-slate-700 mt-1">{qualification.justification}</p>
          </div>
        </div>

        {/* 200 / 300 / 400 / 600 Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {buckets.map((bucket) => {
            const item = qualification.selectedItems.find((i) => i.bucketKm === bucket);
            return (
              <div
                key={bucket}
                className={`border rounded-xl p-4 ${
                  item?.homologationStatus === 'homologated'
                    ? 'border-emerald-300 bg-emerald-50/40'
                    : item
                      ? 'border-amber-300 bg-amber-50/40'
                      : 'border-slate-200 bg-slate-50/50'
                }`}
              >
                <div className="flex items-baseline justify-between">
                  <span className="font-display text-lg font-bold tabular-nums text-slate-900">
                    BRM {bucket} km
                  </span>
                  <span
                    className={`text-xs font-semibold ${
                      item?.homologationStatus === 'homologated'
                        ? 'text-emerald-700'
                        : item
                          ? 'text-amber-800'
                          : 'text-slate-500'
                    }`}
                  >
                    {item?.homologationStatus === 'homologated'
                      ? 'Homologado'
                      : item
                        ? 'Pendente ACP'
                        : 'Faltante'}
                  </span>
                </div>

                {item ? (
                  <div className="mt-3 text-xs text-slate-700 space-y-1">
                    <p className="font-medium text-slate-900">{item.eventName}</p>
                    <p className="font-mono text-slate-500">{item.dateLocal}</p>
                    {item.substitutedFromKm && (
                      <p className="text-blue-700 font-medium">
                        Substituído por BRM {item.substitutedFromKm} km (RN-011)
                      </p>
                    )}
                    <p className="font-mono text-[11px] text-slate-600">
                      {item.officialHomologationNumber
                        ? `Nº Oficial: ${item.officialHomologationNumber}`
                        : `Status interno: ${item.internalStatus} (aguardando retorno oficial)`}
                    </p>
                  </div>
                ) : (
                  <p className="mt-3 text-xs text-slate-500">
                    Nenhum brevet válido alocado para esta faixa na janela.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Active Digital Route Passport & QR (RF-004, excludes secret controls!) */}
      <section className="space-y-4">
        <h3 className="text-base font-bold font-display text-slate-900">
          Passaporte Digital e Inscrições Ativas
        </h3>
        {riderRegs.length === 0 ? (
          <div className="border border-slate-200 bg-white rounded-xl p-6 text-sm text-slate-500">
            Ciclista não possui inscrições registradas no momento.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {riderRegs.map((reg) => {
              const ev = data.events.find((e) => e.id === reg.eventId);
              if (!ev) return null;
              const visibleControls = data.controls
                .filter((c) => c.eventId === ev.id && !c.isSecret)
                .sort((a, b) => a.cumulativeKm - b.cumulativeKm);

              return (
                <div
                  key={reg.id}
                  className="border border-slate-200 bg-white rounded-xl p-5 flex flex-col sm:flex-row gap-4"
                >
                  <DeterministicQrSvg value={`ROTABREVET:${ev.id}:${reg.bibNumber}:${rider?.id}`} />
                  <div className="flex-1 min-w-0 space-y-2">
                    <div className="flex items-baseline justify-between gap-2">
                      <h4 className="font-semibold text-slate-900 truncate">{ev.name}</h4>
                      <span className="font-mono font-bold text-sm text-blue-700 shrink-0">
                        #{reg.bibNumber}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600">
                      {ev.dateLocal} · {ev.startTimeLocal} · {reg.category} ·{' '}
                      {ev.context === 'brm' ? 'Passaporte BRM' : 'Comprovante Amador'}
                    </p>
                    <div className="pt-2 border-t border-slate-100 space-y-1">
                      <p className="text-[11px] font-semibold text-slate-500">
                        Controles divulgados (controles secretos são ocultos):
                      </p>
                      <div className="text-xs text-slate-700 space-y-0.5">
                        {visibleControls.map((c) => (
                          <div key={c.id} className="flex justify-between gap-2 font-mono text-[11px]">
                            <span className="truncate">{c.name}</span>
                            <span className="shrink-0 text-slate-500">
                              {formatUtcInTimezone(c.openTimeUtc, ev.timezone)}–
                              {formatUtcInTimezone(c.closeTimeUtc, ev.timezone)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Historical Results & Confirmed Homologations (US-04 / RF-021) */}
      <section className="border border-slate-200 bg-white rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700">
          Histórico de Resultados e Homologações Confirmadas (US-04)
        </div>
        {riderResults.length === 0 ? (
          <div className="p-6 text-sm text-slate-500">Sem resultados registrados para este ciclista.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 text-xs text-slate-500">
                <tr>
                  <th className="py-3 px-4">Evento</th>
                  <th className="py-3 px-4">Data</th>
                  <th className="py-3 px-4">Tempo</th>
                  <th className="py-3 px-4">Situação Operacional</th>
                  <th className="py-3 px-4">Nº Oficial / Origem</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {riderResults.map((res) => {
                  const ev = data.events.find((e) => e.id === res.eventId);
                  return (
                    <tr key={res.id}>
                      <td className="py-3 px-4 font-medium text-slate-900">
                        {ev?.name ?? res.eventId}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-600">
                        {ev?.dateLocal ?? '—'}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-xs">
                        {formatMinutesToDuration(res.elapsedMinutes)}
                      </td>
                      <td className="py-3 px-4 text-xs">{res.internalStatus}</td>
                      <td className="py-3 px-4 text-xs">
                        {res.officialHomologationNumber ? (
                          <span className="font-mono font-semibold text-emerald-700">
                            {res.officialHomologationNumber} ({res.homologationSourceEntity})
                          </span>
                        ) : (
                          <span className="text-amber-800">
                            Sem homologação oficial ({res.homologationStatus})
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
      </section>

      {/* LGPD Privacy & Consent Controls (Section 12) */}
      <section className="border border-slate-200 bg-white rounded-xl p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-4">
          <div className="flex items-center gap-2">
            <Shield className="w-5 h-5 text-slate-700" />
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Privacidade, Consentimentos e Direitos LGPD (Seção 12)
              </h3>
              <p className="text-xs text-slate-500">
                Consentimento de marketing separado dos termos obrigatórios · Dados de emergência restritos à equipe autorizada.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleExportPersonalData}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Exportar Meus Dados (JSON)</span>
          </button>
        </div>

        <form onSubmit={handleSaveLgpd} className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Contato de emergência
            </label>
            <input
              type="text"
              value={emergencyName}
              onChange={(e) => setEmergencyName(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Telefone de emergência
            </label>
            <input
              type="text"
              value={emergencyPhone}
              onChange={(e) => setEmergencyPhone(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
            />
          </div>
          <div className="flex items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={marketingOptIn}
                onChange={(e) => setMarketingOptIn(e.target.checked)}
                className="w-4 h-4"
              />
              <span>Aceitar comunicações opcionais</span>
            </label>
            <button
              type="submit"
              disabled={savingLgpd}
              className="px-4 py-2 text-xs font-semibold bg-slate-900 text-white rounded-lg hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              Salvar LGPD
            </button>
          </div>
        </form>
        {lgpdMsg && <p className="text-xs text-emerald-700 font-medium">{lgpdMsg}</p>}
      </section>
    </div>
  );
};
