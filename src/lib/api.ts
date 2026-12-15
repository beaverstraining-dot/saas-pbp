import type {
  AbandonmentRecord,
  AuditLog,
  CheckinRecord,
  ControlPoint,
  CyclingEvent,
  FinancialLedgerEntry,
  HomologationSubmission,
  IncidentRecord,
  PassageRecord,
  QualificationEvaluation,
  Registration,
  ResultCalculation,
  ResultRevision,
  RiderProfile,
  RouteVersion,
  RuleVersion,
  StartWaveRecord,
  Tenant,
  UserRole,
} from '../shared/types.ts';

export interface BootstrapData {
  tenants: Tenant[];
  ruleVersions: RuleVersion[];
  riders: RiderProfile[];
  events: CyclingEvent[];
  routeVersions: RouteVersion[];
  controls: ControlPoint[];
  registrations: Registration[];
  checkins: CheckinRecord[];
  starts: StartWaveRecord[];
  passages: PassageRecord[];
  incidents: IncidentRecord[];
  abandonments: AbandonmentRecord[];
  results: ResultCalculation[];
  resultRevisions: ResultRevision[];
  homologations: HomologationSubmission[];
  ledger: FinancialLedgerEntry[];
  auditLogs: AuditLog[];
  qualifications: {
    pbp2027: QualificationEvaluation;
    sr2026: QualificationEvaluation;
  };
}

export interface ApiSession {
  tenantId: string;
  role: UserRole;
  actorName: string;
  deviceId: string;
}

export async function apiRequest<T>(
  path: string,
  session: ApiSession,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set('x-tenant-id', session.tenantId);
  headers.set('x-actor-role', session.role);
  headers.set('x-actor-name', session.actorName);
  headers.set('x-device-id', session.deviceId);

  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...options, headers });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Erro HTTP ${res.status}`);
  }
  return data;
}
