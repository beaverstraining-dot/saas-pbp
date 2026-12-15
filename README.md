# RotaBrevet — Plataforma SaaS de Gestão de Brevets e Eventos Ciclísticos

Plataforma multi-organização para gerenciamento completo do ciclo de vida de provas ciclísticas de longa distância (**BRM — Brevet des Randonneurs Mondiaux**) e **eventos amadores** (estrada, gravel, MTB, contrarrelógio e desafios), integrada ao **Supabase** (PostgreSQL + PostGIS, Supabase Auth e Object Storage privado).

> **Aviso de escopo e conformidade**: Esta plataforma atua exclusivamente como ferramenta tecnológica de apoio operacional. Não concede autorização para organizar BRMs, não substitui regulamentos oficiais da ACP ou da Randonneurs Brasil e não emite códigos ACP nem homologações oficiais por conta própria.

---

## Principais Módulos Implementados

- **Multi-organização, Supabase Auth e RBAC (`RF-001`, `RF-002`, `RN-001`)**:
  - Autenticação via JWT do **Supabase Auth** (`src/server/supabase.ts` + `src/lib/supabase.ts`), sem confiança em headers livres de papel/usuário.
  - Isolamento estrito por `organization_id` e **Row Level Security (RLS)** em todas as **47 tabelas** do schema `public`.
  - Papéis granulares (`org_admin`, `event_director`, `control_fiscal`, `start_finish_staff`, `results_officer`, `auditor`), `saas_platform_admins` e portal individual de `ciclista` (`rider_auth_links` / `claim_rider_profile`).
  - Bloqueio normativo de criação de BRM oficial para organizações sem autorização ACP/Randonneurs Brasil (`RN-001`).

- **Motor de Regras Versionado (`RF-009`, `US-07`, Seção 6)**:
  - Regras versionadas em `rule_sets`, `rule_versions` e `rule_parameters` com imutabilidade pós-aprovação.
  - Cálculo automático das janelas de abertura e fechamento em horário local (IANA) e UTC pela fórmula oficial ACP, persistido em `control_windows`.

- **Percursos GPX com PostGIS e Storage Privado (`RF-006`, `RF-007`)**:
  - Parser GPX XML baseado em `fast-xml-parser` (`src/shared/gpxParser.ts`) com cálculo de distância técnica (Haversine), ganho altimétrico (`D+`), detecção de pontos duplicados e alerta de discrepância (>8%).
  - Armazenamento do arquivo `.gpx` original no bucket privado `gpx-routes` com checksum SHA-256 em `files` e geometria `LineString (SRID 4326)` indexada com GiST em `route_versions`.
  - Congelamento automático da rota ao encerrar o evento (`RF-007`).

- **Operação em Campo e Console Fiscal Offline-First (`RF-013`, `RF-014`, `RF-023`, `RNF-003`)**:
  - Interface de alto contraste para uso externo com botões táteis (`>= 48px`).
  - Fila local offline com chave UUID idempotente e sincronização em lote via `devices`, `sync_batches` e `sync_items` (`POST /api/events/:id/passages/sync-batch`).
  - Controles secretos (`RF-014`) filtrados no servidor e via RLS conforme `control_assignments`.

- **Resultados, Retificação Auditada e Homologação (`RF-017`–`RF-020`, `RN-006`–`RN-008`, `RN-015`)**:
  - Separação explícita entre `result_versions` (preliminar/validado), `result_reviews` (decisão auditada), `homologation_submissions` (CSV exportado para o bucket privado `homologation-exports`) e `homologation_confirmations` (somente confirmação externa e somente BRM).
  - Registros de passagem *append-only* (`passage_records`); correções geram nova passagem e registro em `passage_corrections`.

- **Portal do Ciclista, Qualificação PBP 2027 e LGPD (`RF-021`, `RF-022`, Seção 12)**:
  - Acompanhamento de qualificação configurável via `qualification_editions` e `qualification_rules` (**PBP 2027**, **Super Randonneur**) com regra de substituição ascendente (`RN-011`) e idade mínima (`RN-016`).
  - Contatos de emergência isolados em `rider_emergency_contacts` (acesso restrito a `rider.read_emergency` ou ao próprio ciclista) e consentimentos separados de marketing.

---

## Arquitetura e Estrutura do Projeto

```text
├── server.ts                        # API Express + Vite + regras críticas + integração Supabase
├── scripts/
│   ├── dev-seed.ts                  # Seed idempotente de desenvolvimento (exige ALLOW_DEV_SEED=true)
│   └── import-legacy-json.ts        # Utilitário CLI para migrar JSON legado ao Supabase
├── supabase/
│   ├── migrations/                  # 13 migrations versionadas (47 tabelas + PostGIS + 100% RLS)
│   └── tests/                       # 9 testes automatizados de integridade SQL/RLS (001..009)
├── tests/                           # Testes unitários Node.js (domínio BRM, GPX, PBP e migrations)
├── docs/
│   └── DER-modelo-dados-v1.md       # Modelo lógico/físico oficial de referência
├── src/
│   ├── shared/                      # Tipos, brmRules, gpxParser (fast-xml-parser), qualification
│   ├── server/
│   │   ├── supabase.ts              # Clientes admin/user Supabase e verificação estrita de JWT/RBAC
│   │   └── seed.ts                  # Massa de dados sintética usada exclusivamente por scripts/dev-seed.ts
│   ├── lib/
│   │   ├── supabase.ts              # Cliente Supabase Auth no navegador (via /api/config)
│   │   └── api.ts                   # Cliente HTTP autenticado com Bearer JWT e x-organization-id
│   └── components/                  # Painéis Web e Console Fiscal Offline
```

---

## Configuração e Execução Local

### Pré-requisitos
- Node.js 22+
- Projeto Supabase configurado (`leawgsvecfrhttsdmiyc`) com as 13 migrations aplicadas.

### Passos
1. Copie `.env.example` para `.env` e preencha com as credenciais do projeto Supabase:
   ```bash
   cp .env.example .env
   ```
   Variáveis obrigatórias no `.env`:
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY`

2. Instale as dependências e inicie o servidor:
   ```bash
   npm install
   npm run dev
   ```
   A aplicação estará disponível em `http://localhost:3000`.

3. (Opcional, somente desenvolvimento) Popule dados sintéticos de teste:
   ```bash
   ALLOW_DEV_SEED=true npm run seed:dev
   ```

### Verificação, Testes e Build
```bash
npm run lint
npm test
npm run build
npm start
```

---

## Hospedagem Integral na Vercel

O projeto está configurado para hospedagem completa na **Vercel** (Frontend Vite React 19 + Serverless API Express em Node.js 24.x):

- `vite.config.ts`: `base: '/'` e preservação do bundle em `dist/`.
- `api/index.ts` e `server.ts`: função serverless exportando a aplicação Express sem executar `app.listen()` ou `vite.middlewares` na Vercel.
- `vercel.json`: roteia `/api/*` para a função Express (`/api`) e todas as rotas SPA (`/((?!api/).*)`) para `/index.html`.
- `package.json`: `"engines": { "node": "24.x" }`.

### Variáveis obrigatórias no painel da Vercel (Settings -> Environment Variables)
- `SUPABASE_URL` (`https://leawgsvecfrhttsdmiyc.supabase.co`)
- `SUPABASE_ANON_KEY` (chave pública anon)
- `SUPABASE_SERVICE_ROLE_KEY` (**somente servidor** — nunca usar prefixo `VITE_`)
- `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY` (opcionais como fallback de build; `/api/config` também fornece a configuração pública em runtime)
- `PAYMENT_WEBHOOK_SECRET` (opcional, para validação de webhooks de eventos amadores)

---

## Deploy de Migrations e CI/CD (`main`)

O repositório conta com o workflow `.github/workflows/supabase-migrations.yml` na branch `main`, que exige os secrets:
- `SUPABASE_ACCESS_TOKEN`
- `SUPABASE_DB_PASSWORD`
- `SUPABASE_PROJECT_ID` (`leawgsvecfrhttsdmiyc`)

Para publicar alterações diretamente na branch `main`:
```bash
git status
git add .
git commit -m "feat: revisao final de migrations e integracao definitiva com Supabase"
git push origin main
```
