import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface PublicRuntimeConfig {
  configured: boolean;
  authConfigured: boolean;
  url: string;
  anonKey: string;
  projectId: string;
}

let cachedClient: SupabaseClient | null = null;
let cachedSignature = '';

export async function fetchPublicRuntimeConfig(): Promise<PublicRuntimeConfig> {
  const res = await fetch('/api/config');
  if (!res.ok) {
    const envUrl = (import.meta.env.VITE_SUPABASE_URL || '').trim();
    const envAnon = (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
    return {
      configured: Boolean(envUrl && envAnon),
      authConfigured: Boolean(envUrl && envAnon),
      url: envUrl,
      anonKey: envAnon,
      projectId: 'leawgsvecfrhttsdmiyc',
    };
  }
  const data = (await res.json()) as PublicRuntimeConfig;
  const url = data.url || (import.meta.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = data.anonKey || (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();
  return {
    configured: Boolean(data.configured),
    authConfigured: Boolean(url && anonKey),
    url,
    anonKey,
    projectId: data.projectId || 'leawgsvecfrhttsdmiyc',
  };
}

export function getBrowserSupabaseClient(url: string, anonKey: string): SupabaseClient | null {
  if (!url || !anonKey) return null;
  const sig = `${url}::${anonKey.slice(0, 12)}`;
  if (!cachedClient || cachedSignature !== sig) {
    cachedClient = createClient(url, anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    });
    cachedSignature = sig;
  }
  return cachedClient;
}
