# RotaBrevet — Modelo de Dados (DER) v1.0

**Status:** proposta técnica para revisão antes das migrations  
**Branch:** `main`  
**Banco-alvo:** PostgreSQL no Supabase, com PostGIS  
**Premissas:** projeto Supabase único para desenvolvimento/testes; produção somente após validação integral. O banco será a fonte oficial dos dados.

## 1. Princípios de modelagem

1. Isolamento multi-organização por `organization_id` (tenant) nas entidades operacionais.
2. Identidade global de ciclista separada da associação do ciclista a uma organização.
3. Autenticação por Supabase Auth; papéis e permissões definidos no banco, nunca por headers fornecidos pelo navegador.
4. RLS em todas as tabelas expostas pela API. Políticas verificam membership ativo e papel/permissão.
5. UUID como chave primária; datas/hora persistidas como `timestamptz` em UTC; eventos guardam timezone IANA.
6. Regras BRM/PBP são registros versionados e imutáveis após aprovação/publicação. Cada evento e cada edição de qualificação apontam para uma versão.
7. Passagens de controle e trilha de auditoria são append-only. Correções são novas retificações, sem apagar o original.
8. Arquivos GPX e evidências ficam em buckets privados do Supabase Storage; metadados e checksum SHA-256 ficam no banco.
9. Relacionamentos críticos usam FKs compostas com `organization_id` para impedir referências cruzadas entre organizações.
10. Dados de teste devem ser fictícios. Não utilizar dados pessoais reais enquanto o ambiente único estiver sendo usado para desenvolvimento.

## 2. Diagrama entidade-relacionamento

```mermaid
erDiagram
  AUTH_USERS ||--o{ MEMBERSHIPS : possui
  ORGANIZATIONS ||--o{ MEMBERSHIPS : agrega
  ORGANIZATIONS ||--o{ ORGANIZATION_ROLES : define
  ROLES ||--o{ ORGANIZATION_ROLES : atribui
  ROLES ||--o{ ROLE_PERMISSIONS : contem
  PERMISSIONS ||--o{ ROLE_PERMISSIONS : autoriza
  RIDERS ||--o{ RIDER_AUTH_LINKS : vincula
  AUTH_USERS ||--o{ RIDER_AUTH_LINKS : autentica
  ORGANIZATIONS ||--o{ EVENTS : organiza
  RULE_SETS ||--o{ RULE_VERSIONS : versiona
  RULE_VERSIONS ||--o{ EVENTS : rege
  EVENTS ||--o{ ROUTE_VERSIONS : possui
  EVENTS ||--o{ CONTROLS : define
  RIDERS ||--o{ REGISTRATIONS : realiza
  EVENTS ||--o{ REGISTRATIONS : recebe
  REGISTRATIONS ||--o{ CHECKINS : registra
  REGISTRATIONS ||--o{ START_RECORDS : inicia
  REGISTRATIONS ||--o{ PASSAGE_RECORDS : percorre
  CONTROLS ||--o{ PASSAGE_RECORDS : recebe
  PASSAGE_RECORDS ||--o{ PASSAGE_CORRECTIONS : retifica
  EVENTS ||--o{ INCIDENTS : registra
  REGISTRATIONS ||--o{ ABANDONMENTS : encerra
  REGISTRATIONS ||--o{ RESULT_VERSIONS : apura
  RESULT_VERSIONS ||--o{ RESULT_REVIEWS : revisa
  RESULT_VERSIONS ||--o{ HOMOLOGATION_SUBMISSIONS : exporta
  QUALIFICATION_EDITIONS ||--o{ QUALIFICATION_RULES : configura
  RIDERS ||--o{ RIDER_QUALIFICATIONS : acompanha
  QUALIFICATION_EDITIONS ||--o{ RIDER_QUALIFICATIONS : calcula
  RIDER_QUALIFICATIONS ||--o{ QUALIFICATION_ITEMS : detalha
  REGISTRATIONS ||--o{ FINANCIAL_TRANSACTIONS : cobra
  FINANCIAL_TRANSACTIONS ||--o{ FINANCIAL_ALLOCATIONS : aloca
  ORGANIZATIONS ||--o{ AUDIT_LOGS : audita
  ORGANIZATIONS ||--o{ SYNC_BATCHES : sincroniza
  SYNC_BATCHES ||--o{ SYNC_ITEMS : contem
```

> `AUTH_USERS` representa `auth.users`, gerenciada pelo Supabase. Não criar nem alterar essa tabela.

## 3. Catálogo de entidades

### 3.1 Identidade, organizações e autorização

| Entidade | Finalidade | Campos essenciais |
|---|---|---|
| `organizations` | Clube/organizador/tenant | `id`, `name`, `slug`, `status`, `created_at` |
| `memberships` | Vínculo de usuário com organização | `organization_id`, `user_id`, `status`, `joined_at` |
| `roles` | Papéis disponíveis | `id`, `code`, `name`, `is_system` |
| `permissions` | Permissões atômicas | `id`, `code`, `description` |
| `organization_roles` | Papel atribuído à membership | `organization_id`, `membership_id`, `role_id` |
| `role_permissions` | Permissões de cada papel | `role_id`, `permission_id` |
| `riders` | Cadastro global do ciclista | `id`, `full_name`, `email`, `birth_date`, `city`, `state` |
| `rider_auth_links` | Associação opcional entre ciclista e login | `rider_id`, `user_id`, `verified_at` |
| `organization_riders` | Vínculo do ciclista com organização, quando necessário | `organization_id`, `rider_id`, `status` |

A identidade do ciclista é global para permitir histórico e qualificação entre organizadores; informações operacionais e de inscrição permanecem isoladas por organização. Dados de emergência não devem ficar em consultas públicas de perfil: serão armazenados em entidade protegida e acessíveis somente por permissões específicas.

### 3.2 Governança normativa e eventos

| Entidade | Finalidade | Campos essenciais |
|---|---|---|
| `rule_sets` | Família normativa (ACP BRM, PBP, evento amador) | `id`, `authority_code`, `scope` |
| `rule_versions` | Versões imutáveis de regras | `id`, `rule_set_id`, `version`, `effective_from`, `effective_until`, `source_url`, `validation_state`, `approved_at` |
| `rule_parameters` | Parâmetros tipados de cada versão | `rule_version_id`, `parameter_code`, `numeric_value`, `text_value`, `json_value` |
| `events` | Evento BRM ou amador | `id`, `organization_id`, `rule_version_id`, `context`, `modality`, `date_local`, `timezone`, `status` |
| `event_authorizations` | Evidência de autorização externa para BRM | `event_id`, `authority`, `reference`, `status`, `evidence_file_id` |
| `event_staff` | Equipe alocada no evento | `event_id`, `membership_id`, `assignment` |

A aprovação interna de uma versão normativa não equivale à confirmação de uma autoridade externa. Eventos BRM só podem ser marcados como autorizados quando houver evidência externa verificável.

### 3.3 Percursos e controles

| Entidade | Finalidade | Campos essenciais |
|---|---|---|
| `route_versions` | Versões imutáveis de percurso | `event_id`, `version_number`, `gpx_file_id`, `geometry`, `distance_km`, `elevation_gain_m`, `frozen_at` |
| `files` | Metadados de objetos privados no Storage | `organization_id`, `bucket`, `object_key`, `sha256`, `mime_type`, `size_bytes` |
| `controls` | Pontos de controle | `event_id`, `route_version_id`, `sequence`, `location geography(Point,4326)`, `cumulative_km`, `is_secret` |
| `control_windows` | Janelas de abertura/fechamento calculadas | `control_id`, `opens_at`, `closes_at`, `formula_version` |

Geometrias de rota usam `geometry(LineString,4326)`; pontos usam `geography(Point,4326)`. Criar índices GiST. GPX original permanece privado e imutável; uma nova versão de percurso gera novo registro.

### 3.4 Inscrições e operação de prova

| Entidade | Finalidade | Campos essenciais |
|---|---|---|
| `registrations` | Inscrição de ciclista em evento | `organization_id`, `event_id`, `rider_id`, `bib_number`, `status`, `terms_accepted_at` |
| `registration_consents` | Consentimentos específicos | `registration_id`, `consent_type`, `accepted_at`, `policy_version` |
| `checkins` | Conferência pré-largada | `registration_id`, `checked_at`, `checked_by` |
| `start_records` | Registro de largada/onda | `registration_id`, `started_at`, `device_id`, `source` |
| `passage_records` | Passagem original, append-only | `organization_id`, `registration_id`, `control_id`, `idempotency_key`, `device_recorded_at`, `server_received_at` |
| `passage_corrections` | Retificação sem apagar original | `passage_record_id`, `reason`, `corrected_values`, `created_by`, `created_at` |
| `incidents` | Ocorrências operacionais | `event_id`, `registration_id`, `type`, `description`, `occurred_at` |
| `abandonments` | Abandono/desistência | `registration_id`, `occurred_at`, `reason`, `recorded_by` |

A unicidade da chave idempotente deve ser garantida no banco. Uma passagem deve referenciar inscrição e controle do mesmo evento e organização, com FKs compostas. Horário do dispositivo e horário de recebimento no servidor são campos distintos.

### 3.5 Resultados e homologação externa

| Entidade | Finalidade | Campos essenciais |
|---|---|---|
| `result_versions` | Resultado calculado por inscrição | `registration_id`, `version_number`, `elapsed_seconds`, `operational_status`, `calculated_at` |
| `result_reviews` | Revisão/validação pelo organizador | `result_version_id`, `decision`, `reviewer_membership_id`, `reason` |
| `homologation_submissions` | Lote/arquivo enviado à entidade | `event_id`, `authority`, `submitted_at`, `file_id`, `external_reference` |
| `homologation_confirmations` | Retorno externo confirmado | `registration_id`, `authority`, `official_number`, `confirmed_at`, `evidence_file_id` |

Estados operacionais, validação do organizador e homologação externa são conceitos separados. O sistema nunca gera ou presume número oficial de homologação.

### 3.6 Qualificação por edição

| Entidade | Finalidade | Campos essenciais |
|---|---|---|
| `qualification_editions` | Edição PBP/SR configurável | `id`, `code`, `name`, `window_start`, `window_end`, `reference_date`, `status` |
| `qualification_rules` | Critérios versionados por edição | `edition_id`, `rule_version_id`, `minimum_age`, `requirements`, `source_url` |
| `rider_qualifications` | Snapshot calculado por ciclista/edição | `rider_id`, `edition_id`, `state`, `calculated_at`, `ruleset_version` |
| `qualification_items` | Brevets que satisfazem cada faixa | `qualification_id`, `bucket_km`, `result_version_id`, `homologation_confirmation_id` |

A edição não deve ser codificada como constante no frontend ou no servidor. PBP e SR são cadastros de edição com janela, datas de referência e critérios próprios. O cálculo deve ser reprodutível e guardar a versão das regras aplicada.

### 3.7 Financeiro, auditoria e sincronização

| Entidade | Finalidade | Campos essenciais |
|---|---|---|
| `financial_transactions` | Contas a receber/pagar e taxas | `organization_id`, `registration_id`, `direction`, `amount_cents`, `due_at`, `status` |
| `financial_allocations` | Alocação de pagamentos parciais | `transaction_id`, `payment_id`, `allocated_cents` |
| `payments` | Liquidações e estornos | `organization_id`, `provider`, `external_id`, `amount_cents`, `status` |
| `audit_logs` | Trilha de auditoria append-only | `organization_id`, `actor_user_id`, `action`, `entity_type`, `entity_id`, `occurred_at` |
| `devices` | Dispositivos autorizados | `organization_id`, `device_uuid`, `label`, `revoked_at` |
| `sync_batches` | Lotes de sincronização offline | `organization_id`, `device_id`, `idempotency_key`, `received_at`, `status` |
| `sync_items` | Itens e resultados individuais do lote | `sync_batch_id`, `client_item_id`, `entity_type`, `status`, `error_code` |

Pagamentos parciais e estornos são novos registros; não se apaga transação financeira original. Valores monetários são inteiros em centavos. Não armazenar dados completos de cartão.

## 4. Regras de integridade obrigatórias

- `UNIQUE (organization_id, slug)` para organizações; `UNIQUE (event_id, rider_id)` para inscrição; `UNIQUE (organization_id, idempotency_key)` para operações idempotentes.
- FKs compostas como `(organization_id, event_id)` e `(organization_id, registration_id)` nas tabelas operacionais.
- Checks para contexto BRM/amador, status, valores não negativos, distância e datas coerentes.
- Impedir alteração de versões normativas publicadas e versões de percurso congeladas; correções geram novas versões.
- Passagens, auditoria, confirmações externas e movimentos financeiros não são apagados por operações comuns.
- `ON DELETE RESTRICT` para registros históricos; exclusão lógica/anonimização somente por política documentada e respeitando obrigações legais.
- Índices B-tree em FKs, status e datas de consulta; GiST em geometrias PostGIS.
- Todas as tabelas tenant-scoped expostas têm RLS habilitado e políticas testadas com usuários de organizações distintas.
- Funções `SECURITY DEFINER`, se necessárias, devem fixar `search_path`, validar autorização explicitamente e ter privilégios mínimos.

## 5. Segurança e LGPD

- `auth.users` é a identidade de autenticação; não confiar em `x-tenant-id`, `x-actor-role` ou `x-actor-name` vindos do cliente.
- Resolver tenant e papel por membership ativa associada a `auth.uid()`.
- Dados de emergência em tabela separada, com RLS restritiva e auditoria de acesso.
- Consentimento de participação e marketing separados, com versão do aviso e timestamps.
- Storage privado com políticas por organização e URLs assinadas de curta duração.
- Retenção e anonimização documentadas; logs sem conteúdo sensível desnecessário.
- Suporte administrativo temporário deve exigir justificativa, prazo e trilha de auditoria.

## 6. Pontos que exigem validação antes das migrations

1. Confirmar com o usuário a matriz final de papéis e permissões, inclusive papel global de administrador SaaS.
2. Confirmar se inscrição e perfil de ciclista serão globais entre organizadores ou se haverá perfis organizacionais adicionais.
3. Validar fontes oficiais e critérios de cada edição BRM/PBP/SR; nenhum prazo ou regra de 2027 deve ser tratado como universal.
4. Definir gateway de pagamento e escopo financeiro do MVP.
5. Confirmar quais evidências/documentos serão exigidos por tipo de evento e quais são dados pessoais sensíveis.
6. Definir política de retenção e processo de anonimização.

## 7. Próxima etapa técnica

Após revisão deste DER, criar migrations numeradas em `supabase/migrations/` na seguinte ordem: extensões e tipos; identidade/organizações/RBAC; entidades normativas e eventos; percursos/controles; inscrições/operação; resultados/homologação; qualificação; financeiro/auditoria/sincronização; políticas RLS e testes automatizados. A ativação do PostGIS e qualquer DDL no projeto Supabase existente serão realizados somente após revisão do SQL e confirmação explícita.
