export interface LocalSupabaseEnv {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
}

export interface LocalSupabaseServerEnv {
  NEXT_PUBLIC_SUPABASE_URL: string;
  NEXT_PUBLIC_SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
}

export function isLocalSupabaseUrl(url: string): boolean;
export function loadLocalSupabaseEnv(
  rootDir?: string,
  env?: Record<string, string | undefined>
): LocalSupabaseEnv;
export function localSupabaseServerEnv(
  rootDir?: string,
  env?: Record<string, string | undefined>
): LocalSupabaseServerEnv;
