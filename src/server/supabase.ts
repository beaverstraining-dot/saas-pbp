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
  roleDisplayName: string;
  organizationRoleId: string | null;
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

export function getSupabaseAdmin(adminClientOverride?: SupabaseClient): SupabaseClient {
  if (adminClientOverride) return adminClientOverride;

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

interface MembershipRow {
  id: string;
  organization_id: string;
  role_id: string;
  organization_role_id: string | null;
  status: string;
}

interface OrganizationRow {
  id: string;
  name: string;
  slug: string;
  is_active: boolean;
  allow_brm: boolean;
  authorization_status: string;
}

interface RoleRow {
  id: string;
  code: string;
  name: string;
}

interface OrganizationRoleRow {
  id: string;
  organization_id: string;
  role_id: string;
  display_name: string;
  is_active: boolean;
}

interface PermissionRow {
  id: string;
  code: string;
}

interface RolePermissionRow {
  role_id: string;
  permission_id: string;
}

interface OrgRolePermissionRow {
  organization_id: string;
  organization_role_id: string;
  permission_id: string;
}

export async function resolveAuthenticatedContext(
  req: Request,
  explicitOrgId?: string,
  adminClientOverride?: SupabaseClient,
): Promise<AuthenticatedContext> {
  if (!adminClientOverride) {
    const cfg = getSupabasePublicConfig();
    if (!cfg.configured) {
      throw new HttpError(
        503,
        `Integração Supabase pendente de configuração no servidor. Variáveis ausentes: ${cfg.missingEnvVars.join(', ')}.`,
      );
    }
  }

  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token) {
    throw new HttpError(401, 'Autenticação obrigatória via Supabase Auth.');
  }

  // Execute identity, membership, and RBAC resolution under the authenticated user's
  // Supabase Auth JWT (`authenticated` role + PostgreSQL RLS) rather than bypassing RLS with service_role.
  const db = adminClientOverride ?? createUserSupabaseClient(token);

  const { data: userData, error: userErr } = await db.auth.getUser(token);
  if (userErr || !userData?.user) {
    throw new HttpError(401, 'Sessão Supabase inválida ou expirada. Faça login novamente.');
  }

  const user = userData.user;
  const fullName =
    (typeof user.user_metadata?.full_name === 'string' && user.user_metadata.full_name.trim()) ||
    (typeof user.user_metadata?.name === 'string' && user.user_metadata.name.trim()) ||
    user.email ||
    'Usuário RotaBrevet';

  // Query base tables directly without PostgREST composite-FK resource embedding
  // (avoids schema-cache errors on composite FKs such as fk_membership_org_role).
  const [membershipsRes, saasAdminRes, riderLinkRes] = await Promise.all([
    db
      .from('memberships')
      .select('id, organization_id, role_id, organization_role_id, status')
      .eq('user_id', user.id)
      .eq('status', 'active'),
    db
      .from('saas_platform_admins')
      .select('user_id, is_active')
      .eq('user_id', user.id)
      .eq('is_active', true)
      .maybeSingle(),
    db
      .from('rider_auth_links')
      .select('rider_id')
      .eq('user_id', user.id)
      .maybeSingle(),
  ]);

  if (membershipsRes.error) {
    throw new HttpError(
      500,
      `Falha ao verificar vínculos organizacionais: ${membershipsRes.error.message}`,
    );
  }
  if (saasAdminRes.error) {
    throw new HttpError(
      500,
      `Falha ao verificar privilégios globais SaaS: ${saasAdminRes.error.message}`,
    );
  }
  if (riderLinkRes.error) {
    throw new HttpError(
      500,
      `Falha ao verificar vínculo de ciclista: ${riderLinkRes.error.message}`,
    );
  }

  // Require real Supabase Auth UUID match AND verified email identity (never unconfirmed email comparison)
  const isSaasAdmin = Boolean(
    saasAdminRes.data?.is_active === true &&
      String(saasAdminRes.data?.user_id || '') === String(user.id) &&
      Boolean(user.email_confirmed_at),
  );
  const linkedRiderId = riderLinkRes.data?.rider_id ? String(riderLinkRes.data.rider_id) : null;
  const rawMemberships = (membershipsRes.data || []) as MembershipRow[];

  let memberships: VerifiedMembership[] = [];

  if (rawMemberships.length > 0) {
    const orgIds = Array.from(new Set(rawMemberships.map((m) => m.organization_id).filter(Boolean)));
    const orgRoleIds = Array.from(
      new Set(rawMemberships.map((m) => m.organization_role_id).filter((id): id is string => Boolean(id))),
    );
    const directRoleIds = Array.from(new Set(rawMemberships.map((m) => m.role_id).filter(Boolean)));

    const [orgsRes, orgRolesRes] = await Promise.all([
      orgIds.length > 0
        ? db
            .from('organizations')
            .select('id, name, slug, is_active, allow_brm, authorization_status')
            .in('id', orgIds)
        : Promise.resolve({ data: [], error: null }),
      orgRoleIds.length > 0
        ? db
            .from('organization_roles')
            .select('id, organization_id, role_id, display_name, is_active')
            .in('id', orgRoleIds)
        : Promise.resolve({ data: [], error: null }),
    ]);

    if (orgsRes.error) {
      throw new HttpError(500, `Falha ao carregar organizações vinculadas: ${orgsRes.error.message}`);
    }
    if (orgRolesRes.error) {
      throw new HttpError(
        500,
        `Falha ao carregar papéis organizacionais: ${orgRolesRes.error.message}`,
      );
    }

    const orgMap = new Map(
      ((orgsRes.data || []) as OrganizationRow[]).map((o) => [String(o.id), o]),
    );
    const orgRoleMap = new Map(
      ((orgRolesRes.data || []) as OrganizationRoleRow[]).map((or) => [String(or.id), or]),
    );

    // Filter active memberships whose organization is active (and not suspended) and whose custom role (if set) is active and belongs to the same organization
    const validRows = rawMemberships.filter((m) => {
      const org = orgMap.get(String(m.organization_id));
      if (!org || org.is_active !== true || org.authorization_status === 'suspended') {
        return false;
      }
      if (m.organization_role_id) {
        const orgRole = orgRoleMap.get(String(m.organization_role_id));
        if (
          !orgRole ||
          orgRole.organization_id !== m.organization_id ||
          orgRole.is_active !== true
        ) {
          return false;
        }
      }
      return true;
    });

    if (validRows.length > 0) {
      const allRoleIds = Array.from(
        new Set([
          ...directRoleIds,
          ...validRows
            .map((m) =>
              m.organization_role_id
                ? orgRoleMap.get(String(m.organization_role_id))?.role_id
                : undefined,
            )
            .filter((id): id is string => Boolean(id)),
        ]),
      );
      const validOrgRoleIds = Array.from(
        new Set(
          validRows
            .map((m) => m.organization_role_id)
            .filter((id): id is string => Boolean(id)),
        ),
      );

      const [rolesRes, basePermsRes, orgPermsRes, permissionsCatalogRes] = await Promise.all([
        allRoleIds.length > 0
          ? db.from('roles').select('id, code, name').in('id', allRoleIds)
          : Promise.resolve({ data: [], error: null }),
        allRoleIds.length > 0
          ? db
              .from('role_permissions')
              .select('role_id, permission_id')
              .in('role_id', allRoleIds)
          : Promise.resolve({ data: [], error: null }),
        validOrgRoleIds.length > 0
          ? db
              .from('organization_role_permissions')
              .select('organization_id, organization_role_id, permission_id')
              .in('organization_role_id', validOrgRoleIds)
          : Promise.resolve({ data: [], error: null }),
        db.from('permissions').select('id, code'),
      ]);

      if (rolesRes.error) {
        throw new HttpError(500, `Falha ao carregar catálogo de papéis: ${rolesRes.error.message}`);
      }
      if (basePermsRes.error) {
        throw new HttpError(500, `Falha ao carregar permissões base: ${basePermsRes.error.message}`);
      }
      if (orgPermsRes.error) {
        throw new HttpError(
          500,
          `Falha ao carregar permissões customizadas da organização: ${orgPermsRes.error.message}`,
        );
      }
      if (permissionsCatalogRes.error) {
        throw new HttpError(
          500,
          `Falha ao carregar catálogo de permissões: ${permissionsCatalogRes.error.message}`,
        );
      }

      const roleMap = new Map(
        ((rolesRes.data || []) as RoleRow[]).map((r) => [String(r.id), r]),
      );
      const permCodeById = new Map(
        ((permissionsCatalogRes.data || []) as PermissionRow[]).map((p) => [
          String(p.id),
          String(p.code),
        ]),
      );

      const basePermMap = new Map<string, string[]>();
      for (const row of (basePermsRes.data || []) as RolePermissionRow[]) {
        const code = permCodeById.get(String(row.permission_id));
        if (!code) continue;
        const list = basePermMap.get(String(row.role_id)) ?? [];
        list.push(code);
        basePermMap.set(String(row.role_id), list);
      }

      const orgPermMap = new Map<string, string[]>();
      for (const row of (orgPermsRes.data || []) as OrgRolePermissionRow[]) {
        const code = permCodeById.get(String(row.permission_id));
        if (!code) continue;
        const key = `${row.organization_id}:${row.organization_role_id}`;
        const list = orgPermMap.get(key) ?? [];
        list.push(code);
        orgPermMap.set(key, list);
      }

      memberships = validRows.map((m) => {
        const org = orgMap.get(String(m.organization_id))!;
        const orgRole = m.organization_role_id
          ? orgRoleMap.get(String(m.organization_role_id))
          : undefined;
        const effectiveRoleId = orgRole?.role_id || m.role_id;
        const roleRow = roleMap.get(String(effectiveRoleId));
        const roleCode = roleRow?.code || 'auditor';
        const roleDisplayName = orgRole?.display_name || roleRow?.name || roleCode;

        const overrideKey = m.organization_role_id
          ? `${m.organization_id}:${m.organization_role_id}`
          : '';
        const overridePerms = overrideKey ? orgPermMap.get(overrideKey) : undefined;
        const hasCustomOverride = Boolean(overridePerms && overridePerms.length > 0);
        const perms = Array.from(
          new Set(hasCustomOverride ? overridePerms! : (basePermMap.get(String(effectiveRoleId)) ?? [])),
        );

        return {
          membershipId: String(m.id),
          organizationId: String(m.organization_id),
          organizationName: org.name || 'Organização',
          organizationSlug: org.slug || '',
          roleCode,
          roleDisplayName,
          organizationRoleId: m.organization_role_id ? String(m.organization_role_id) : null,
          uiRole: mapDbRoleToUiRole(roleCode, isSaasAdmin),
          permissions: perms,
          allowBrm: Boolean(org.allow_brm),
          authorizationStatus: org.authorization_status || 'amateur_only',
        };
      });
    }
  }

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
