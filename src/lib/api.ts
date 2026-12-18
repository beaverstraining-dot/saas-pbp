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

export interface VerifiedMembershipSummary {
  membershipId: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  roleCode: string;
  roleDisplayName?: string;
  organizationRoleId?: string | null;
  uiRole: UserRole;
  permissions: string[];
  allowBrm: boolean;
  authorizationStatus: string;
}

export interface AuthMeResponse {
  user: {
    id: string;
    email: string;
    fullName: string;
  };
  isSaasAdmin: boolean;
  linkedRiderId: string | null;
  memberships: VerifiedMembershipSummary[];
  activeOrganizationId: string | null;
  effectiveRole: UserRole;
  permissions: string[];
}

export interface AdminOverviewResponse {
  organizations: {
    total: number;
    active: number;
    inactive: number;
    suspended: number;
    authorizedBrm: number;
    amateurOnly: number;
    pendingValidation: number;
  };
  users: {
    totalAuthUsers: number;
    confirmedAuthUsers: number;
    unconfirmedAuthUsers: number;
  };
  memberships: {
    total: number;
    active: number;
    suspended: number;
    revoked: number;
    invited: number;
  };
  saasAdmins: {
    total: number;
    active: number;
    founderEmail: string;
    founderConfigured: boolean;
  };
  events: {
    total: number;
    published: number;
    inOperation: number;
    closed: number;
  };
  riders: {
    total: number;
  };
}

export interface AdminOrgMemberSummary {
  membershipId: string;
  userId: string;
  email: string;
  fullName: string;
  roleId: string;
  roleCode: string;
  roleName: string;
  organizationRoleId: string | null;
  organizationRoleName: string | null;
  status: string;
  createdAt: string;
}

export interface AdminOrganizationSummary {
  id: string;
  slug: string;
  name: string;
  legalName: string | null;
  cityState: string;
  acpCode: string | null;
  authorizationStatus: string;
  sanctionEntity: string;
  sanctionReference: string;
  allowBrm: boolean;
  allowAmateur: boolean;
  contactEmail: string;
  isActive: boolean;
  createdAt: string;
  eventCount: number;
  closedEventCount: number;
  memberCount: number;
  activeMemberCount: number;
  members: AdminOrgMemberSummary[];
}

export interface AdminOrganizationsResponse {
  organizations: AdminOrganizationSummary[];
  roles: Array<{ id: string; code: string; name: string }>;
  organizationRoles: Array<{
    id: string;
    organizationId: string;
    roleId: string;
    displayName: string;
    isActive: boolean;
  }>;
}

export interface AdminUserMembershipSummary {
  membershipId: string;
  organizationId: string;
  organizationName: string;
  roleId: string;
  roleCode: string;
  roleName: string;
  organizationRoleId: string | null;
  organizationRoleName: string | null;
  status: string;
}

export interface AdminUserSummary {
  id: string;
  email: string;
  fullName: string;
  isConfirmed: boolean;
  emailConfirmedAt: string | null;
  createdAt: string | null;
  lastSignInAt: string | null;
  isSaasAdmin: boolean;
  memberships: AdminUserMembershipSummary[];
}

export interface AdminUsersResponse {
  users: AdminUserSummary[];
  pagination: {
    page: number;
    perPage: number;
    total: number;
    totalPages: number;
  };
}

export interface AdminSaasAdminSummary {
  userId: string;
  email: string;
  fullName: string;
  isActive: boolean;
  isPrimaryFounder: boolean;
  grantedBy: string | null;
  grantedByEmail: string | null;
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdminSaasAdminsResponse {
  admins: AdminSaasAdminSummary[];
  founderEmail: string;
}

export interface ApiSession {
  accessToken: string;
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
  if (session.accessToken) {
    headers.set('Authorization', `Bearer ${session.accessToken}`);
  }
  if (session.tenantId) {
    headers.set('x-organization-id', session.tenantId);
  }
  if (session.deviceId) {
    headers.set('x-device-id', session.deviceId);
  }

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
