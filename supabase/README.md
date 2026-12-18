# RotaBrevet — Migrations PostgreSQL, PostGIS, RLS e Testes de Integridade

Este diretório contém a infraestrutura de banco de dados versionada para o projeto **RotaBrevet** no Supabase (`leawgsvecfrhttsdmiyc`), alinhada integralmente ao `docs/DER-modelo-dados-v1.md`, à especificação funcional v1.0 e aos contratos da API Express integrada ao Supabase.

> **Importante**: Nenhuma migration ou teste SQL remoto é executado automaticamente pelo agente no projeto Supabase ativo (`leawgsvecfrhttsdmiyc`). A aplicação controlada é executada exclusivamente via CLI/pipeline após revisão técnica.

---

## 1. Alinhamento ao `docs/DER-modelo-dados-v1.md` e Estratégia de Compatibilidade

O modelo físico implementado nas 13 migrations preserva todas as entidades, chaves compostas, invariantes normativos e políticas RLS do `docs/DER-modelo-dados-v1.md`, eliminando a persistência local JSON (`store.ts`/`db.json`) e adaptando os DTOs da API para o Supabase.

### Mapa de Divergências Resolvidas

| Domínio | Protótipo Inicial / `docs/schema.sql` | Modelo Físico Definitivo (`supabase/migrations/`) | Integração na Aplicação |
| :--- | :--- | :--- | :--- |
| **Multi-tenancy e Identidade** | `tenants` em JSON; API confiava em headers `x-tenant-id`, `x-actor-role` e `x-actor-name`. | `organizations` (UUID), `auth.users` via `auth.uid()`, `memberships`, `roles`, `permissions`, `organization_roles`, `organization_role_permissions`, `role_permissions`, `rider_auth_links`, `rider_claim_tokens`, `organization_riders`, `saas_platform_admins`. | `src/server/supabase.ts` verifica o JWT Supabase Auth em todas as requisições e resolve organização/papel exclusivamente a partir de `memberships` e `saas_platform_admins`. |
| **LGPD / Dados de Emergência** | `emergencyContactName` e `emergencyContactPhone` no objeto `RiderProfile`. | Isolamento em `rider_emergency_contacts` com RLS restrita ao próprio ciclista e à equipe com `rider.read_emergency`. | `GET /api/bootstrap` lê de `rider_emergency_contacts` e mascara contatos quando o usuário autenticado não possui `rider.read_emergency`. |
| **Regras Normativas e Qualificação** | Regras combinadas em objeto plano; janelas de `PBP-2027` e `SR-2026` fixas no código TypeScript. | `rule_sets`, `rule_versions`, `rule_parameters` (com triggers de imutabilidade pós-aprovação) + `qualification_editions`, `qualification_rules`, `rider_qualifications`, `qualification_items`. | `src/shared/qualification.ts` aceita `QualificationEditionConfig` carregada diretamente de `qualification_editions` e `qualification_rules` no `/api/bootstrap` e `/api/riders/:id/qualifications/:edition`. |
| **Eventos e Autorização BRM** | `events` embutia campos de sanção sem tabela dedicada nem equipe de evento. | `events`, `event_authorizations` (com vínculo documental a `files`) e `event_staff` (FK composta para `memberships`). | API faz join de `events` com `event_authorizations` mantendo o contrato da UI sem permitir criação de BRM fora de organizações autorizadas (`RN-001`). |
| **Percursos GPX e Controles** | `originalGpxXml` em JSON; `docs/schema.sql` não separava arquivos privados e janelas. | `files` (5 buckets privados + SHA-256), `route_versions` (`extensions.geometry(LineString, 4326)` + GiST), `controls` (`extensions.geography(Point, 4326)` + GiST), `control_assignments` e `control_windows`. | `POST /api/events/:id/routes/import-gpx` envia o XML ao bucket privado `gpx-routes`, grava checksum em `files` e geometria PostGIS em `route_versions`. |
| **Operação Append-Only** | `passage_records` sem bloqueio físico de mutação. | Triggers `BEFORE UPDATE OR DELETE` em `passage_records` e `passage_corrections`, além de `guard_passage_secret_control` (`RF-014`). | Retificações em `POST /api/events/:id/results/:riderId/review` inserem nova passagem e nova linha em `passage_corrections` sem alterar a passagem original. |
| **Resultados e Homologação** | Mistura de resultado preliminar, aprovação e homologação em registro único mutável. | `result_versions`, `result_reviews` (append-only), `homologation_submissions` (arquivo CSV privado em `homologation-exports`) e `homologation_confirmations` (`RN-007`, `RN-009`). | Fluxo em 3 camadas explícitas na UI e no banco: apuração preliminar -> revisão auditada -> exportação CSV -> confirmação externa verificável. |
| **Financeiro e Sync Offline** | Ledger e fila offline apenas em JSON/`localStorage`. | `payments`, `financial_transactions` (append-only), `financial_allocations` (bloqueio `RN-018` para BRM), `devices`, `sync_batches` e `sync_items`. | `POST /api/events/:id/passages/sync-batch` registra dispositivo ativo, cria `sync_batches` e grava `sync_items` idempotentes por `(organization_id, idempotency_key)`. |

---

## 2. Estrutura das 15 Migrations (`supabase/migrations/`) — 47 Tabelas com 100% RLS

1. `20261215000100_extensions.sql` — Schemas `extensions` e `private`, instalação de `postgis` e `pgcrypto` no schema `extensions`, e funções utilitárias `prevent_append_only_mutation` / `set_updated_at`.
2. `20261215000200_identity_organizations.sql` — `organizations`, `riders`, `rider_emergency_contacts`, `rider_auth_links`, `rider_claim_tokens`, `organization_riders`, `saas_platform_admins`.
3. `20261215000300_rbac_permissions.sql` — `roles`, `permissions`, `organization_roles`, `role_permissions`, `organization_role_permissions`, `memberships`, catálogo inicial de papéis/permissões, RPC `claim_rider_profile`, e funções `SECURITY DEFINER` com `SET search_path = ''`.
4. `20261215000400_regulatory_rules.sql` — `rule_sets`, `rule_versions`, `rule_parameters` e triggers de imutabilidade pós-aprovação.
5. `20261215000500_events.sql` — `events`, `event_authorizations`, `event_staff`, bloqueio `RN-001`, trava `RN-018` e congelamento de eventos encerrados.
6. `20261215000600_routes_controls.sql` — `files`, provisionamento idempotente dos 5 buckets privados (`gpx-routes`, `control-evidences`, `sanction-proofs`, `financial-receipts`, `homologation-exports`), `route_versions` (`LineString`), `controls` (`Geography Point`), `control_assignments` e `control_windows`.
7. `20261215000700_riders_registrations.sql` — `registrations`, `registration_consents`, `checkins`, `start_records` e bloqueio tarifário `RN-018`.
8. `20261215000800_event_operations.sql` — `passage_records` (append-only), `passage_corrections` (append-only), `incidents` e `abandonments` com FKs compostas contra referências cruzadas e proteção `RF-014` em `controls.is_secret`.
9. `20261215000900_results_homologations.sql` — `result_versions`, `result_reviews`, `homologation_submissions` e `homologation_confirmations` (travas `RN-007` e `RN-009`).
10. `20261215001000_qualification.sql` — `qualification_editions`, `qualification_rules`, `rider_qualifications` e `qualification_items`.
11. `20261215001100_financial.sql` — `payments`, `financial_transactions` (append-only), `financial_allocations` e restrição `RN-018` para BRM.
12. `20261215001200_audit_offline_sync.sql` — `audit_logs` (append-only), `devices`, `sync_batches` e `sync_items`.
13. `20261215001300_rls_policies.sql` — Habilitação de Row Level Security em **todas as 47 tabelas** de `public`, ocultamento de controles secretos (`RF-014`), isolamento LGPD e políticas privadas de `storage.objects`.
14. `20261218000100_superadmin_rbac_admin_panel.sql` — Reconciliação idempotente de RBAC (`organization_roles`, `organization_role_permissions`, `memberships.organization_role_id`, `roles`, `permissions`, `role_permissions`, `saas_platform_admins`), bloqueio de acesso para organizações suspensas, proteção do último superadmin/fundador e bootstrap idempotente de `beaverstraining@gmail.com`.
15. `20261218000200_fix_memberships_privileges_and_rls.sql` — Correção de privilégios SQL (`USAGE` em `public`/`private` e `SELECT/INSERT/UPDATE/DELETE` para `authenticated` e `service_role`, revogando `anon`/`PUBLIC`), políticas RLS não recursivas em `public.memberships` (`memberships_select_own` e `memberships_select_admin`) e validação estrita de e-mail confirmado (`email_confirmed_at IS NOT NULL`) para superadmin fundador.

> **Padrão obrigatório de idempotência**: toda nova migration deve ser 100% reexecutável com segurança (`IF NOT EXISTS`, checagens em `pg_catalog`/`information_schema`, `ON CONFLICT`, proteção de triggers/políticas e sem consultas diretas a objetos possivelmente ausentes).

---

## 3. Suíte de Testes de Integridade SQL (`supabase/tests/`)

1. `001_schema_integrity.sql` — Confirma presença das 47 tabelas, RLS ativo em 100% delas, ausência de tabelas desprotegidas e existência dos 5 buckets privados.
2. `002_composite_foreign_keys.sql` — Valida FKs compostas impedindo mistura de controles, inscrições, passagens e resultados entre eventos/organizações distintas.
3. `003_rls_tenant_isolation.sql` — Testa isolamento estrito entre tenants via `auth.uid()` e bloqueio de acesso cruzado no banco e no Storage.
4. `004_rbac_permissions.sql` — Verifica permissões granulares, `organization_role_permissions` e bloqueio de auto-escalonamento de privilégios.
5. `005_secret_controls.sql` — Valida `RF-014` (ocultação de controles secretos para ciclistas e fiscais não atribuídos em `control_assignments`).
6. `006_lgpd_emergency_contacts.sql` — Valida proteção LGPD de `rider_emergency_contacts` e vínculo seguro `claim_rider_profile`.
7. `007_append_only.sql` — Confirma bloqueio de `UPDATE`/`DELETE` em `passage_records`, `passage_corrections`, `result_reviews`, `homologation_confirmations`, `financial_transactions` e `audit_logs`.
8. `008_idempotency_postgis.sql` — Verifica idempotência de `passage_records`/`sync_items` e validação geométrica PostGIS (`ST_IsValid`, `ST_Distance`).
9. `009_business_constraints.sql` — Valida `RN-001`, `RN-007`, `RN-009`, `RN-011` e `RN-018` no nível do PostgreSQL.

---

## 4. Roteiro de Execução Controlada no Supabase (`leawgsvecfrhttsdmiyc`)

1. **Aplicar migrations em ordem cronológica**:
   ```bash
   supabase link --project-ref leawgsvecfrhttsdmiyc
   supabase db push
   ```
2. **Executar a suíte de testes de integridade (`001` a `009`)**:
   ```bash
   for f in supabase/tests/*.sql; do
     psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f "$f"
   done
   ```
3. **Popular dados de demonstração em ambiente de desenvolvimento (opcional)**:
   ```bash
   ALLOW_DEV_SEED=true npm run seed:dev
   ```
