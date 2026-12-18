import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Building2,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  KeyRound,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  apiRequest,
  type AdminOrganizationSummary,
  type AdminOrganizationsResponse,
  type AdminOverviewResponse,
  type AdminSaasAdminsResponse,
  type AdminUserMembershipSummary,
  type AdminUserSummary,
  type AdminUsersResponse,
  type ApiSession,
} from '../lib/api.ts';

interface Props {
  session: ApiSession;
  currentUserId: string;
  onGlobalChange: () => Promise<void>;
}

type AdminTab = 'overview' | 'organizations' | 'users' | 'admins';
type OrgFilter = 'all' | 'active' | 'suspended' | 'inactive';

function formatOrgStatusLabel(org: AdminOrganizationSummary): string {
  if (org.authorizationStatus === 'suspended') return 'Suspensa';
  if (!org.isActive) return 'Inativa';
  if (org.authorizationStatus === 'authorized_brm') return 'Ativa · BRM Oficial';
  if (org.authorizationStatus === 'pending_validation') return 'Ativa · Em validação';
  return 'Ativa · Somente Amadoras';
}

function formatOrgStatusTone(org: AdminOrganizationSummary): string {
  if (org.authorizationStatus === 'suspended') return 'text-red-700 font-semibold';
  if (!org.isActive) return 'text-slate-500 font-semibold';
  if (org.authorizationStatus === 'authorized_brm') return 'text-emerald-700 font-semibold';
  return 'text-amber-700 font-semibold';
}

function formatMembershipStatusLabel(status: string): string {
  if (status === 'active') return 'Ativo';
  if (status === 'suspended') return 'Suspenso';
  if (status === 'revoked') return 'Revogado';
  if (status === 'invited') return 'Convidado';
  return status;
}

export const SaasAdminPanel: React.FC<Props> = ({
  session,
  currentUserId,
  onGlobalChange,
}) => {
  const [activeTab, setActiveTab] = useState<AdminTab>('overview');
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [orgsData, setOrgsData] = useState<AdminOrganizationsResponse | null>(null);
  const [usersData, setUsersData] = useState<AdminUsersResponse | null>(null);
  const [adminsData, setAdminsData] = useState<AdminSaasAdminsResponse | null>(null);

  // Organizations tab controls
  const [orgFilter, setOrgFilter] = useState<OrgFilter>('all');
  const [orgSearch, setOrgSearch] = useState('');
  const [selectedOrgForAction, setSelectedOrgForAction] = useState<string>('');
  const [orgActionType, setOrgActionType] = useState<'activate' | 'suspend' | 'inactivate'>(
    'suspend',
  );
  const [orgAuthStatus, setOrgAuthStatus] = useState<
    'authorized_brm' | 'amateur_only' | 'pending_validation'
  >('amateur_only');
  const [orgJustification, setOrgJustification] = useState('');
  const [expandedOrgId, setExpandedOrgId] = useState<string | null>(null);

  // Users tab controls
  const [userSearch, setUserSearch] = useState('');
  const [userPage, setUserPage] = useState(1);
  const [assignUserId, setAssignUserId] = useState('');
  const [assignOrgId, setAssignOrgId] = useState('');
  const [assignRoleId, setAssignRoleId] = useState('');
  const [assignOrgRoleId, setAssignOrgRoleId] = useState('');
  const [assignStatus, setAssignStatus] = useState<'active' | 'suspended'>('active');
  const [assignJustification, setAssignJustification] = useState('');

  // Inline membership edit state
  const [editingMembership, setEditingMembership] = useState<{
    membership: AdminUserMembershipSummary;
    userEmail: string;
    roleId: string;
    organizationRoleId: string;
    status: 'active' | 'suspended' | 'revoked';
    justification: string;
  } | null>(null);

  // SaaS Admins tab controls
  const [grantAdminEmail, setGrantAdminEmail] = useState('');
  const [grantAdminJustification, setGrantAdminJustification] = useState('');
  const [adminActionTarget, setAdminActionTarget] = useState<{
    userId: string;
    email: string;
    nextIsActive: boolean;
    justification: string;
  } | null>(null);

  const loadAdminOverviewAndCatalog = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ov, orgs, saas] = await Promise.all([
        apiRequest<AdminOverviewResponse>('/api/admin/overview', session),
        apiRequest<AdminOrganizationsResponse>('/api/admin/organizations', session),
        apiRequest<AdminSaasAdminsResponse>('/api/admin/saas-admins', session),
      ]);
      setOverview(ov);
      setOrgsData(orgs);
      setAdminsData(saas);

      if (!selectedOrgForAction && orgs.organizations[0]) {
        setSelectedOrgForAction(orgs.organizations[0].id);
      }
      if (!assignOrgId && orgs.organizations[0]) {
        setAssignOrgId(orgs.organizations[0].id);
      }
      if (!assignRoleId && orgs.roles[0]) {
        setAssignRoleId(orgs.roles[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao carregar Painel Admin SaaS.');
    } finally {
      setLoading(false);
    }
  }, [session, selectedOrgForAction, assignOrgId, assignRoleId]);

  const loadUsers = useCallback(
    async (pageToLoad: number, searchTerm: string) => {
      try {
        const params = new URLSearchParams({
          page: String(pageToLoad),
          perPage: '15',
        });
        if (searchTerm.trim()) {
          params.set('search', searchTerm.trim());
        }
        const res = await apiRequest<AdminUsersResponse>(
          `/api/admin/users?${params.toString()}`,
          session,
        );
        setUsersData(res);
        setAssignUserId((prev) => prev || res.users[0]?.id || '');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao listar usuários Auth.');
      }
    },
    [session],
  );

  useEffect(() => {
    void loadAdminOverviewAndCatalog();
  }, [loadAdminOverviewAndCatalog]);

  useEffect(() => {
    void loadUsers(userPage, userSearch);
  }, [loadUsers, userPage, userSearch]);

  const filteredOrgs = useMemo(() => {
    const list = orgsData?.organizations ?? [];
    const term = orgSearch.trim().toLowerCase();
    return list.filter((org) => {
      if (orgFilter === 'suspended' && org.authorizationStatus !== 'suspended') return false;
      if (orgFilter === 'inactive' && (org.isActive || org.authorizationStatus === 'suspended')) {
        return false;
      }
      if (orgFilter === 'active' && (!org.isActive || org.authorizationStatus === 'suspended')) {
        return false;
      }
      if (!term) return true;
      return (
        org.name.toLowerCase().includes(term) ||
        org.slug.toLowerCase().includes(term) ||
        org.cityState.toLowerCase().includes(term) ||
        (org.acpCode || '').toLowerCase().includes(term)
      );
    });
  }, [orgsData?.organizations, orgFilter, orgSearch]);

  const availableCustomOrgRoles = useMemo(() => {
    if (!orgsData || !assignOrgId || !assignRoleId) return [];
    return orgsData.organizationRoles.filter(
      (r) => r.isActive && r.organizationId === assignOrgId && r.roleId === assignRoleId,
    );
  }, [orgsData, assignOrgId, assignRoleId]);

  const editingCustomOrgRoles = useMemo(() => {
    if (!orgsData || !editingMembership) return [];
    return orgsData.organizationRoles.filter(
      (r) =>
        r.isActive &&
        r.organizationId === editingMembership.membership.organizationId &&
        r.roleId === editingMembership.roleId,
    );
  }, [orgsData, editingMembership]);

  const activeSaasAdminsCount = useMemo(
    () => (adminsData?.admins ?? []).filter((a) => a.isActive).length,
    [adminsData?.admins],
  );

  const handleOrgStatusSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrgForAction) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await apiRequest<{ historicalClosedEventsPreserved: number }>(
        `/api/admin/organizations/${encodeURIComponent(selectedOrgForAction)}/status`,
        session,
        {
          method: 'PATCH',
          body: JSON.stringify({
            action: orgActionType,
            authorizationStatus: orgActionType === 'activate' ? orgAuthStatus : undefined,
            justification: orgJustification,
          }),
        },
      );
      setOrgJustification('');
      setFeedback(
        `Status organizacional atualizado e auditado (${res.historicalClosedEventsPreserved} evento(s) encerrado(s) preservados intactos).`,
      );
      await Promise.all([loadAdminOverviewAndCatalog(), onGlobalChange()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao atualizar organização.');
    } finally {
      setBusy(false);
    }
  };

  const handleAssignMembership = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignUserId || !assignOrgId || !assignRoleId) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest('/api/admin/memberships', session, {
        method: 'POST',
        body: JSON.stringify({
          userId: assignUserId,
          organizationId: assignOrgId,
          roleId: assignRoleId,
          organizationRoleId: assignOrgRoleId || null,
          status: assignStatus,
          justification: assignJustification,
        }),
      });
      setAssignJustification('');
      setAssignOrgRoleId('');
      setFeedback('Vínculo e papel organizacional atribuídos com registro em auditoria.');
      await Promise.all([
        loadAdminOverviewAndCatalog(),
        loadUsers(userPage, userSearch),
        onGlobalChange(),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao atribuir vínculo organizacional.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveMembershipEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingMembership) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest(
        `/api/admin/memberships/${encodeURIComponent(editingMembership.membership.membershipId)}`,
        session,
        {
          method: 'PATCH',
          body: JSON.stringify({
            roleId: editingMembership.roleId,
            organizationRoleId: editingMembership.organizationRoleId || null,
            status: editingMembership.status,
            justification: editingMembership.justification,
          }),
        },
      );
      setEditingMembership(null);
      setFeedback('Vínculo organizacional atualizado e registrado na trilha de auditoria.');
      await Promise.all([
        loadAdminOverviewAndCatalog(),
        loadUsers(userPage, userSearch),
        onGlobalChange(),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao atualizar vínculo.');
    } finally {
      setBusy(false);
    }
  };

  const handleGrantSaasAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest('/api/admin/saas-admins', session, {
        method: 'POST',
        body: JSON.stringify({
          email: grantAdminEmail.trim(),
          justification: grantAdminJustification.trim(),
        }),
      });
      setGrantAdminEmail('');
      setGrantAdminJustification('');
      setFeedback('Administrador global do SaaS habilitado e auditado.');
      await Promise.all([
        loadAdminOverviewAndCatalog(),
        loadUsers(userPage, userSearch),
        onGlobalChange(),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao conceder administrador global.');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmAdminToggle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminActionTarget) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest(
        `/api/admin/saas-admins/${encodeURIComponent(adminActionTarget.userId)}`,
        session,
        {
          method: 'PATCH',
          body: JSON.stringify({
            isActive: adminActionTarget.nextIsActive,
            justification: adminActionTarget.justification.trim(),
          }),
        },
      );
      setAdminActionTarget(null);
      setFeedback('Permissão de administrador global atualizada e auditada.');
      await Promise.all([
        loadAdminOverviewAndCatalog(),
        loadUsers(userPage, userSearch),
        onGlobalChange(),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao alterar administrador global.');
    } finally {
      setBusy(false);
    }
  };

  const tabs: Array<{ id: AdminTab; label: string; icon: typeof ShieldCheck }> = [
    { id: 'overview', label: 'Visão Geral', icon: ShieldCheck },
    { id: 'organizations', label: 'Organizações', icon: Building2 },
    { id: 'users', label: 'Usuários', icon: Users },
    { id: 'admins', label: 'Administradores SaaS', icon: KeyRound },
  ];

  return (
    <section
      aria-label="Painel Administrativo Global do SaaS"
      className="border border-slate-200 bg-white rounded-xl overflow-hidden"
    >
      <div className="px-6 py-4 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-bold text-slate-900">
            Administração Global do RotaBrevet SaaS
          </h2>
          <p className="text-xs text-slate-600 mt-0.5">
            Governança global protegida por saas_platform_admins, RBAC e trilha auditável (Etapa 1).
          </p>
        </div>

        <button
          type="button"
          disabled={loading || busy}
          onClick={() => {
            void loadAdminOverviewAndCatalog();
            void loadUsers(userPage, userSearch);
          }}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border border-slate-300 rounded-lg bg-white text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Atualizar painel</span>
        </button>
      </div>

      {/* Tab Bar */}
      <div className="px-6 pt-3 border-b border-slate-200 flex flex-wrap gap-1 bg-white">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id);
                setError(null);
              }}
              className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                isActive
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      <div className="p-6 space-y-6">
        {error && (
          <div className="p-3.5 rounded-lg border border-red-200 bg-red-50 text-xs text-red-900 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {feedback && (
          <div className="p-3.5 rounded-lg border border-emerald-200 bg-emerald-50 text-xs text-emerald-900 flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            <span>{feedback}</span>
          </div>
        )}

        {loading && !overview ? (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div className="h-24 bg-slate-100 rounded-lg animate-pulse" />
            <div className="h-24 bg-slate-100 rounded-lg animate-pulse" />
            <div className="h-24 bg-slate-100 rounded-lg animate-pulse" />
            <div className="h-24 bg-slate-100 rounded-lg animate-pulse" />
          </div>
        ) : null}

        {/* 1. VISÃO GERAL */}
        {activeTab === 'overview' && overview && (
          <div className="space-y-6">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <div className="border border-slate-200 rounded-lg p-4 space-y-1">
                <div className="text-xs font-medium text-slate-500">Organizações / Tenants</div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums font-mono">
                  {overview.organizations.total}
                </div>
                <div className="text-xs text-slate-600 tabular-nums">
                  {overview.organizations.active} ativas · {overview.organizations.suspended}{' '}
                  suspensas · {overview.organizations.inactive} inativas
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg p-4 space-y-1">
                <div className="text-xs font-medium text-slate-500">Contas Supabase Auth</div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums font-mono">
                  {overview.users.totalAuthUsers}
                </div>
                <div className="text-xs text-slate-600 tabular-nums">
                  {overview.users.confirmedAuthUsers} confirmadas ·{' '}
                  {overview.users.unconfirmedAuthUsers} pendentes
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg p-4 space-y-1">
                <div className="text-xs font-medium text-slate-500">Vínculos Organizacionais</div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums font-mono">
                  {overview.memberships.active}
                </div>
                <div className="text-xs text-slate-600 tabular-nums">
                  {overview.memberships.total} totais · {overview.memberships.suspended} suspensos ·{' '}
                  {overview.memberships.revoked} revogados
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg p-4 space-y-1">
                <div className="text-xs font-medium text-slate-500">Eventos Ciclísticos</div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums font-mono">
                  {overview.events.total}
                </div>
                <div className="text-xs text-slate-600 tabular-nums">
                  {overview.events.published} publicados · {overview.events.inOperation} em
                  operação · {overview.events.closed} encerrados
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg p-4 space-y-1">
                <div className="text-xs font-medium text-slate-500">Perfis de Ciclistas</div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums font-mono">
                  {overview.riders.total}
                </div>
                <div className="text-xs text-slate-600">
                  Identidades globais separadas por tenant (RF-003)
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg p-4 space-y-1">
                <div className="text-xs font-medium text-slate-500">Administradores Globais</div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums font-mono">
                  {overview.saasAdmins.active}
                </div>
                <div className="text-xs text-slate-600">
                  Fundador ({overview.saasAdmins.founderEmail}):{' '}
                  <span
                    className={
                      overview.saasAdmins.founderConfigured
                        ? 'text-emerald-700 font-semibold'
                        : 'text-amber-700 font-semibold'
                    }
                  >
                    {overview.saasAdmins.founderConfigured ? 'Ativo' : 'Pendente'}
                  </span>
                </div>
              </div>
            </div>

            <div className="border border-slate-200 rounded-lg p-4 text-xs text-slate-600 space-y-1">
              <div className="font-semibold text-slate-900">
                Conformidade Operacional e LGPD (Seção 2 e Seção 12)
              </div>
              <p>
                Acesso administrativo global auditado em trilha imutável. A suspensão ou inativação
                de uma organização bloqueia novas operações de staff sem alterar ou apagar eventos
                históricos encerrados nem homologações confirmadas.
              </p>
            </div>
          </div>
        )}

        {/* 2. ORGANIZAÇÕES */}
        {activeTab === 'organizations' && orgsData && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                {(
                  [
                    { id: 'all', label: 'Todas' },
                    { id: 'active', label: 'Ativas' },
                    { id: 'suspended', label: 'Suspensas' },
                    { id: 'inactive', label: 'Inativas' },
                  ] as Array<{ id: OrgFilter; label: string }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setOrgFilter(item.id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      orgFilter === item.id
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div className="relative w-full sm:w-72">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={orgSearch}
                  onChange={(e) => setOrgSearch(e.target.value)}
                  placeholder="Filtrar por nome, slug, cidade ou ACP..."
                  className="w-full pl-8 pr-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                />
              </div>
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded-lg">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-500">
                  <tr>
                    <th className="py-2.5 px-4">Organização</th>
                    <th className="py-2.5 px-4">ACP / Autorização</th>
                    <th className="py-2.5 px-4">Status</th>
                    <th className="py-2.5 px-4 text-right">Membros Ativos</th>
                    <th className="py-2.5 px-4 text-right">Eventos (Encerrados)</th>
                    <th className="py-2.5 px-4 text-right">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {filteredOrgs.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 px-4 text-center text-slate-500">
                        Nenhuma organização encontrada para os filtros aplicados.
                      </td>
                    </tr>
                  ) : (
                    filteredOrgs.map((org) => {
                      const isExpanded = expandedOrgId === org.id;
                      return (
                        <React.Fragment key={org.id}>
                          <tr className="hover:bg-slate-50/70">
                            <td className="py-3 px-4">
                              <div className="font-semibold text-slate-900">{org.name}</div>
                              <div className="text-slate-500">
                                {org.cityState} · <span className="font-mono">{org.slug}</span>
                              </div>
                            </td>
                            <td className="py-3 px-4">
                              <div className="font-mono text-slate-800">
                                {org.acpCode || 'Sem código ACP'}
                              </div>
                              <div className="text-slate-500">{org.sanctionEntity}</div>
                            </td>
                            <td className="py-3 px-4">
                              <span className={formatOrgStatusTone(org)}>
                                {formatOrgStatusLabel(org)}
                              </span>
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-800">
                              {org.activeMemberCount} / {org.memberCount}
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-800">
                              {org.eventCount} ({org.closedEventCount})
                            </td>
                            <td className="py-3 px-4 text-right whitespace-nowrap space-x-2">
                              <button
                                type="button"
                                onClick={() => setExpandedOrgId(isExpanded ? null : org.id)}
                                className="px-2.5 py-1.5 text-xs font-medium border border-slate-300 rounded-md bg-white text-slate-700 hover:bg-slate-100 cursor-pointer"
                              >
                                {isExpanded ? 'Ocultar equipe' : 'Ver equipe'}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedOrgForAction(org.id);
                                  setOrgActionType(
                                    org.authorizationStatus === 'suspended' || !org.isActive
                                      ? 'activate'
                                      : 'suspend',
                                  );
                                  setOrgAuthStatus(org.acpCode ? 'authorized_brm' : 'amateur_only');
                                }}
                                className="px-2.5 py-1.5 text-xs font-semibold border border-blue-200 rounded-md bg-blue-50 text-blue-800 hover:bg-blue-100 cursor-pointer"
                              >
                                Gerenciar status
                              </button>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr className="bg-slate-50/80">
                              <td colSpan={6} className="px-6 py-4">
                                <div className="text-xs font-semibold text-slate-800 mb-2">
                                  Equipe e Administradores da Organização ({org.members.length})
                                </div>
                                {org.members.length === 0 ? (
                                  <p className="text-xs text-slate-500">
                                    Nenhum vínculo cadastrado nesta organização.
                                  </p>
                                ) : (
                                  <div className="overflow-x-auto border border-slate-200 rounded-md bg-white">
                                    <table className="w-full text-left text-xs">
                                      <thead className="border-b border-slate-200 text-slate-500">
                                        <tr>
                                          <th className="py-2 px-3">Nome / E-mail</th>
                                          <th className="py-2 px-3">Papel Base / Customizado</th>
                                          <th className="py-2 px-3">Status</th>
                                        </tr>
                                      </thead>
                                      <tbody className="divide-y divide-slate-200">
                                        {org.members.map((m) => (
                                          <tr key={m.membershipId}>
                                            <td className="py-2 px-3">
                                              <span className="font-medium text-slate-900">
                                                {m.fullName}
                                              </span>{' '}
                                              <span className="text-slate-500">· {m.email}</span>
                                            </td>
                                            <td className="py-2 px-3 text-slate-700">
                                              {m.organizationRoleName
                                                ? `${m.organizationRoleName} (${m.roleCode})`
                                                : `${m.roleName} (${m.roleCode})`}
                                            </td>
                                            <td className="py-2 px-3 font-medium text-slate-800">
                                              {formatMembershipStatusLabel(m.status)}
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                )}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Audited Organization Status Change Form */}
            <form
              onSubmit={handleOrgStatusSubmit}
              className="border border-slate-200 rounded-lg p-5 space-y-4 bg-slate-50/40"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-900">
                  Ativar, Suspender ou Inativar Organização (com Auditoria Obrigatória)
                </h3>
                <span className="text-xs text-slate-500">
                  Eventos encerrados e homologações permanecem preservados.
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Organização
                  </label>
                  <select
                    value={selectedOrgForAction}
                    onChange={(e) => setSelectedOrgForAction(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                  >
                    {orgsData.organizations.map((org) => (
                      <option key={org.id} value={org.id}>
                        {org.name} ({formatOrgStatusLabel(org)})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Ação</label>
                  <select
                    value={orgActionType}
                    onChange={(e) =>
                      setOrgActionType(e.target.value as 'activate' | 'suspend' | 'inactivate')
                    }
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                  >
                    <option value="activate">Ativar organização</option>
                    <option value="suspend">Suspender organização</option>
                    <option value="inactivate">Inativar organização</option>
                  </select>
                </div>

                {orgActionType === 'activate' && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Escopo de autorização ao ativar
                    </label>
                    <select
                      value={orgAuthStatus}
                      onChange={(e) =>
                        setOrgAuthStatus(
                          e.target.value as
                            | 'authorized_brm'
                            | 'amateur_only'
                            | 'pending_validation',
                        )
                      }
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                    >
                      <option value="authorized_brm">BRM Oficial (requer código ACP)</option>
                      <option value="amateur_only">Somente Provas Amadoras</option>
                      <option value="pending_validation">Em validação</option>
                    </select>
                  </div>
                )}

                <div className={orgActionType === 'activate' ? 'md:col-span-3' : 'md:col-span-1'}>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Justificativa auditável (mínimo 5 caracteres)
                  </label>
                  <input
                    type="text"
                    required
                    minLength={5}
                    value={orgJustification}
                    onChange={(e) => setOrgJustification(e.target.value)}
                    placeholder="Motivo operacional ou regulatório da alteração..."
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busy || !selectedOrgForAction}
                  className="px-4 py-2 text-xs font-semibold bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-60 cursor-pointer whitespace-nowrap"
                >
                  Aplicar alteração de status
                </button>
              </div>
            </form>
          </div>
        )}

        {/* 3. USUÁRIOS */}
        {activeTab === 'users' && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="relative w-full sm:w-80">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={userSearch}
                  onChange={(e) => {
                    setUserSearch(e.target.value);
                    setUserPage(1);
                  }}
                  placeholder="Buscar usuário por nome ou e-mail..."
                  className="w-full pl-8 pr-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
                />
              </div>

              {usersData && (
                <div className="flex items-center gap-2 text-xs text-slate-600 tabular-nums">
                  <span>
                    Página {usersData.pagination.page} de {usersData.pagination.totalPages} (
                    {usersData.pagination.total} conta(s))
                  </span>
                  <button
                    type="button"
                    disabled={userPage <= 1}
                    onClick={() => setUserPage((p) => Math.max(1, p - 1))}
                    className="p-1.5 border border-slate-300 rounded-md bg-white disabled:opacity-40 cursor-pointer"
                    aria-label="Página anterior"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={userPage >= usersData.pagination.totalPages}
                    onClick={() =>
                      setUserPage((p) => Math.min(usersData.pagination.totalPages, p + 1))
                    }
                    className="p-1.5 border border-slate-300 rounded-md bg-white disabled:opacity-40 cursor-pointer"
                    aria-label="Próxima página"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded-lg">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-500">
                  <tr>
                    <th className="py-2.5 px-4">Usuário Supabase Auth</th>
                    <th className="py-2.5 px-4">Confirmação / Último Login</th>
                    <th className="py-2.5 px-4">Vínculos Organizacionais e Papéis</th>
                    <th className="py-2.5 px-4 text-right">Ação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {!usersData || usersData.users.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-8 px-4 text-center text-slate-500">
                        Nenhuma conta autenticada encontrada.
                      </td>
                    </tr>
                  ) : (
                    usersData.users.map((u: AdminUserSummary) => (
                      <tr key={u.id} className="hover:bg-slate-50/70 align-top">
                        <td className="py-3 px-4">
                          <div className="font-semibold text-slate-900">{u.fullName}</div>
                          <div className="text-slate-600">{u.email}</div>
                          {u.isSaasAdmin && (
                            <div className="text-blue-700 font-semibold mt-0.5">
                              Administrador Global SaaS
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 font-mono tabular-nums text-slate-600">
                          <div className={u.isConfirmed ? 'text-emerald-700' : 'text-amber-700'}>
                            {u.isConfirmed ? 'E-mail confirmado' : 'Confirmação pendente'}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {u.lastSignInAt
                              ? `${u.lastSignInAt.slice(0, 16).replace('T', ' ')}Z`
                              : 'Sem acesso registrado'}
                          </div>
                        </td>
                        <td className="py-3 px-4 space-y-1.5">
                          {u.memberships.length === 0 ? (
                            <span className="text-slate-500">
                              Sem vínculos organizacionais (acesso padrão ciclista)
                            </span>
                          ) : (
                            u.memberships.map((m) => (
                              <div
                                key={m.membershipId}
                                className="flex flex-wrap items-center justify-between gap-2 text-xs py-1 border-b last:border-b-0 border-slate-100"
                              >
                                <div>
                                  <span className="font-medium text-slate-900">
                                    {m.organizationName}
                                  </span>{' '}
                                  ·{' '}
                                  <span className="text-slate-700">
                                    {m.organizationRoleName || m.roleName}
                                  </span>{' '}
                                  ·{' '}
                                  <span
                                    className={
                                      m.status === 'active'
                                        ? 'text-emerald-700 font-semibold'
                                        : 'text-amber-700 font-semibold'
                                    }
                                  >
                                    {formatMembershipStatusLabel(m.status)}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setEditingMembership({
                                      membership: m,
                                      userEmail: u.email,
                                      roleId: m.roleId,
                                      organizationRoleId: m.organizationRoleId || '',
                                      status:
                                        m.status === 'suspended' || m.status === 'revoked'
                                          ? m.status
                                          : 'active',
                                      justification: '',
                                    })
                                  }
                                  className="text-blue-700 hover:underline font-medium cursor-pointer"
                                >
                                  Alterar vínculo
                                </button>
                              </div>
                            ))
                          )}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => setAssignUserId(u.id)}
                            className="px-2.5 py-1.5 text-xs font-medium border border-slate-300 rounded-md bg-white text-slate-700 hover:bg-slate-100 cursor-pointer"
                          >
                            Selecionar para vínculo
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {editingMembership && orgsData && (
              <form
                onSubmit={handleSaveMembershipEdit}
                className="border border-blue-200 bg-blue-50/30 rounded-lg p-5 space-y-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Editar Vínculo: {editingMembership.userEmail} ·{' '}
                    {editingMembership.membership.organizationName}
                  </h3>
                  <button
                    type="button"
                    onClick={() => setEditingMembership(null)}
                    className="text-xs text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Cancelar
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Papel Base
                    </label>
                    <select
                      value={editingMembership.roleId}
                      onChange={(e) =>
                        setEditingMembership({
                          ...editingMembership,
                          roleId: e.target.value,
                          organizationRoleId: '',
                        })
                      }
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      {orgsData.roles.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} ({r.code})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Papel Customizado (opcional)
                    </label>
                    <select
                      value={editingMembership.organizationRoleId}
                      onChange={(e) =>
                        setEditingMembership({
                          ...editingMembership,
                          organizationRoleId: e.target.value,
                        })
                      }
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="">Padrão do papel base</option>
                      {editingCustomOrgRoles.map((cr) => (
                        <option key={cr.id} value={cr.id}>
                          {cr.displayName}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Status</label>
                    <select
                      value={editingMembership.status}
                      onChange={(e) =>
                        setEditingMembership({
                          ...editingMembership,
                          status: e.target.value as 'active' | 'suspended' | 'revoked',
                        })
                      }
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="active">Ativo</option>
                      <option value="suspended">Suspenso</option>
                      <option value="revoked">Revogado</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Justificativa auditável
                    </label>
                    <input
                      type="text"
                      required
                      minLength={5}
                      value={editingMembership.justification}
                      onChange={(e) =>
                        setEditingMembership({
                          ...editingMembership,
                          justification: e.target.value,
                        })
                      }
                      placeholder="Motivo da alteração de papel/status..."
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    />
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-2 text-xs font-semibold bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-60 cursor-pointer"
                  >
                    Salvar alteração de vínculo
                  </button>
                </div>
              </form>
            )}

            {/* Assign New Membership Form */}
            {orgsData && (
              <form
                onSubmit={handleAssignMembership}
                className="border border-slate-200 rounded-lg p-5 space-y-4 bg-slate-50/40"
              >
                <div className="flex items-center gap-2">
                  <UserPlus className="w-4 h-4 text-slate-700" />
                  <h3 className="text-sm font-semibold text-slate-900">
                    Atribuir ou Atualizar Vínculo de Usuário em Organização
                  </h3>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Usuário Autenticado
                    </label>
                    <select
                      value={assignUserId}
                      onChange={(e) => setAssignUserId(e.target.value)}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      {(usersData?.users ?? []).map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.fullName} ({u.email})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Organização
                    </label>
                    <select
                      value={assignOrgId}
                      onChange={(e) => {
                        setAssignOrgId(e.target.value);
                        setAssignOrgRoleId('');
                      }}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      {orgsData.organizations.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Papel Base RBAC
                    </label>
                    <select
                      value={assignRoleId}
                      onChange={(e) => {
                        setAssignRoleId(e.target.value);
                        setAssignOrgRoleId('');
                      }}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      {orgsData.roles.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} ({r.code})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Papel Customizado da Organização (opcional)
                    </label>
                    <select
                      value={assignOrgRoleId}
                      onChange={(e) => setAssignOrgRoleId(e.target.value)}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="">Usar permissões padrão do papel base</option>
                      {availableCustomOrgRoles.map((cr) => (
                        <option key={cr.id} value={cr.id}>
                          {cr.displayName}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Status do Vínculo
                    </label>
                    <select
                      value={assignStatus}
                      onChange={(e) => setAssignStatus(e.target.value as 'active' | 'suspended')}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="active">Ativo</option>
                      <option value="suspended">Suspenso</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Justificativa auditável (mínimo 5 caracteres)
                    </label>
                    <input
                      type="text"
                      required
                      minLength={5}
                      value={assignJustification}
                      onChange={(e) => setAssignJustification(e.target.value)}
                      placeholder="Ex.: Credenciamento do diretor técnico do clube"
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                    />
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={busy || !assignUserId || !assignOrgId || !assignRoleId}
                    className="px-4 py-2 text-xs font-semibold bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-60 cursor-pointer"
                  >
                    Salvar vínculo organizacional
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {/* 4. ADMINISTRADORES SAAS */}
        {activeTab === 'admins' && adminsData && (
          <div className="space-y-6">
            <div className="overflow-x-auto border border-slate-200 rounded-lg">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-500">
                  <tr>
                    <th className="py-2.5 px-4">Administrador</th>
                    <th className="py-2.5 px-4">Classificação / Status</th>
                    <th className="py-2.5 px-4">Justificativa e Origem</th>
                    <th className="py-2.5 px-4 text-right">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {adminsData.admins.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-8 px-4 text-center text-slate-500">
                        Nenhum administrador global registrado em saas_platform_admins.
                      </td>
                    </tr>
                  ) : (
                    adminsData.admins.map((adm) => {
                      const isSelf = adm.userId === currentUserId;
                      const isLastActive = adm.isActive && activeSaasAdminsCount <= 1;
                      const blockRevoke = adm.isPrimaryFounder || isSelf || isLastActive;
                      return (
                        <tr key={adm.userId} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4">
                            <div className="font-semibold text-slate-900">{adm.fullName}</div>
                            <div className="text-slate-600">{adm.email}</div>
                          </td>
                          <td className="py-3 px-4">
                            <div
                              className={
                                adm.isActive
                                  ? 'text-emerald-700 font-semibold'
                                  : 'text-slate-500 font-semibold'
                              }
                            >
                              {adm.isActive ? 'Ativo' : 'Revogado'}
                              {adm.isPrimaryFounder ? ' · Fundador Principal' : ' · Secundário'}
                            </div>
                            {isSelf && (
                              <div className="text-[11px] text-blue-700">Sua sessão atual</div>
                            )}
                          </td>
                          <td className="py-3 px-4 text-slate-700">
                            <div>{adm.reason}</div>
                            <div className="text-[11px] text-slate-500 mt-0.5">
                              {adm.grantedByEmail
                                ? `Concedido por ${adm.grantedByEmail}`
                                : 'Bootstrap oficial'}
                            </div>
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            {adm.isActive ? (
                              blockRevoke ? (
                                <span className="text-[11px] text-slate-500">
                                  {adm.isPrimaryFounder
                                    ? 'Protegido (Fundador)'
                                    : isSelf
                                      ? 'Auto-revogação bloqueada'
                                      : 'Último admin ativo'}
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setAdminActionTarget({
                                      userId: adm.userId,
                                      email: adm.email,
                                      nextIsActive: false,
                                      justification: '',
                                    })
                                  }
                                  className="px-2.5 py-1.5 text-xs font-semibold border border-red-200 rounded-md bg-red-50 text-red-800 hover:bg-red-100 cursor-pointer"
                                >
                                  Revogar acesso
                                </button>
                              )
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  setAdminActionTarget({
                                    userId: adm.userId,
                                    email: adm.email,
                                    nextIsActive: true,
                                    justification: '',
                                  })
                                }
                                className="px-2.5 py-1.5 text-xs font-semibold border border-emerald-200 rounded-md bg-emerald-50 text-emerald-800 hover:bg-emerald-100 cursor-pointer"
                              >
                                Reativar acesso
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {adminActionTarget && (
              <form
                onSubmit={handleConfirmAdminToggle}
                className="border border-amber-200 bg-amber-50/40 rounded-lg p-5 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-semibold text-slate-900">
                    {adminActionTarget.nextIsActive ? 'Reativar' : 'Revogar'} Administrador Global:{' '}
                    {adminActionTarget.email}
                  </h4>
                  <button
                    type="button"
                    onClick={() => setAdminActionTarget(null)}
                    className="text-xs text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    Cancelar
                  </button>
                </div>
                <input
                  type="text"
                  required
                  minLength={5}
                  value={adminActionTarget.justification}
                  onChange={(e) =>
                    setAdminActionTarget({ ...adminActionTarget, justification: e.target.value })
                  }
                  placeholder="Informe a justificativa obrigatória para auditoria..."
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                />
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-2 text-xs font-semibold bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-60 cursor-pointer"
                  >
                    Confirmar alteração
                  </button>
                </div>
              </form>
            )}

            <form
              onSubmit={handleGrantSaasAdmin}
              className="border border-slate-200 rounded-lg p-5 space-y-4 bg-slate-50/40"
            >
              <h3 className="text-sm font-semibold text-slate-900">
                Conceder Acesso de Administrador Global do SaaS
              </h3>
              <p className="text-xs text-slate-600">
                A conta indicada precisa já existir e estar cadastrada no Supabase Auth. Toda
                concessão exige justificativa e é gravada em trilha imutável de auditoria.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    E-mail da conta Supabase Auth
                  </label>
                  <input
                    type="email"
                    required
                    value={grantAdminEmail}
                    onChange={(e) => setGrantAdminEmail(e.target.value)}
                    placeholder="usuario@rotabrevet.com.br"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Justificativa auditável (mínimo 5 caracteres)
                  </label>
                  <input
                    type="text"
                    required
                    minLength={5}
                    value={grantAdminJustification}
                    onChange={(e) => setGrantAdminJustification(e.target.value)}
                    placeholder="Ex.: Delegação operacional para suporte técnico"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                  />
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-2 text-xs font-semibold bg-blue-700 text-white rounded-lg hover:bg-blue-800 disabled:opacity-60 cursor-pointer"
                >
                  Conceder acesso global
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    </section>
  );
};
