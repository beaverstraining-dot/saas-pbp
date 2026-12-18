import React, { useState } from 'react';
import { BookOpen, Building2, History, Plus } from 'lucide-react';
import type { ApiSession, BootstrapData } from '../lib/api.ts';
import { apiRequest } from '../lib/api.ts';
import { SaasAdminPanel } from './SaasAdminPanel.tsx';

interface Props {
  data: BootstrapData;
  session: ApiSession;
  isSaasAdmin?: boolean;
  currentUserId?: string;
  onRefresh: () => Promise<void>;
}

export const GovernanceRulesView: React.FC<Props> = ({
  data,
  session,
  isSaasAdmin = false,
  currentUserId = '',
  onRefresh,
}) => {
  const [authorityName, setAuthorityName] = useState<'ACP' | 'Randonneurs Brasil' | 'Organização Local'>('ACP');
  const [scope, setScope] = useState<'BRM' | 'PBP' | 'Super Randonneur' | 'Amador'>('BRM');
  const [versionLabel, setVersionLabel] = useState('ACP-BRM-2027-v2');
  const [effectiveFrom, setEffectiveFrom] = useState('2027-07-01');
  const [sourceUrl, setSourceUrl] = useState('https://www.randonneursbrasil.org/regulamentos/');
  const [formulaNotes, setFormulaNotes] = useState(
    'Atualização de janela sazonal sem afetar eventos históricos.',
  );
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const handlePublishRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      await apiRequest('/api/rules', session, {
        method: 'POST',
        body: JSON.stringify({
          authorityName,
          scope,
          versionLabel,
          effectiveFrom,
          sourceUrl,
          formulaNotes,
        }),
      });
      await onRefresh();
      setMsg(
        `Versão ${versionLabel} publicada. Eventos já encerrados ou configurados mantêm sua versão original pinada (US-07).`,
      );
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Erro ao publicar versão.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8">
      {isSaasAdmin && (
        <SaasAdminPanel
          session={session}
          currentUserId={currentUserId}
          onGlobalChange={onRefresh}
        />
      )}

      {/* Multi-Organization / Tenant Registry */}
      <section className="border border-slate-200 bg-white rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 bg-slate-50 flex items-center gap-2">
          <Building2 className="w-4 h-4 text-slate-700" />
          <h3 className="text-sm font-semibold text-slate-900">
            Organizações / Tenants e Situação de Autorização (RF-001 / RF-002 / RN-001)
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 text-xs text-slate-500">
              <tr>
                <th className="py-3 px-4">Organização</th>
                <th className="py-3 px-4">Sede</th>
                <th className="py-3 px-4">Código ACP</th>
                <th className="py-3 px-4">Entidade / Referência</th>
                <th className="py-3 px-4">Permissões</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 text-xs">
              {data.tenants.map((t) => (
                <tr key={t.id}>
                  <td className="py-3.5 px-4 font-semibold text-slate-900">{t.name}</td>
                  <td className="py-3.5 px-4 text-slate-600">{t.cityState}</td>
                  <td className="py-3.5 px-4 font-mono">{t.acpCode ?? 'Não aplicável'}</td>
                  <td className="py-3.5 px-4 text-slate-600">
                    {t.sanctionEntity} · <span className="font-mono">{t.sanctionReference}</span>
                  </td>
                  <td className="py-3.5 px-4">
                    {t.allowBrm ? (
                      <span className="text-emerald-700 font-semibold">BRM Oficial + Amadoras</span>
                    ) : (
                      <span className="text-slate-700 font-medium">Somente Provas Amadoras</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Versioned Rules Engine (Section 6.1 / US-07) */}
      <section className="space-y-4">
        <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 bg-slate-50 flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">
              Motor de Regras Versionadas (Seção 6.1 / US-07)
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="py-3 px-4">Versão</th>
                  <th className="py-3 px-4">Entidade / Escopo</th>
                  <th className="py-3 px-4">Vigência</th>
                  <th className="py-3 px-4">Estado de Validação</th>
                  <th className="py-3 px-4">Parâmetros e Fórmula</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {data.ruleVersions.map((rv) => (
                  <tr key={rv.id}>
                    <td className="py-3 px-4 font-mono font-semibold text-slate-900">
                      {rv.versionLabel}
                    </td>
                    <td className="py-3 px-4 text-slate-700">
                      {rv.authorityName} · {rv.scope}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-600">
                      {rv.effectiveFrom} → {rv.effectiveUntil ?? 'Indeterminado'}
                    </td>
                    <td className="py-3 px-4 font-medium text-slate-800">{rv.validationState}</td>
                    <td className="py-3 px-4 text-slate-600 max-w-md">
                      {rv.parameters.formulaNotes}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {isSaasAdmin ? (
          <form
            onSubmit={handlePublishRule}
            className="border border-slate-200 bg-white rounded-xl p-6 space-y-4"
          >
            <h4 className="text-sm font-semibold text-slate-900">
              Publicar Nova Versão de Regra sem Alterar Eventos Históricos (US-07)
            </h4>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Entidade</label>
                <select
                  value={authorityName}
                  onChange={(e) =>
                    setAuthorityName(
                      e.target.value as 'ACP' | 'Randonneurs Brasil' | 'Organização Local',
                    )
                  }
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                >
                  <option value="ACP">ACP</option>
                  <option value="Randonneurs Brasil">Randonneurs Brasil</option>
                  <option value="Organização Local">Organização Local</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Escopo</label>
                <select
                  value={scope}
                  onChange={(e) =>
                    setScope(e.target.value as 'BRM' | 'PBP' | 'Super Randonneur' | 'Amador')
                  }
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                >
                  <option value="BRM">BRM</option>
                  <option value="PBP">PBP</option>
                  <option value="Super Randonneur">Super Randonneur</option>
                  <option value="Amador">Amador</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Código da versão
                </label>
                <input
                  type="text"
                  required
                  value={versionLabel}
                  onChange={(e) => setVersionLabel(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Vigência a partir
                </label>
                <input
                  type="date"
                  required
                  value={effectiveFrom}
                  onChange={(e) => setEffectiveFrom(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                />
              </div>
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  URL / Documento fonte
                </label>
                <input
                  type="url"
                  value={sourceUrl}
                  onChange={(e) => setSourceUrl(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Notas normativas
                </label>
                <input
                  type="text"
                  value={formulaNotes}
                  onChange={(e) => setFormulaNotes(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
            </div>
            <div className="flex items-center justify-between pt-2">
              {msg ? <span className="text-xs text-emerald-700 font-medium">{msg}</span> : <span />}
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-blue-700 text-white rounded-lg hover:bg-blue-800 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Publicar Versão</span>
              </button>
            </div>
          </form>
        ) : (
          <div className="border border-slate-200 bg-white rounded-xl p-4 text-xs text-slate-600">
            A publicação de novas versões normativas globais é exclusiva de administradores da
            plataforma SaaS.
          </div>
        )}
      </section>

      {/* Immutable Audit Trail (RF-025) */}
      <section className="border border-slate-200 bg-white rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 bg-slate-50 flex items-center gap-2">
          <History className="w-4 h-4 text-slate-700" />
          <h3 className="text-sm font-semibold text-slate-900">
            Trilha de Auditoria Imutável (RF-025)
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 text-slate-500">
              <tr>
                <th className="py-2.5 px-4">Instante UTC</th>
                <th className="py-2.5 px-4">Ator / Papel</th>
                <th className="py-2.5 px-4">Ação / Entidade</th>
                <th className="py-2.5 px-4">Motivo e Alterações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {data.auditLogs.map((log) => (
                <tr key={log.id}>
                  <td className="py-3 px-4 font-mono text-slate-500 whitespace-nowrap">
                    {log.timestampUtc.slice(0, 19).replace('T', ' ')}Z
                  </td>
                  <td className="py-3 px-4 text-slate-800">
                    <div className="font-semibold">{log.actorName}</div>
                    <div className="text-slate-500">
                      {log.actorRole} · {log.deviceId}
                    </div>
                  </td>
                  <td className="py-3 px-4 font-mono text-slate-800">
                    <div>{log.action}</div>
                    <div className="text-slate-400">
                      {log.entityType}:{log.entityId}
                    </div>
                  </td>
                  <td className="py-3 px-4 text-slate-700">
                    <div>{log.reason}</div>
                    {(log.beforeSummary || log.afterSummary) && (
                      <div className="font-mono text-[11px] text-slate-500 mt-0.5">
                        {log.beforeSummary ? `${log.beforeSummary} → ` : ''}
                        {log.afterSummary}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
