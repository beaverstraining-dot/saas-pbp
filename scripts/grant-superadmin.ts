import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';

const TARGET_EMAIL = 'beaverstraining@gmail.com';
const DEFAULT_REASON = 'Administrador fundador e gestor global do RotaBrevet SaaS';

async function main() {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!url || !serviceRoleKey) {
    console.error(
      'Erro: defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY no ambiente antes de executar este script.',
    );
    process.exit(1);
  }

  const emailArg = (process.argv[2] || TARGET_EMAIL).trim().toLowerCase();
  const reasonArg = (process.argv[3] || DEFAULT_REASON).trim();

  const admin = createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  let page = 1;
  const perPage = 200;
  let matchedUser: { id: string; email?: string; email_confirmed_at?: string | null } | null = null;

  while (!matchedUser) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) {
      console.error(`Falha ao consultar auth.users: ${error.message}`);
      process.exit(1);
    }

    const users = data?.users || [];
    matchedUser =
      users.find((u) => (u.email || '').toLowerCase() === emailArg) || null;

    if (matchedUser || users.length < perPage) {
      break;
    }
    page += 1;
  }

  if (!matchedUser) {
    console.error(
      `Usuário "${emailArg}" não encontrado em auth.users. Realize o cadastro e confirmação no Supabase Auth antes de conceder acesso global.`,
    );
    process.exit(2);
  }

  if (!matchedUser.email_confirmed_at) {
    console.error(
      `Acesso negado: o e-mail "${emailArg}" (user_id=${matchedUser.id}) ainda não foi confirmado (email_confirmed_at nulo). Confirme a conta antes de promover a superadmin.`,
    );
    process.exit(2);
  }

  const { error: upsertErr } = await admin.from('saas_platform_admins').upsert(
    {
      user_id: matchedUser.id,
      is_active: true,
      granted_by: matchedUser.id,
      reason: reasonArg,
    },
    { onConflict: 'user_id' },
  );

  if (upsertErr) {
    console.error(`Falha ao registrar superadmin em saas_platform_admins: ${upsertErr.message}`);
    process.exit(1);
  }

  await admin.from('audit_logs').insert({
    organization_id: null,
    actor_user_id: matchedUser.id,
    actor_name: emailArg,
    actor_role: 'saas_admin',
    action: 'SAAS_SUPERADMIN_GRANTED_CLI',
    entity_type: 'saas_platform_admin',
    entity_id: matchedUser.id,
    device_id_label: 'CLI-ADMIN-SCRIPT',
    reason: reasonArg,
    after_summary: { email: emailArg, is_active: true },
  });

  console.log(
    `Superadmin global ativo para ${emailArg} (user_id=${matchedUser.id}).`,
  );
}

void main();
