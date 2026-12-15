import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Award,
  Calendar,
  ClipboardCheck,
  Menu,
  Radio,
  ShieldCheck,
  X,
} from 'lucide-react';
import { EventsDashboardView } from './components/EventsDashboardView.tsx';
import { EventDetailView } from './components/EventDetailView.tsx';
import { FiscalOfflineConsole } from './components/FiscalOfflineConsole.tsx';
import { GovernanceRulesView } from './components/GovernanceRulesView.tsx';
import { ResultsHomologationView } from './components/ResultsHomologationView.tsx';
import { RiderPortalView } from './components/RiderPortalView.tsx';
import { apiRequest, type ApiSession, type BootstrapData } from './lib/api.ts';
import type { UserRole } from './shared/types.ts';

type NavSection = 'events' | 'fiscal' | 'results' | 'rider' | 'governance';

const ROLE_OPTIONS: Array<{ value: UserRole; label: string; defaultActor: string }> = [
  { value: 'organizer', label: 'Organizador / Diretor', defaultActor: 'Diretor de Prova' },
  { value: 'fiscal', label: 'Fiscal de Controle', defaultActor: 'Fiscal Carlos' },
  { value: 'start_finish', label: 'Equipe Largada/Chegada', defaultActor: 'Equipe Largada' },
  { value: 'results_officer', label: 'Responsável Resultados', defaultActor: 'Apurador Oficial' },
  { value: 'rider', label: 'Ciclista', defaultActor: 'Marina Almeida' },
  { value: 'saas_admin', label: 'Admin SaaS', defaultActor: 'Admin RotaBrevet' },
  { value: 'auditor', label: 'Auditor / Consulta', defaultActor: 'Auditor Externo' },
];

const ROLE_ALLOWED_SECTIONS: Record<UserRole, NavSection[]> = {
  organizer: ['events', 'fiscal', 'results', 'governance'],
  fiscal: ['fiscal', 'events'],
  start_finish: ['events', 'fiscal'],
  results_officer: ['results', 'events', 'governance'],
  rider: ['rider', 'events'],
  saas_admin: ['governance', 'events', 'results'],
  auditor: ['governance', 'results', 'events'],
};

export default function App() {
  const [tenantId, setTenantId] = useState<string>('tenant-audax-sp');
  const [role, setRole] = useState<UserRole>('organizer');
  const [activeRiderId, setActiveRiderId] = useState<string>('rider-marina');
  const [section, setSection] = useState<NavSection>('events');
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [data, setData] = useState<BootstrapData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const session: ApiSession = useMemo(() => {
    const roleMeta = ROLE_OPTIONS.find((r) => r.value === role) ?? ROLE_OPTIONS[0];
    return {
      tenantId,
      role,
      actorName: roleMeta.defaultActor,
      deviceId: role === 'fiscal' ? 'MOBILE-CAMPO-01' : 'WEB-PAINEL-01',
    };
  }, [tenantId, role]);

  const loadData = useCallback(async () => {
    setError(null);
    try {
      const next = await apiRequest<BootstrapData>(
        `/api/bootstrap?riderId=${encodeURIComponent(activeRiderId)}`,
        session,
      );
      setData(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao carregar dados da plataforma.');
    } finally {
      setLoading(false);
    }
  }, [session, activeRiderId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Keep selected section valid when switching role
  const handleRoleChange = (nextRole: UserRole) => {
    setRole(nextRole);
    setSelectedEventId(null);
    const allowed = ROLE_ALLOWED_SECTIONS[nextRole];
    if (!allowed.includes(section)) {
      setSection(allowed[0]);
    }
  };

  const handleTenantChange = (nextTenantId: string) => {
    setTenantId(nextTenantId);
    setSelectedEventId(null);
  };

  const activeTenant = useMemo(
    () => data?.tenants.find((t) => t.id === tenantId) ?? data?.tenants[0],
    [data?.tenants, tenantId],
  );

  const selectedEvent = useMemo(
    () => (selectedEventId ? data?.events.find((e) => e.id === selectedEventId) ?? null : null),
    [data?.events, selectedEventId],
  );

  const navItems: Array<{ id: NavSection; label: string; icon: typeof Calendar }> = [
    { id: 'events', label: 'Eventos e Percursos', icon: Calendar },
    { id: 'fiscal', label: 'Console Fiscal Offline', icon: Radio },
    { id: 'results', label: 'Resultados e Homologação', icon: ClipboardCheck },
    { id: 'rider', label: 'Portal do Ciclista e PBP', icon: Award },
    { id: 'governance', label: 'Regras e Auditoria', icon: ShieldCheck },
  ];

  const allowedSections = ROLE_ALLOWED_SECTIONS[role];

  const sectionTitle =
    selectedEvent && section === 'events'
      ? `Eventos / ${selectedEvent.name}`
      : navItems.find((n) => n.id === section)?.label ?? 'RotaBrevet';

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:fixed lg:inset-y-0 border-r border-slate-200 bg-white">
        <div className="h-16 px-6 flex items-center border-b border-slate-200">
          <span className="font-display text-xl font-bold tracking-tight text-slate-900 whitespace-nowrap">
            RotaBrevet
          </span>
        </div>

        {/* Multi-tenant & RBAC Switchers */}
        <div className="p-4 border-b border-slate-200 space-y-3 bg-slate-50/70">
          <div>
            <label
              htmlFor="tenant-select"
              className="block text-[11px] font-semibold text-slate-500 mb-1"
            >
              Organização (Tenant)
            </label>
            <select
              id="tenant-select"
              value={tenantId}
              onChange={(e) => handleTenantChange(e.target.value)}
              className="w-full px-2.5 py-2 text-xs font-medium border border-slate-300 rounded-lg bg-white text-slate-900"
            >
              {(data?.tenants ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="role-select"
              className="block text-[11px] font-semibold text-slate-500 mb-1"
            >
              Perfil de Acesso (RBAC)
            </label>
            <select
              id="role-select"
              value={role}
              onChange={(e) => handleRoleChange(e.target.value as UserRole)}
              className="w-full px-2.5 py-2 text-xs font-medium border border-slate-300 rounded-lg bg-white text-slate-900"
            >
              {ROLE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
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

        <div className="p-4 border-t border-slate-200 text-[11px] text-slate-500 space-y-1">
          <p className="font-medium text-slate-700">Escopo Regulatório</p>
          <p>
            Plataforma de apoio operacional. Homologações oficiais dependem exclusivamente da ACP / Randonneurs Brasil.
          </p>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/40"
            onClick={() => setMobileMenuOpen(false)}
          />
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
              <select
                value={tenantId}
                onChange={(e) => handleTenantChange(e.target.value)}
                className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                {(data?.tenants ?? []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
              <select
                value={role}
                onChange={(e) => handleRoleChange(e.target.value as UserRole)}
                className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                {ROLE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <nav className="p-3 space-y-1">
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
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 lg:pl-64 flex flex-col min-w-0">
        {/* Top Bar Contract: Breadcrumb / Context / 1 Primary Action */}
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
            <span>{activeTenant?.name}</span>
            <span aria-hidden="true">·</span>
            <span>{ROLE_OPTIONS.find((r) => r.value === role)?.label}</span>
          </div>

          <div className="shrink-0">
            <button
              type="button"
              onClick={() => {
                setSection(role === 'rider' ? 'rider' : 'fiscal');
                setSelectedEventId(null);
              }}
              className="px-3.5 py-2 text-xs font-semibold rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {role === 'rider' ? 'Minha Qualificação' : 'Modo Campo Fiscal'}
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-8 max-w-7xl w-full mx-auto">
          {loading && (
            <div className="space-y-4">
              <div className="h-24 bg-slate-200/70 rounded-xl animate-pulse" />
              <div className="h-64 bg-slate-200/70 rounded-xl animate-pulse" />
            </div>
          )}

          {error && (
            <div className="p-4 rounded-xl border border-red-200 bg-red-50 text-sm text-red-900">
              {error}
            </div>
          )}

          {!loading && data && activeTenant && (
            <>
              {section === 'events' && !selectedEvent && (
                <EventsDashboardView
                  data={data}
                  session={session}
                  activeTenant={activeTenant}
                  onSelectEvent={(id) => setSelectedEventId(id)}
                  onRefresh={loadData}
                />
              )}

              {section === 'events' && selectedEvent && (
                <EventDetailView
                  event={selectedEvent}
                  data={data}
                  session={session}
                  onBack={() => setSelectedEventId(null)}
                  onRefresh={loadData}
                />
              )}

              {section === 'fiscal' && (
                <FiscalOfflineConsole data={data} session={session} onRefresh={loadData} />
              )}

              {section === 'results' && (
                <ResultsHomologationView data={data} session={session} onRefresh={loadData} />
              )}

              {section === 'rider' && (
                <RiderPortalView
                  data={data}
                  session={session}
                  activeRiderId={activeRiderId}
                  onChangeRider={setActiveRiderId}
                  onRefresh={loadData}
                />
              )}

              {section === 'governance' && (
                <GovernanceRulesView data={data} session={session} onRefresh={loadData} />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
