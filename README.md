# RotaBrevet — Plataforma SaaS de Gestão de Brevets e Eventos Ciclísticos

Plataforma multi-organização para gerenciamento completo do ciclo de vida de provas ciclísticas de longa distância (**BRM — Brevet des Randonneurs Mondiaux**) e **eventos amadores** (estrada, gravel, MTB, contrarrelógio e desafios), construída conforme a especificação funcional e regulatória v1.0.

> **Aviso de escopo e conformidade**: Esta plataforma atua exclusivamente como ferramenta tecnológica de apoio operacional. Não concede autorização para organizar BRMs, não substitui regulamentos oficiais da ACP ou da Randonneurs Brasil e não emite códigos ACP nem homologações oficiais por conta própria.

---

## Principais Módulos Implementados

- **Multi-organização e RBAC (`RF-001`, `RF-002`, `RN-001`)**:
  - Isolamento estrito por `tenant_id` entre clubes/organizadores (`Audax Planalto Paulista`, `Randonneurs Litoral Sul`, `Clube Serra Gravel & Estrada`).
  - Controle de acesso por papéis: `Organizador`, `Fiscal de Controle`, `Equipe Largada/Chegada`, `Responsável por Resultados`, `Ciclista`, `Admin SaaS` e `Auditor`.
  - Bloqueio normativo de criação de BRM oficial para organizações sem autorização ACP/Randonneurs Brasil (`RN-001`).

- **Motor de Regras Versionado (`RF-009`, `US-07`, Seção 6)**:
  - Regras versionadas (`ACP-BRM-2026-v1`, `ACP-BRM-2027-v1`, `ACP-PBP-2027-v1`, `AMADOR-REG-2026-v1`).
  - Cada evento referencia uma versão imutável; publicações futuras não alteram provas encerradas.
  - Cálculo automático das janelas de abertura e fechamento em horário local (IANA) e UTC pela fórmula oficial ACP.

- **Percursos GPX e Versionamento (`RF-006`, `RF-007`)**:
  - Parser GPX XML real com cálculo de distância técnica (Haversine), ganho altimétrico (`D+`), detecção de pontos duplicados e alerta de discrepância (>8%).
  - Visualização vetorial SVG do traçado, pontos de controle e perfil altimétrico.
  - Versionamento imutável com justificativa obrigatória pós-publicação e congelamento automático ao encerrar o evento.

- **Operação em Campo e Console Fiscal Offline-First (`RF-013`, `RF-014`, `RF-023`, `RNF-003`)**:
  - Interface de alto contraste para uso externo com botões táteis (`>= 48px`).
  - Download de pacote offline por evento, fila persistente com chave UUID idempotente (`idempotencyKey`), suporte a simulação sem internet e sincronização em lote sem duplicidade.
  - Suporte a `Controle Secreto` visível apenas à equipe autorizada (`RF-014`), registro de ocorrências (`RF-016`) e abandonos (`RF-015`).

- **Resultados, Retificação Auditada e Homologação (`RF-017`–`RF-020`, `RN-006`–`RN-008`, `RN-015`)**:
  - Separação explícita entre **Resultado Operacional Preliminar**, **Resultado Validado pelo Organizador** e **Homologação Oficial (Confirmação Externa)**.
  - Registros de passagem *append-only* (nunca apagados); correções geram nova entidade de retificação com justificativa e trilha de auditoria.
  - Exportação de planilha oficial CSV conforme layout ACP/Randonneurs Brasil e fluxo separado para registro do retorno externo.

- **Portal do Ciclista, Qualificação PBP 2027 e LGPD (`RF-021`, `RF-022`, Seção 12)**:
  - Acompanhamento de qualificação **PBP 2027** (`01/11/2026` a `30/06/2027`) e **Super Randonneur** com regra de substituição ascendente (`RN-011`) e verificação de idade mínima (`RN-016`).
  - Passaporte digital com QR Code, histórico de homologações confirmadas e painel LGPD com consentimento separado de marketing e exportação JSON dos dados pessoais.

---

## Arquitetura e Estrutura do Projeto

```text
├── server.ts                  # API Express + Vite middleware + regras críticas no servidor
├── docs/
│   └── schema.sql             # DDL PostgreSQL + PostGIS (modelo conceitual Seção 8)
├── src/
│   ├── shared/
│   │   ├── types.ts           # Contratos de domínio multi-tenant
│   │   ├── brmRules.ts        # Motor de janelas ACP/BRM e fusos IANA/UTC
│   │   ├── gpxParser.ts       # Parser GPX XML, Haversine e altimetria
│   │   └── qualification.ts   # Avaliador PBP 2027 e Super Randonneur
│   ├── server/
│   │   ├── seed.ts            # Dados iniciais realistas (3 tenants, 5 eventos)
│   │   └── store.ts           # Persistência JSON local (data/db.json)
│   └── components/            # Painéis Web e Console Fiscal Offline
```

---

## Executando Localmente

### Pré-requisitos
- Node.js 20+ (recomendado Node 22+)

### Passos
```bash
npm install
npm run dev
```

A aplicação estará disponível em `http://localhost:3000`.

### Build de Produção e Verificação
```bash
npm run lint
npm run build
npm start
```

---

## Publicando no GitHub

Para enviar este repositório para o seu GitHub:

```bash
git init
git add .
git commit -m "feat: plataforma SaaS RotaBrevet para gestao de brevets e eventos ciclisticos"
git branch -M main
git remote add origin https://github.com/SEU_USUARIO/rotabrevet-saas.git
git push -u origin main
```
