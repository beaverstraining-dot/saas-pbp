# RotaBrevet — Migrations PostgreSQL, PostGIS, RLS e Testes de Integridade

Este diretório contém a infraestrutura de banco de dados versionada para o projeto **RotaBrevet** no Supabase (`leawgsvecfrhttsdmiyc`), preparada para revisão técnica e execução controlada.

> **Importante**: Conforme diretriz da Etapa 3, nenhuma migration ou teste foi executado contra o projeto Supabase ativo nesta etapa. Todos os scripts foram preparados para revisão prévia.

---

## 1. Análise de Divergências e Estratégia de Compatibilidade

Durante a auditoria da documentação e do código atual da aplicação (`docs/schema.sql`, `src/shared/types.ts`, `src/shared/brmRules.ts`, `src/shared/qualification.ts`, `src/server/store.ts`, `src/server/seed.ts`, `server.ts` e componentes React), foram identificadas as seguintes divergências em relação ao modelo alvo PostgreSQL + PostGIS + Supabase Auth.

> Nota: o arquivo `docs/DER-modelo-dados-v1.md` citado na referência da etapa não estava presente no workspace atual; o alinhamento foi feito integralmente entre o modelo físico descrito na especificação da Etapa 3, a documentação base do produto e o código fonte existente.

### Mapa de Divergências

| Domínio | Estado Atual (Código / `docs/schema.sql`) | Modelo Alvo (Supabase Migrations) | Estratégia de Compatibilidade |
| :--- | :--- | :--- | :--- |
| **Multi-tenancy e Identidade** | `tenants` com IDs em texto (`tenant-audax-sp`); API Express confia nos headers `x-tenant-id`, `x-actor-role` e `x-actor-name`; `docs/schema.sql` usava `current_setting('app.current_tenant_id')`. | `organizations` (UUID), `auth.users` via `auth.uid()`, `memberships`, `roles`, `permissions`, `organization_roles`, `role_permissions`, `rider_auth_links`, `organization_riders`. | Manter o protótipo JSON local operando para preview imediato; na integração Supabase, substituir leitura de headers pela verificação do JWT do Supabase Auth e resolução via `private.has_org_permission(organization_id, ...)`. |
| **LGPD / Dados de Emergência** | `emergencyContactName` e `emergencyContactPhone` ficam diretamente no objeto `RiderProfile` e na tabela `riders` de `docs/schema.sql`. | Isolamento em tabela dedicada `rider_emergency_contacts` com RLS restrita ao próprio ciclista e à equipe com permissão `rider.read_emergency`. | O endpoint `/api/bootstrap` já realiza mascaramento por papel; ao migrar o backend para PostgreSQL, ler contatos de emergência apenas de `rider_emergency_contacts`. |
| **Regras Normativas e Qualificação** | `RuleVersion` combina autoridade/escopo/parâmetros em registro único; `qualification.ts` fixa janelas de `PBP-2027` e `SR-2026` no código TypeScript. | Normalização em `rule_sets`, `rule_versions`, `rule_parameters` com trigger de imutabilidade, além de `qualification_editions`, `qualification_rules`, `rider_qualifications` e `qualification_items` configuráveis no banco. | `qualification.ts` pode receber as definições de `qualification_editions` e `qualification_rules` vindas do banco em vez de constantes fixas. |
| **Eventos e Autorização BRM** | `events` embute `sanctionStatus`, `sanctionEntity`, `sanctionReference` e não possui `event_staff`. | Separação em `events`, `event_authorizations` (com vínculo documental a `files`) e `event_staff` (FK composta para `memberships`). | Ao migrar os DTOs de evento, fazer join de `events` com `event_authorizations` para manter os campos esperados pela UI sem quebra. |
| **Percursos GPX e Controles** | `routeVersions` armazena `originalGpxXml` completo em memória/JSON; `docs/schema.sql` usava `geometry(Point)` e misturava janelas dentro de `controls`. | `files` (Object Storage privado + SHA-256), `route_versions` (`extensions.geometry(LineString, 4326)` + GiST), `controls` (`extensions.geography(Point, 4326)` + GiST) e `control_windows` vinculada a `rule_version_id`. | Nunca gravar XML GPX bruto em colunas JSONB; enviar o `.gpx` ao bucket privado no Supabase Storage e persistir apenas metadados/checksum em `files` e a geometria em `route_versions`. |
| **Operação Append-Only** | `passage_records` usa `supersedesPassageId`; `docs/schema.sql` não tinha trigger `BEFORE UPDATE OR DELETE` nem `passage_corrections`. | Triggers `BEFORE UPDATE OR DELETE` bloqueando mutações em `passage_records` e tabela `passage_corrections` para retificações auditadas. | Mapear retificações da UI (`ResultsHomologationView`) para inserções em `passage_corrections` + nova linha em `passage_records` quando houver novo horário. |
| **Resultados e Homologação** | `ResultCalculation` mistura estágio preliminar, validação do organizador e número oficial ACP na mesma tabela mutável. | Separação explícita em `result_versions`, `result_reviews`, `homologation_submissions` e `homologation_confirmations` (somente externa e somente BRM). | A UI já exibe as 3 etapas separadas; os endpoints de apuração e revisão passam a gravar snapshots em `result_versions` e decisões em `result_reviews`. |
| **Financeiro e Sync Offline** | Ledger financeiro e fila offline (`OfflineQueueItem`) existem em JSON/browser `localStorage`, ausentes em `docs/schema.sql`. | `payments`, `financial_transactions` (append-only, centavos inteiros), `financial_allocations`, `devices`, `sync_batches` e `sync_items`. | Preservar `localStorage` no cliente apenas como cache offline temporário em campo, sincronizando em lote com `sync_batches`/`sync_items`. |

---

## 2. Estrutura de Migrations (`supabase/migrations/`)

1. `20261215000100_extensions.sql` — Schemas `extensions` e `private`, instalação do PostGIS no schema `extensions` e funções de gatilho base (`prevent_append_only_mutation`, `set_updated_at`).
2. `20261215000200_identity_organizations.sql` — `organizations`, `riders`, `rider_emergency_contacts`, `rider_auth_links`, `organization_riders` e `saas_platform_admins`.
3. `20261215000300_rbac_permissions.sql` — `roles`, `permissions`, `organization_roles`, `role_permissions`, `memberships`, seed inicial de papéis/permissões e funções `SECURITY DEFINER` com `SET search_path = ''`.
4. `20261215000400_regulatory_rules.sql` — `rule_sets`, `rule_versions`, `rule_parameters` e triggers de imutabilidade pós-aprovação.
5. `20261215000500_events.sql` — `events`, `event_authorizations`, `event_staff`, bloqueio `RN-001`, trava `RN-018` e congelamento de eventos encerrados.
6. `20261215000600_routes_controls.sql` — `files`, `route_versions` (`LineString`), `controls` (`Geography Point`), `control_windows` e índices GiST.
7. `20261215000700_riders_registrations.sql` — `registrations`, `registration_consents`, `checkins`, `start_records`.
8. `20261215000800_event_operations.sql` — `passage_records` (append-only), `passage_corrections` (append-only), `incidents` e `abandonments` com FKs compostas contra referências entre eventos.
9. `20261215000900_results_homologations.sql` — `result_versions`, `result_reviews`, `homologation_submissions` e `homologation_confirmations` (trava `RN-007` e `RN-009`).
10. `20261215001000_qualification.sql` — `qualification_editions`, `qualification_rules`, `rider_qualifications` e `qualification_items`.
11. `20261215001100_financial.sql` — `payments`, `financial_transactions` (append-only), `financial_allocations` e bloqueio `RN-018`.
12. `20261215001200_audit_offline_sync.sql` — `audit_logs` (append-only), `devices`, `sync_batches` e `sync_items`.
13. `20261215001300_rls_policies.sql` — Habilitação de RLS em todas as 44 tabelas de `public`, ocultamento de controles secretos (`RF-014`), isolamento LGPD e bloqueio de escalonamento de privilégios.

---

## 3. Roteiro de Execução Controlada (Somente Após Revisão)

Quando houver aprovação para aplicar no projeto Supabase `leawgsvecfrhttsdmiyc`:

1. **Aplicar migrations em ordem cronológica**:
   ```bash
   supabase link --project-ref leawgsvecfrhttsdmiyc
   supabase db push
   ```
2. **Executar a suíte de testes de integridade (`supabase/tests/001` a `009`)**:
   Todos os testes `002` a `009` executam dentro de `BEGIN; ... ROLLBACK;` para não deixar dados fictícios no banco:
   ```bash
   for f in supabase/tests/*.sql; do
     psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f "$f"
   done
   ```
