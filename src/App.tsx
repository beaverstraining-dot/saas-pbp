import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import {
  AlertTriangle,
  Award,
  Calendar,
  ClipboardCheck,
  KeyRound,
  LogOut,
  Menu,
  Radio,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import { EventsDashboardView } from './components/EventsDashboardView.tsx';
import { EventDetailView } from './components/EventDetailView.tsx';
import { FiscalOfflineConsole } from './components/FiscalOfflineConsole.tsx';
import { GovernanceRulesView } from './components/GovernanceRulesView.tsx';
import { ResultsHomologationView } from './components/ResultsHomologationView.tsx';
import { RiderPortalView } from './components/RiderPortalView.tsx';
import {
  apiRequest,
  type ApiSession,
  type AuthMeResponse,
  type BootstrapData,
} from './lib/api.ts';
import {
  fetchPublicRuntimeConfig,
  getBrowserSupabaseClient,
  type PublicRuntimeConfig,
} from './lib/supabase.ts';
import type { Tenant, UserRole } from './shared/types.ts';

type NavSection = 'events' | 'fiscal' | 'results' | 'rider' | 'governance';
type AuthMode = 'signin' | 'signup' | 'reset';

const ROLE_LABELS: Record<UserRole, string> = {
  organizer: 'Organizador / Diretor',
  fiscal: 'Fiscal de Controle',
  start_finish: 'Equipe Largada/Chegada',
  results_officer: 'Responsável Resultados',
  rider: 'Ciclista',
  saas_admin: 'Admin SaaS',
  auditor: 'Auditor / Consulta',
};

const ROLE_ALLOWED_SECTIONS: Record<UserRole, NavSection[]> = {
  organizer: ['events', 'fiscal', 'results', 'governance'],
  fiscal: ['fiscal', 'events'],
  start_finish: ['events', 'fiscal'],
  results_officer: ['results', 'events', 'governance'],
  rider: ['rider', 'events'],
  saas_admin: ['governance', 'events', 'results'],
  auditor: ['governance', 'results', 'events'],
};

const PLACEHOLDER_TENANT: Tenant = {
  id: '',
  name: 'Nenhuma organização selecionada',
  cityState: 'Brasil',
  acpCode: null,
  authorizationStatus: 'amateur_only',
  sanctionEntity: 'Randonneurs Brasil / ACP',
  sanctionReference: '',
  allowBrm: false,
  allowAmateur: true,
  contactEmail: '',
};

export default function App() {
  const [runtimeConfig, setRuntimeConfig] = useState<PublicRuntimeConfig | null>(null);
  const [configLoading, setConfigLoading] = useState<boolean>(true);
  const [supabaseClient, setSupabaseClient] = useState<SupabaseClient | null>(null);
  const [authSession, setAuthSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState<boolean>(false);

  // Auth form state
  const [authMode, setAuthMode] = useState<AuthMode>('signin');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authFullName, setAuthFullName] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  // Verified backend identity & RBAC state
  const [authMe, setAuthMe] = useState<AuthMeResponse | null>(null);
  const [selectedOrgId, setSelectedOrgId] = useState<string>('');
  const [activeRiderId, setActiveRiderId] = useState<string>('');
  const [section, setSection] = useState<NavSection>('events');
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Domain bootstrap state
  const [data, setData] = useState<BootstrapData | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Rider self-onboarding / claim token state
  const [claimTab, setClaimTab] = useState<'register' | 'token'>('register');
  const [claimName, setClaimName] = useState('');
  const [claimBirthDate, setClaimBirthDate] = useState('1990-01-01');
  const [claimCityState, setClaimCityState] = useState('São Paulo / SP');
  const [claimClub, setClaimClub] = useState('');
  const [claimEmergencyName, setClaimEmergencyName] = useState('');
  const [claimEmergencyPhone, setClaimEmergencyPhone] = useState('');
  const [claimMarketing, setClaimMarketing] = useState(false);
  const [claimRiderId, setClaimRiderId] = useState('');
  const [claimToken, setClaimToken] = useState('');
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimFeedback, setClaimFeedback] = useState<string | null>(null);

  const loadConfigAndAuth = useCallback(async () => {
    setConfigLoading(true);
    try {
      const cfg = await fetchPublicRuntimeConfig();
      setRuntimeConfig(cfg);
      if (cfg.configured && cfg.authConfigured) {
        const client = getBrowserSupabaseClient(cfg.url, cfg.anonKey);
        setSupabaseClient(client);
        if (client) {
          const { data: sessionRes } = await client.auth.getSession();
          setAuthSession(sessionRes.session ?? null);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao consultar configuração do servidor.');
    } finally {
      setConfigLoading(false);
      setAuthReady(true);
    }
  }, []);

  useEffect(() => {
    void loadConfigAndAuth();
  }, [loadConfigAndAuth]);

  useEffect(() => {
    if (!supabaseClient) return;
    const {
      data: { subscription },
    } = supabaseClient.auth.onAuthStateChange((_event, nextSession) => {
      setAuthSession(nextSession);
      if (!nextSession) {
        setAuthMe(null);
        setData(null);
        setSelectedOrgId('');
        setActiveRiderId('');
      }
    });
    return () => {
      subscription.unsubscribe();
    };
  }, [supabaseClient]);

  const activeMembership = useMemo(() => {
    if (!authMe) return null;
    if (selectedOrgId) {
      return authMe.memberships.find((m) => m.organizationId === selectedOrgId) ?? null;
    }
    return authMe.memberships[0] ?? null;
  }, [authMe, selectedOrgId]);

  const role: UserRole = useMemo(() => {
    if (activeMembership) return activeMembership.uiRole;
    if (authMe?.isSaasAdmin) return 'saas_admin';
    return authMe?.effectiveRole ?? 'rider';
  }, [activeMembership, authMe]);

  const session: ApiSession = useMemo(
    () => ({
      accessToken: authSession?.access_token ?? '',
      tenantId: activeMembership?.organizationId || selectedOrgId || authMe?.activeOrganizationId || '',
      role,
      actorName: authMe?.user.fullName || authSession?.user?.email || 'Usuário RotaBrevet',
      deviceId: role === 'fiscal' ? 'MOBILE-CAMPO-01' : 'WEB-PAINEL-01',
    }),
    [authSession, activeMembership, selectedOrgId, authMe, role],
  );

  const loadIdentityAndBootstrap = useCallback(async () => {
    if (!authSession?.access_token) return;
    setLoading(true);
    setError(null);
    try {
      const meRes = await fetch('/api/auth/me', {
        headers: {
          Authorization: `Bearer ${authSession.access_token}`,
          ...(selectedOrgId ? { 'x-organization-id': selectedOrgId } : {}),
        },
      });
      const mePayload = (await meRes.json()) as AuthMeResponse & { error?: string };
      if (!meRes.ok) {
        throw new Error(mePayload.error || 'Falha ao verificar identidade autenticada.');
      }
      setAuthMe(mePayload);
      setClaimName((prev) => prev || mePayload.user.fullName || '');

      const effectiveOrg =
        selectedOrgId &&
        (mePayload.isSaasAdmin ||
          mePayload.memberships.some((m) => m.organizationId === selectedOrgId))
          ? selectedOrgId
          : mePayload.activeOrganizationId || mePayload.memberships[0]?.organizationId || '';

      if (effectiveOrg !== selectedOrgId) {
        setSelectedOrgId(effectiveOrg);
      }

      const derivedMembership = mePayload.memberships.find(
        (m) => m.organizationId === effectiveOrg,
      );
      const derivedRole: UserRole = derivedMembership
        ? derivedMembership.uiRole
        : mePayload.isSaasAdmin
          ? 'saas_admin'
          : 'rider';

      const reqSession: ApiSession = {
        accessToken: authSession.access_token,
        tenantId: effectiveOrg,
        role: derivedRole,
        actorName: mePayload.user.fullName,
        deviceId: derivedRole === 'fiscal' ? 'MOBILE-CAMPO-01' : 'WEB-PAINEL-01',
      };

      const preferredRiderId = activeRiderId || mePayload.linkedRiderId || '';
      const bootstrapUrl = preferredRiderId
        ? `/api/bootstrap?riderId=${encodeURIComponent(preferredRiderId)}`
        : '/api/bootstrap';

      const nextData = await apiRequest<BootstrapData>(bootstrapUrl, reqSession);
      setData(nextData);

      if (!activeRiderId) {
        const resolvedRider = mePayload.linkedRiderId || nextData.riders[0]?.id || '';
        if (resolvedRider) setActiveRiderId(resolvedRider);
      }

      if (mePayload.isSaasAdmin && !effectiveOrg && nextData.tenants[0]) {
        setSelectedOrgId(nextData.tenants[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao carregar dados da plataforma.');
    } finally {
      setLoading(false);
    }
  }, [authSession?.access_token, selectedOrgId, activeRiderId]);

  useEffect(() => {
    if (authSession?.access_token) {
      void loadIdentityAndBootstrap();
    }
  }, [loadIdentityAndBootstrap, authSession?.access_token]);

  const allowedSections = useMemo(() => {
    const base = [...ROLE_ALLOWED_SECTIONS[role]];
    if (authMe?.linkedRiderId && !base.includes('rider')) {
      base.push('rider');
    }
    return base;
  }, [role, authMe?.linkedRiderId]);

  useEffect(() => {
    if (!allowedSections.includes(section)) {
      setSection(allowedSections[0]);
    }
  }, [allowedSections, section]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabaseClient) return;
    setAuthBusy(true);
    setAuthError(null);
    setAuthNotice(null);
    try {
      if (authMode === 'signin') {
        const { error: signInErr } = await supabaseClient.auth.signInWithPassword({
          email: authEmail.trim(),
          password: authPassword,
        });
        if (signInErr) throw signInErr;
      } else if (authMode === 'signup') {
        const { data: signUpData, error: signUpErr } = await supabaseClient.auth.signUp({
          email: authEmail.trim(),
          password: authPassword,
          options: {
            data: { full_name: authFullName.trim() || authEmail.trim() },
          },
        });
        if (signUpErr) throw signUpErr;
        if (!signUpData.session) {
          setAuthNotice(
            'Conta criada. Verifique seu e-mail para confirmar o cadastro antes de entrar.',
          );
          setAuthMode('signin');
        }
      } else {
        const { error: resetErr } = await supabaseClient.auth.resetPasswordForEmail(
          authEmail.trim(),
        );
        if (resetErr) throw resetErr;
        setAuthNotice('Instruções de redefinição de senha enviadas para o seu e-mail.');
        setAuthMode('signin');
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Erro de autenticação.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    if (supabaseClient) {
      await supabaseClient.auth.signOut();
    }
    setAuthSession(null);
    setAuthMe(null);
    setData(null);
    setError(null);
    setSelectedOrgId('');
    setActiveRiderId('');
    setSelectedEventId(null);
  };

  const handleOrganizationChange = (nextOrgId: string) => {
    setSelectedOrgId(nextOrgId);
    setSelectedEventId(null);
  };

  const handleClaimRider = async (e: React.FormEvent) => {
    e.preventDefault();
    setClaimBusy(true);
    setClaimFeedback(null);
    try {
      const payload =
        claimTab === 'token'
          ? {
              riderId: claimRiderId.trim(),
              claimToken: claimToken.trim(),
            }
          : {
              fullName: claimName.trim(),
              birthDate: claimBirthDate,
              cityState: claimCityState.trim(),
              clubAffiliation: claimClub.trim() || undefined,
              emergencyContactName: claimEmergencyName.trim() || undefined,
              emergencyContactPhone: claimEmergencyPhone.trim() || undefined,
              marketingOptIn: claimMarketing,
            };

      const res = await apiRequest<{ riderId: string }>('/api/riders/claim', session, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setActiveRiderId(res.riderId);
      setClaimFeedback('Perfil de ciclista vinculado com sucesso.');
      await loadIdentityAndBootstrap();
    } catch (err) {
      setClaimFeedback(
        err instanceof Error ? err.message : 'Não foi possível vincular perfil de ciclista.',
      );
    } finally {
      setClaimBusy(false);
    }
  };

  const orgSelectorOptions = useMemo(() => {
    if (!authMe) return [];
    if (authMe.isSaasAdmin) {
      return (data?.tenants ?? []).map((t) => ({
        id: t.id,
        label: `${t.name} (Admin SaaS)`,
      }));
    }
    return authMe.memberships.map((m) => ({
      id: m.organizationId,
      label: `${m.organizationName} · ${m.roleDisplayName || ROLE_LABELS[m.uiRole]}`,
    }));
  }, [authMe, data?.tenants]);

  const activeRoleLabel = useMemo(() => {
    if (activeMembership?.roleDisplayName) return activeMembership.roleDisplayName;
    return ROLE_LABELS[role];
  }, [activeMembership, role]);

  const activeTenant = useMemo(() => {
    const tenants = data?.tenants ?? [];
    return (
      tenants.find((t) => t.id === (selectedOrgId || authMe?.activeOrganizationId)) ??
      tenants[0] ??
      PLACEHOLDER_TENANT
    );
  }, [data?.tenants, selectedOrgId, authMe?.activeOrganizationId]);

  const selectedEvent = useMemo(
    () => (selectedEventId ? data?.events.find((e) => e.id === selectedEventId) ?? null : null),
    [data?.events, selectedEventId],
  );

  const navItems: Array<{ id: NavSection; label: string; icon: typeof Calendar }> = [
    { id: 'events', label: 'Eventos e Percursos', icon: Calendar },
    { id: 'fiscal', label: 'Console Fiscal Offline', icon: Radio },
    { id: 'results', label: 'Resultados e Homologação', icon: ClipboardCheck },
    { id: 'rider', label: 'Portal do Ciclista e PBP', icon: Award },
    {
      id: 'governance',
      label: authMe?.isSaasAdmin ? 'Painel Admin SaaS' : 'Regras e Auditoria',
      icon: ShieldCheck,
    },
  ];

  const sectionTitle =
    selectedEvent && section === 'events'
      ? `Eventos / ${selectedEvent.name}`
      : navItems.find((n) => n.id === section)?.label ?? 'RotaBrevet';

  // 1. Initial Runtime Check
  if (configLoading || !authReady) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-6 space-y-3 shadow-sm">
          <div className="font-display text-xl font-bold text-slate-900">RotaBrevet</div>
          <p className="text-sm text-slate-600">
            Validando conexão com o ambiente Supabase e sessão autenticada...
          </p>
        </div>
      </div>
    );
  }

  // 2. Supabase Pending Configuration Screen (zero mock fallback)
  if (!runtimeConfig?.configured || !runtimeConfig?.authConfigured) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-xl w-full bg-white border border-amber-300 rounded-2xl p-6 sm:p-8 space-y-4 shadow-sm">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-6 h-6 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <h1 className="font-display text-xl font-bold text-slate-900">
                Configuração do Supabase Pendente
              </h1>
              <p className="text-sm text-slate-600 mt-1">
                O backend está integrado ao PostgreSQL/PostGIS e Supabase Auth (projeto{' '}
                <span className="font-mono font-semibold text-slate-900">
                  {runtimeConfig?.projectId || 'leawgsvecfrhttsdmiyc'}
                </span>
                ), mas as variáveis de ambiente obrigatórias ainda não foram definidas neste
                servidor.
              </p>
            </div>
          </div>

          <div className="bg-slate-900 text-slate-100 rounded-xl p-4 text-xs font-mono space-y-1 overflow-x-auto">
            <div>SUPABASE_URL=https://leawgsvecfrhttsdmiyc.supabase.co</div>
            <div>SUPABASE_ANON_KEY=&lt;sua_anon_key&gt;</div>
            <div>SUPABASE_SERVICE_ROLE_KEY=&lt;sua_service_role_key&gt;</div>
          </div>

          <p className="text-xs text-slate-600">
            Após configurar o arquivo <span className="font-mono">.env</span> e aplicar as
            migrations em <span className="font-mono">supabase/migrations/</span>, recarregue a
            aplicação para autenticar via Supabase Auth.
          </p>

          <button
            type="button"
            onClick={() => void loadConfigAndAuth()}
            className="px-4 py-2.5 bg-blue-700 text-white text-sm font-semibold rounded-lg hover:bg-blue-800 transition-colors cursor-pointer"
          >
            Verificar novamente
          </button>
        </div>
      </div>
    );
  }

  // 3. Unauthenticated Screen (Supabase Auth Email / Password)
  if (!authSession) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 space-y-6 shadow-sm">
          <div className="space-y-1">
            <div className="font-display text-2xl font-bold tracking-tight text-slate-900">
              RotaBrevet
            </div>
            <p className="text-sm text-slate-600">
              Plataforma de Gestão de Brevets, BRMs e Eventos Ciclísticos
            </p>
          </div>

          <div className="flex border-b border-slate-200 text-xs font-semibold">
            <button
              type="button"
              onClick={() => {
                setAuthMode('signin');
                setAuthError(null);
              }}
              className={`pb-2.5 px-3 border-b-2 transition-colors cursor-pointer ${
                authMode === 'signin'
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              Entrar
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthMode('signup');
                setAuthError(null);
              }}
              className={`pb-2.5 px-3 border-b-2 transition-colors cursor-pointer ${
                authMode === 'signup'
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              Criar Conta
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthMode('reset');
                setAuthError(null);
              }}
              className={`pb-2.5 px-3 border-b-2 transition-colors cursor-pointer ${
                authMode === 'reset'
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              Recuperar Senha
            </button>
          </div>

          {authError && (
            <div className="p-3 rounded-lg border border-red-200 bg-red-50 text-xs text-red-900">
              {authError}
            </div>
          )}

          {authNotice && (
            <div className="p-3 rounded-lg border border-emerald-200 bg-emerald-50 text-xs text-emerald-900">
              {authNotice}
            </div>
          )}

          <form onSubmit={handleAuthSubmit} className="space-y-4">
            {authMode === 'signup' && (
              <div>
                <label
                  htmlFor="auth-fullname"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  Nome completo
                </label>
                <input
                  id="auth-fullname"
                  type="text"
                  required
                  value={authFullName}
                  onChange={(e) => setAuthFullName(e.target.value)}
                  placeholder="Ex.: Marina Almeida"
                  className="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
                />
              </div>
            )}

            <div>
              <label
                htmlFor="auth-email"
                className="block text-xs font-semibold text-slate-700 mb-1"
              >
                E-mail
              </label>
              <input
                id="auth-email"
                type="email"
                required
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                placeholder="voce@clube.org.br"
                className="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>

            {authMode !== 'reset' && (
              <div>
                <label
                  htmlFor="auth-password"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  Senha
                </label>
                <input
                  id="auth-password"
                  type="password"
                  required
                  minLength={6}
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={authBusy}
              className="w-full py-2.5 px-4 rounded-lg bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white text-sm font-semibold transition-colors cursor-pointer flex items-center justify-center gap-2"
            >
              <KeyRound className="w-4 h-4" />
              <span>
                {authBusy
                  ? 'Processando...'
                  : authMode === 'signin'
                    ? 'Entrar com Supabase Auth'
                    : authMode === 'signup'
                      ? 'Cadastrar conta'
                      : 'Enviar link de recuperação'}
              </span>
            </button>
          </form>

          <p className="text-[11px] text-slate-500 border-t border-slate-200 pt-3">
            Acesso multi-organização controlado por JWT Supabase Auth, RBAC e Row Level Security
            (RLS). Ferramenta de apoio operacional — homologações oficiais dependem da ACP /
            Randonneurs Brasil.
          </p>
        </div>
      </div>
    );
  }

  const showRiderClaimPanel =
    !loading &&
    authMe &&
    !authMe.linkedRiderId &&
    (section === 'rider' || (!authMe.isSaasAdmin && authMe.memberships.length === 0));

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:fixed lg:inset-y-0 border-r border-slate-200 bg-white">
        <div className="h-16 px-6 flex items-center justify-between border-b border-slate-200">
          <span className="font-display text-xl font-bold tracking-tight text-slate-900 whitespace-nowrap">
            RotaBrevet
          </span>
        </div>

        {/* Verified Tenant & RBAC Context */}
        <div className="p-4 border-b border-slate-200 space-y-3 bg-slate-50/70">
          {orgSelectorOptions.length > 0 ? (
            <div>
              <label
                htmlFor="tenant-select"
                className="block text-[11px] font-semibold text-slate-500 mb-1"
              >
                Organização Autorizada
              </label>
              <select
                id="tenant-select"
                value={selectedOrgId || orgSelectorOptions[0]?.id || ''}
                onChange={(e) => handleOrganizationChange(e.target.value)}
                className="w-full px-2.5 py-2 text-xs font-medium border border-slate-300 rounded-lg bg-white text-slate-900"
              >
                {orgSelectorOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div className="text-xs text-slate-600">
              <div className="text-[11px] font-semibold text-slate-500">Contexto de Acesso</div>
              <div className="font-medium text-slate-900 mt-0.5">Portal do Ciclista</div>
            </div>
          )}

          <div className="pt-1 border-t border-slate-200/80 text-xs">
            <div className="text-[11px] font-semibold text-slate-500">Sessão Verificada</div>
            <div className="font-medium text-slate-900 truncate mt-0.5">
              {authMe?.user.fullName || authSession.user.email}
            </div>
            <div className="text-[11px] text-blue-700 font-semibold mt-0.5">
              {activeRoleLabel}
            </div>
          </div>
        </div>

        <nav aria-label="Navegação principal" className="flex-1 p-3 space-y-1">
          {navItems
            .filter((item) => allowedSections.includes(item.id))
            .map((item) => {
              const Icon = item.icon;
              const isActive = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setSection(item.id);
                    setSelectedEventId(null);
                  }}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    isActive
                      ? 'bg-blue-700 text-white'
                      : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
        </nav>

        <div className="p-4 border-t border-slate-200 space-y-3">
          <button
            type="button"
            onClick={() => void handleSignOut()}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Encerrar Sessão</span>
          </button>

          <div className="text-[11px] text-slate-500 space-y-1">
            <p className="font-medium text-slate-700">Escopo Regulatório</p>
            <p>
              Plataforma de apoio operacional. Homologações oficiais dependem exclusivamente da ACP
              / Randonneurs Brasil.
            </p>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-black/40" onClick={() => setMobileMenuOpen(false)} />
          <div className="relative w-72 max-w-[85vw] bg-white h-full border-r border-slate-200 flex flex-col z-10">
            <div className="h-14 px-4 flex items-center justify-between border-b border-slate-200">
              <span className="font-display text-lg font-bold text-slate-900">RotaBrevet</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-2 text-slate-600 cursor-pointer"
                aria-label="Fechar menu"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-4 border-b border-slate-200 space-y-3">
              {orgSelectorOptions.length > 0 && (
                <select
                  value={selectedOrgId || orgSelectorOptions[0]?.id || ''}
                  onChange={(e) => handleOrganizationChange(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  {orgSelectorOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              )}
              <div className="text-xs text-slate-700 font-medium">
                {authMe?.user.fullName || authSession.user.email} · {activeRoleLabel}
              </div>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {navItems
                .filter((item) => allowedSections.includes(item.id))
                .map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setSection(item.id);
                        setSelectedEventId(null);
                        setMobileMenuOpen(false);
                      }}
                      className={`w-full flex items-center gap-3 px-3 py-3 rounded-lg text-sm font-medium cursor-pointer ${
                        section === item.id
                          ? 'bg-blue-700 text-white'
                          : 'text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
            </nav>
            <div className="p-4 border-t border-slate-200">
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="w-full flex items-center justify-center gap-2 px-3 py-2.5 text-xs font-semibold rounded-lg border border-slate-300 text-slate-700 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Encerrar Sessão</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
        <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-8 flex items-center justify-between gap-4 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg border border-slate-200 text-slate-700 cursor-pointer"
              aria-label="Abrir navegação"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-sm sm:text-base font-semibold text-slate-900 truncate">
              {sectionTitle}
            </h1>
          </div>

          <div className="hidden md:flex items-center gap-2 text-xs text-slate-600 whitespace-nowrap shrink-0">
            <span>{activeMembership?.organizationName || activeTenant.name}</span>
            <span aria-hidden="true">·</span>
            <span>{activeRoleLabel}</span>
          </div>

          <div className="shrink-0">
            <button
              type="button"
              onClick={() => {
                setSection(
                  authMe?.isSaasAdmin
                    ? 'governance'
                    : allowedSections.includes('fiscal')
                      ? 'fiscal'
                      : 'rider',
                );
                setSelectedEventId(null);
              }}
              className="px-3.5 py-2 text-xs font-semibold rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {authMe?.isSaasAdmin
                ? 'Admin SaaS'
                : allowedSections.includes('fiscal')
                  ? 'Modo Campo Fiscal'
                  : 'Minha Qualificação'}
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-8 max-w-7xl w-full mx-auto space-y-6">
          {loading && (
            <div className="space-y-4">
              <div className="h-24 bg-slate-200/70 rounded-xl animate-pulse" />
              <div className="h-64 bg-slate-200/70 rounded-xl animate-pulse" />
            </div>
          )}

          {error && (
            <div className="p-4 rounded-xl border border-red-200 bg-red-50 text-sm text-red-900 flex flex-wrap items-center justify-between gap-3">
              <div>{error}</div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void loadIdentityAndBootstrap()}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-red-300 bg-white text-red-900 hover:bg-red-100 cursor-pointer"
                >
                  Tentar novamente
                </button>
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-red-700 text-white hover:bg-red-800 cursor-pointer"
                >
                  Encerrar Sessão
                </button>
              </div>
            </div>
          )}

          {/* Self-onboarding / Claim Rider Profile when user has no linked rider yet */}
          {showRiderClaimPanel && (
            <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-4">
              <div className="flex items-start gap-3">
                <UserCheck className="w-5 h-5 text-blue-700 shrink-0 mt-0.5" />
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    Vincular ou Criar Perfil de Ciclista
                  </h2>
                  <p className="text-xs text-slate-600 mt-1">
                    Sua conta (<span className="font-medium">{authMe.user.email}</span>) ainda não
                    possui um perfil esportivo vinculado. Cadastre seus dados mínimos ou reivindique
                    um cadastro pré-existente com token da organização.
                  </p>
                </div>
              </div>

              <div className="flex gap-2 border-b border-slate-200 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setClaimTab('register')}
                  className={`pb-2 px-3 border-b-2 cursor-pointer ${
                    claimTab === 'register'
                      ? 'border-blue-700 text-blue-700'
                      : 'border-transparent text-slate-500'
                  }`}
                >
                  Cadastro / E-mail Verificado
                </button>
                <button
                  type="button"
                  onClick={() => setClaimTab('token')}
                  className={`pb-2 px-3 border-b-2 cursor-pointer ${
                    claimTab === 'token'
                      ? 'border-blue-700 text-blue-700'
                      : 'border-transparent text-slate-500'
                  }`}
                >
                  Reivindicar por Token
                </button>
              </div>

              {claimFeedback && (
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-800">
                  {claimFeedback}
                </div>
              )}

              <form onSubmit={handleClaimRider} className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {claimTab === 'register' ? (
                  <>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Nome completo
                      </label>
                      <input
                        type="text"
                        required
                        value={claimName}
                        onChange={(e) => setClaimName(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Data de nascimento
                      </label>
                      <input
                        type="date"
                        required
                        value={claimBirthDate}
                        onChange={(e) => setClaimBirthDate(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Cidade / UF
                      </label>
                      <input
                        type="text"
                        required
                        value={claimCityState}
                        onChange={(e) => setClaimCityState(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Clube de afiliação (opcional)
                      </label>
                      <input
                        type="text"
                        value={claimClub}
                        onChange={(e) => setClaimClub(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Contato de emergência (nome)
                      </label>
                      <input
                        type="text"
                        value={claimEmergencyName}
                        onChange={(e) => setClaimEmergencyName(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Telefone de emergência
                      </label>
                      <input
                        type="text"
                        value={claimEmergencyPhone}
                        onChange={(e) => setClaimEmergencyPhone(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                      />
                    </div>
                    <label className="md:col-span-2 flex items-center gap-2 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={claimMarketing}
                        onChange={(e) => setClaimMarketing(e.target.checked)}
                      />
                      <span>Aceito receber comunicados opcionais (LGPD — opt-in separado)</span>
                    </label>
                  </>
                ) : (
                  <>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        ID do Ciclista (UUID)
                      </label>
                      <input
                        type="text"
                        required
                        value={claimRiderId}
                        onChange={(e) => setClaimRiderId(e.target.value)}
                        placeholder="00000000-0000-0000-0000-000000000000"
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Token de Reivindicação
                      </label>
                      <input
                        type="text"
                        required
                        minLength={8}
                        value={claimToken}
                        onChange={(e) => setClaimToken(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg font-mono"
                      />
                    </div>
                  </>
                )}

                <div className="md:col-span-2">
                  <button
                    type="submit"
                    disabled={claimBusy}
                    className="px-4 py-2.5 rounded-lg bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white text-xs font-semibold cursor-pointer"
                  >
                    {claimBusy ? 'Vinculando...' : 'Confirmar Vinculação'}
                  </button>
                </div>
              </form>
            </section>
          )}

          {!loading && data && (
            <>
              {section === 'events' && !selectedEvent && (
                <EventsDashboardView
                  data={data}
                  session={session}
                  activeTenant={activeTenant}
                  onSelectEvent={(id) => setSelectedEventId(id)}
                  onRefresh={loadIdentityAndBootstrap}
                />
              )}

              {section === 'events' && selectedEvent && (
                <EventDetailView
                  event={selectedEvent}
                  data={data}
                  session={session}
                  onBack={() => setSelectedEventId(null)}
                  onRefresh={loadIdentityAndBootstrap}
                />
              )}

              {section === 'fiscal' && (
                <FiscalOfflineConsole
                  data={data}
                  session={session}
                  onRefresh={loadIdentityAndBootstrap}
                />
              )}

              {section === 'results' && (
                <ResultsHomologationView
                  data={data}
                  session={session}
                  onRefresh={loadIdentityAndBootstrap}
                />
              )}

              {section === 'rider' && data.riders.length > 0 && (
                <RiderPortalView
                  data={data}
                  session={session}
                  activeRiderId={activeRiderId || data.riders[0].id}
                  onChangeRider={setActiveRiderId}
                  onRefresh={loadIdentityAndBootstrap}
                />
              )}

              {section === 'governance' && (
                <GovernanceRulesView
                  data={data}
                  session={session}
                  isSaasAdmin={Boolean(authMe?.isSaasAdmin)}
                  currentUserId={authMe?.user.id || ''}
                  onRefresh={loadIdentityAndBootstrap}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
