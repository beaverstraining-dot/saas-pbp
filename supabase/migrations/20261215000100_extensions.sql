-- ============================================================================
-- Migration: 20261215000100_extensions.sql
-- Projeto: RotaBrevet (SaaS Gestão de Brevets e Eventos Ciclísticos)
-- Objetivo: Preparar schemas auxiliares e extensões obrigatórias (PostGIS, pgcrypto, uuid-ossp)
-- Nota Supabase: Não altera schemas gerenciados (auth, storage, realtime, vault).
--                PostGIS é instalado no schema 'extensions', padrão recomendado no Supabase.
-- ============================================================================

-- Schema dedicado para extensões (compatível com ambiente gerenciado Supabase)
CREATE SCHEMA IF NOT EXISTS extensions;

-- Schema privado para funções auxiliares SECURITY DEFINER usadas por políticas RLS
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
REVOKE ALL ON SCHEMA private FROM anon;
GRANT USAGE ON SCHEMA private TO authenticated;

-- Extensões essenciais já disponíveis / habilitadas no ambiente
CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

-- Instalação do PostGIS no schema extensions para dados geoespaciais (percursos e controles)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_extension WHERE extname = 'postgis'
  ) THEN
    CREATE EXTENSION postgis WITH SCHEMA extensions;
  END IF;
END
$$;

-- Função auxiliar imutável para bloqueio de tabelas append-only (passagens, auditoria, razão financeiro)
CREATE OR REPLACE FUNCTION private.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Operação % proibida na tabela append-only %.%: utilize registros de retificação ou estorno.',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION private.prevent_append_only_mutation() FROM PUBLIC;

-- Função auxiliar padrão para atualização automática de updated_at em UTC
CREATE OR REPLACE FUNCTION private.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = timezone('utc', now());
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.set_updated_at() FROM PUBLIC;
