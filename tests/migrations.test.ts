import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const migrationsDir = path.resolve(process.cwd(), 'supabase', 'migrations');
const testsDir = path.resolve(process.cwd(), 'supabase', 'tests');

function readSqlFiles(dir: string): Array<{ name: string; content: string }> {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => ({
      name,
      content: fs.readFileSync(path.join(dir, name), 'utf8'),
    }));
}

test('migrations: 14 ordered migrations exist, 20261218000100 is present, and every public table has RLS enabled', () => {
  const migrations = readSqlFiles(migrationsDir);
  assert.equal(migrations.length, 14);
  assert.equal(
    migrations[migrations.length - 1].name,
    '20261218000100_superadmin_rbac_admin_panel.sql',
  );

  const createdTables = new Set<string>();
  const rlsEnabledTables = new Set<string>();

  for (const m of migrations) {
    const createMatches = m.content.matchAll(/CREATE\s+TABLE\s+public\.([a-z0-9_]+)/gi);
    for (const match of createMatches) {
      createdTables.add(match[1]);
    }

    const rlsMatches = m.content.matchAll(
      /ALTER\s+TABLE\s+public\.([a-z0-9_]+)\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi,
    );
    for (const match of rlsMatches) {
      rlsEnabledTables.add(match[1]);
    }
  }

  assert.equal(createdTables.size, 47, 'Expected 47 tables in public schema');
  for (const table of createdTables) {
    assert.ok(
      rlsEnabledTables.has(table),
      `Table public.${table} must have ENABLE ROW LEVEL SECURITY in migrations`,
    );
  }

  const latestSql = migrations[migrations.length - 1].content;
  assert.ok(latestSql.includes('beaverstraining@gmail.com'));
  assert.ok(latestSql.includes('private.guard_saas_admin_mutation()'));
  assert.ok(latestSql.includes("authorization_status <> 'suspended'"));
  assert.ok(latestSql.includes("NOTIFY pgrst, 'reload schema'"));

  const rbacSqlTest = fs.readFileSync(path.join(testsDir, '004_rbac_permissions.sql'), 'utf8');
  assert.ok(rbacSqlTest.includes('saas_platform_admins'));
  assert.ok(rbacSqlTest.includes("authorization_status = 'suspended'"));
});

test('migrations: no unsafe jsonb_populate_record triggers on PostGIS tables and no wrong gpx bucket names', () => {
  const migrations = readSqlFiles(migrationsDir);
  const fullSql = migrations.map((m) => m.content).join('\n');

  assert.equal(
    fullSql.includes('jsonb_populate_record'),
    false,
    'Migrations must not use jsonb_populate_record triggers on tables with PostGIS columns',
  );
  assert.equal(
    fullSql.includes("'gpx-files'"),
    false,
    'Storage policies must reference canonical gpx-routes bucket, not gpx-files',
  );
  assert.ok(fullSql.includes("'gpx-routes'"));
  assert.ok(fullSql.includes("'homologation-exports'"));
  assert.ok(fullSql.includes('private.prevent_append_only_mutation()'));
});

test('supabase/tests: all 9 canonical SQL integrity suites exist and are structured safely', () => {
  const sqlTests = readSqlFiles(testsDir);
  assert.equal(sqlTests.length, 9);

  const expectedNames = [
    '001_schema_integrity.sql',
    '002_composite_foreign_keys.sql',
    '003_rls_tenant_isolation.sql',
    '004_rbac_permissions.sql',
    '005_secret_controls.sql',
    '006_lgpd_emergency_contacts.sql',
    '007_append_only.sql',
    '008_idempotency_postgis.sql',
    '009_business_constraints.sql',
  ];
  assert.deepEqual(
    sqlTests.map((t) => t.name),
    expectedNames,
  );

  // Tests 002..009 must execute inside BEGIN ... ROLLBACK so they leave zero dirty test rows
  for (const t of sqlTests.slice(1)) {
    assert.ok(/\bBEGIN\s*;/i.test(t.content), `${t.name} should start with BEGIN;`);
    assert.ok(/\bROLLBACK\s*;/i.test(t.content), `${t.name} should end with ROLLBACK;`);
  }
});
