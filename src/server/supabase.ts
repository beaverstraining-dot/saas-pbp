import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Request } from 'express';
import type { UserRole } from '../shared/types.ts';

export class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SupabasePublicConfig {
  configured: boolean;
  authConfigured: boolean;
  url: string;
  anonKey: string;
  projectId: string;
  missingEnvVars: string[];
}

export interface VerifiedMembership {
  membershipId: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  roleCode: string;
  uiRole: UserRole;
  permissions: string[];
  allowBrm: boolean;
  authorizationStatus: string;
}

export interface AuthenticatedContext {
  userId: string;
  email: string;
  fullName: string;
  accessToken: string;
  isSaasAdmin: boolean;
  linkedRiderId: string | null;
  memberships: VerifiedMembership[];
  activeMembership: VerifiedMembership | null;
  activeOrganizationId: string | null;
  effectiveRole: UserRole;
  permissions: Set<string>;
  deviceId: string;
}

let cachedAdminClient: SupabaseClient | null = null;
let cachedAdminKeySignature = '';

function readEnv(key: string): string {
  return (process.env[key] || '').trim();
}

export function getSupabasePublicConfig(): SupabasePublicConfig {
  const url = readEnv('SUPABASE_URL') || readEnv('VITE_SUPABASE_URL');
  const anonKey = readEnv('SUPABASE_ANON_KEY') || readEnv('VITE_SUPABASE_ANON_KEY');
  const serviceKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  const match = url.match(/https:\/\/([a-z0-9-]+)\.supabase\.co/i);

  const missingEnvVars: string[] = [];
  if (!url) missingEnvVars.push('SUPABASE_URL');
  if (!anonKey) missingEnvVars.push('SUPABASE_ANON_KEY');
  if (!serviceKey) missingEnvVars.push('SUPABASE_SERVICE_ROLE_KEY');

  return {
    configured: Boolean(url && anonKey && serviceKey),
    authConfigured: Boolean(url && anonKey),
    url,
    anonKey,
    projectId: match?.[1] || 'leawgsvecfrhttsdmiyc',
    missingEnvVars,
  };
}

export function getSupabaseAdmin(): SupabaseClient {
  const { url, anonKey, missingEnvVars } = getSupabasePublicConfig();
  const serviceKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');

  if (!url || !anonKey || !serviceKey) {
    throw new HttpError(
      503,
      `Integração Supabase pendente de configuração no servidor. Variáveis ausentes: ${missingEnvVars.join(', ')}.`,
    );
  }

  const signature = `${url}::${serviceKey.slice(0, 12)}`;
  if (!cachedAdminClient || cachedAdminKeySignature !== signature) {
    cachedAdminClient = createClient(url, serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedAdminKeySignature = signature;
  }

  return cachedAdminClient;
}

export function createUserSupabaseClient(accessToken: string): SupabaseClient {
  const { url, anonKey } = getSupabasePublicConfig();
  if (!url || !anonKey) {
    throw new HttpError(
      503,
      'Credenciais públicas do Supabase (SUPABASE_URL e SUPABASE_ANON_KEY) não configuradas.',
    );
  }

  return createClient(url, anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  });
}

export function mapDbRoleToUiRole(
  roleCode: string | null | undefined,
  isSaasAdmin: boolean,
): UserRole {
  if (roleCode === 'org_admin' || roleCode === 'event_director') return 'organizer';
  if (roleCode === 'control_fiscal') return 'fiscal';
  if (roleCode === 'start_finish_staff') return 'start_finish';
  if (roleCode === 'results_officer') return 'results_officer';
  if (roleCode === 'auditor') return 'auditor';
  if (isSaasAdmin) return 'saas_admin';
  return 'rider';
}

interface RawMembershipRow {
  id: string;
  organization_id: string;
  role_id: string;
  organization_role_id: string | null;
  status: string;
  organizations: {
    id: string;
    name: string;
    slug: string;
    is_active: boolean;
    allow_brm: boolean;
    authorization_status: string;
  } | null;
  roles: {
    id: string;
    code: string;
  } | null;
  organization_roles: {
    id: string;
    role_id: string;
    is_active: boolean;
    roles: {
      code: string;
    } | null;
  } | null;
}

export async function resolveAuthenticatedContext(
  req: Request,
  explicitOrgId?: string,
): Promise<AuthenticatedContext> {
  const admin = getSupabaseAdmin();
  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token) {
    throw new HttpError(401, 'Autenticação obrigatória via Supabase Auth.');
  }

  const { data: userData, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !userData?.user) {
    throw new HttpError(401, 'Sessão Supabase inválida ou expirada. Faça login novamente.');
  }

  const user = userData.user;
  const fullName =
    (typeof user.user_metadata?.full_name === 'string' && user.user_metadata.full_name.trim()) ||
    (typeof user.user_metadata?.name === 'string' && user.user_metadata.name.trim()) ||
    user.email ||
    'Usuário RotaBrevet';

  const [membershipsRes, saasAdminRes, riderLinkRes] = await Promise.all([
    admin
      .from('memberships')
      .select(
        `
        id,
        organization_id,
        role_id,
        organization_role_id,
        status,
        organizations:organization_id (
          id,
          name,
          slug,
          is_active,
          allow_brm,
          authorization_status
        ),
        roles:role_id (
          id,
          code
        ),
        organization_roles:organization_role_id (
          id,
          role_id,
          is_active,
          roles:role_id (
            code
          )
        )
      `,
      )
      .eq('user_id', user.id)
      .eq('status', 'active'),
    admin
      .from('saas_platform_admins')
      .select('user_id, is_active')
      .eq('user_id', user.id)
      .eq('is_active', true)
      .maybeSingle(),
    admin
      .from('rider_auth_links')
      .select('rider_id')
      .eq('user_id', user.id)
      .maybeSingle(),
  ]);

  if (membershipsRes.error) {
    throw new HttpError(500, `Falha ao verificar vínculos organizacionais: ${membershipsRes.error.message}`);
  }

  const isSaasAdmin = Boolean(saasAdminRes.data?.is_active);
  const linkedRiderId = riderLinkRes.data?.rider_id ?? null;

  const rawRows = (membershipsRes.data || []) as unknown as RawMembershipRow[];
  const activeRows = rawRows.filter(
    (m) =>
      m.organizations?.is_active === true &&
      (!m.organization_role_id || m.organization_roles?.is_active === true),
  );

  // Resolve permissions per active membership (respecting organization_role_permissions overrides)
  const roleIds = Array.from(
    new Set(
      activeRows.map((m) => m.organization_roles?.role_id || m.role_id).filter(Boolean),
    ),
  );
  const orgRoleIds = Array.from(
    new Set(activeRows.map((m) => m.organization_role_id).filter((x): x is string => Boolean(x))),
  );

  const [basePermsRes, orgPermsRes] = await Promise.all([
    roleIds.length > 0
      ? admin
          .from('role_permissions')
          .select('role_id, permissions:permission_id ( code )')
          .in('role_id', roleIds)
      : Promise.resolve({ data: [], error: null }),
    orgRoleIds.length > 0
      ? admin
          .from('organization_role_permissions')
          .select('organization_role_id, permissions:permission_id ( code )')
          .in('organization_role_id', orgRoleIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const basePermMap = new Map<string, string[]>();
  for (const row of (basePermsRes.data || []) as Array<{
    role_id: string;
    permissions: { code: string } | { code: string }[] | null;
  }>) {
    const code = Array.isArray(row.permissions) ? row.permissions[0]?.code : row.permissions?.code;
    if (!code) continue;
    const list = basePermMap.get(row.role_id) ?? [];
    list.push(code);
    basePermMap.set(row.role_id, list);
  }

  const orgPermMap = new Map<string, string[]>();
  for (const row of (orgPermsRes.data || []) as Array<{
    organization_role_id: string;
    permissions: { code: string } | { code: string }[] | null;
  }>) {
    const code = Array.isArray(row.permissions) ? row.permissions[0]?.code : row.permissions?.code;
    if (!code) continue;
    const list = orgPermMap.get(row.organization_role_id) ?? [];
    list.push(code);
    orgPermMap.set(row.organization_role_id, list);
  }

  const memberships: VerifiedMembership[] = activeRows.map((m) => {
    const effectiveRoleId = m.organization_roles?.role_id || m.role_id;
    const roleCode = m.organization_roles?.roles?.code || m.roles?.code || 'auditor';
    const hasCustomOverride =
      m.organization_role_id !== null &&
      orgPermMap.has(m.organization_role_id) &&
      (orgPermMap.get(m.organization_role_id)?.length ?? 0) > 0;
    const perms = hasCustomOverride
      ? (orgPermMap.get(m.organization_role_id!) ?? [])
      : (basePermMap.get(effectiveRoleId) ?? []);

    return {
      membershipId: m.id,
      organizationId: m.organization_id,
      organizationName: m.organizations?.name || 'Organização',
      organizationSlug: m.organizations?.slug || '',
      roleCode,
      uiRole: mapDbRoleToUiRole(roleCode, isSaasAdmin),
      permissions: perms,
      allowBrm: Boolean(m.organizations?.allow_brm),
      authorizationStatus: m.organizations?.authorization_status || 'amateur_only',
    };
  });

  const requestedOrg =
    explicitOrgId ||
    (typeof req.headers['x-organization-id'] === 'string' && req.headers['x-organization-id'].trim()) ||
    (typeof req.query.organizationId === 'string' && req.query.organizationId.trim()) ||
    '';

  let activeMembership: VerifiedMembership | null = null;
  let activeOrganizationId: string | null = null;

  if (requestedOrg) {
    const matched = memberships.find((m) => m.organizationId === requestedOrg);
    if (matched) {
      activeMembership = matched;
      activeOrganizationId = matched.organizationId;
    } else if (isSaasAdmin) {
      activeOrganizationId = requestedOrg;
    } else if (!linkedRiderId) {
      throw new HttpError(
        403,
        'Acesso negado: usuário autenticado não possui vínculo ativo nesta organização.',
      );
    }
  } else if (memberships.length > 0) {
    activeMembership = memberships[0];
    activeOrganizationId = memberships[0].organizationId;
  }

  const effectiveRole: UserRole = activeMembership
    ? activeMembership.uiRole
    : isSaasAdmin
      ? 'saas_admin'
      : 'rider';

  const permissions = new Set<string>(activeMembership?.permissions ?? []);
  const deviceId =
    (typeof req.headers['x-device-id'] === 'string' && req.headers['x-device-id'].trim()) ||
    'WEB-BROWSER';

  return {
    userId: user.id,
    email: user.email || '',
    fullName,
    accessToken: token,
    isSaasAdmin,
    linkedRiderId,
    memberships,
    activeMembership,
    activeOrganizationId,
    effectiveRole,
    permissions,
    deviceId,
  };
}

export function assertPermission(ctx: AuthenticatedContext, permissionCode: string): void {
  if (ctx.isSaasAdmin) return;
  if (!ctx.activeMembership || !ctx.permissions.has(permissionCode)) {
    throw new HttpError(
      403,
      `Permissão insuficiente (${permissionCode}) para o perfil autenticado na organização ativa.`,
    );
  }
}

export function assertOrgPermission(
  ctx: AuthenticatedContext,
  organizationId: string,
  permissionCode: string,
): VerifiedMembership | null {
  if (ctx.isSaasAdmin) return ctx.activeMembership;
  const matched = ctx.memberships.find((m) => m.organizationId === organizationId);
  if (!matched || !matched.permissions.includes(permissionCode)) {
    throw new HttpError(
      403,
      `Acesso negado: organização ou permissão (${permissionCode}) não autorizada para esta conta.`,
    );
  }
  return matched;
}
