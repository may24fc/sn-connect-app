import type { ChildProcess } from 'node:child_process';

export interface IntegrationSpawnOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  stdio: 'inherit';
}

export type IntegrationSpawn = (
  command: string,
  args: string[],
  options: IntegrationSpawnOptions
) => ChildProcess;

export function startIntegrationWeb(options?: {
  rootDir?: string;
  env?: Record<string, string | undefined>;
  spawn?: IntegrationSpawn;
}): ChildProcess;
