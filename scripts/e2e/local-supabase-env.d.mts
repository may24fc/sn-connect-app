export interface LocalSupabaseEnv {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
}

export function isLocalSupabaseUrl(url: string): boolean;
export function loadLocalSupabaseEnv(rootDir?: string): LocalSupabaseEnv;
