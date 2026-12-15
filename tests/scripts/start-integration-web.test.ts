// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startIntegrationWeb } from '../../scripts/e2e/start-integration-web.mjs';

const LOCAL_URL = 'http://127.0.0.1:54321';
const REMOTE_URL = 'https://project-ref.supabase.co';
const ANON_MARKER = 'anon-key-marker';
const SERVICE_MARKER = 'service-key-marker';
const REMOTE_ANON_MARKER = 'remote-anon-key-marker';

let rootDir: string;
let webDir: string;

const USER_MARKER = 'user-marker';
const SECRET_MARKER = 'pass-marker';

/** A URL carrying userinfo, built at runtime so no credentialed URL literal sits in the source. */
function urlWithUserinfo(base: string): string {
  const url = new URL(base);
  url.username = USER_MARKER;
  url.password = SECRET_MARKER;
  return url.href;
}

function writeEnv(file: string, values: Record<string, string>) {
  fs.writeFileSync(
    path.join(webDir, file),
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')
  );
}

function stubSpawn() {
  return vi.fn(() => ({}) as never);
}

describe('startIntegrationWeb', () => {
  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-integration-web-'));
    webDir = path.join(rootDir, 'apps', 'web');
    fs.mkdirSync(webDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('spawns Next with all three local values even when a remote .env.development.local exists', () => {
    writeEnv('.env.local', {
      NEXT_PUBLIC_SUPABASE_URL: LOCAL_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_MARKER,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_MARKER,
    });
    writeEnv('.env.development.local', {
      NEXT_PUBLIC_SUPABASE_URL: REMOTE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: REMOTE_ANON_MARKER,
    });
    const spawn = stubSpawn();

    startIntegrationWeb({ rootDir, env: { PLAYWRIGHT_WEB_PORT: '3999' }, spawn });

    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawn.mock.calls[0] as unknown as [
      string,
      string[],
      { cwd: string; env: Record<string, string>; stdio: string },
    ];
    expect(command).toBe(process.execPath);
    expect(args).toEqual([path.join(rootDir, 'scripts', 'playwright', 'start-playwright-web.js')]);
    expect(options.cwd).toBe(rootDir);
    expect(options.env).toMatchObject({
      NEXT_PUBLIC_SUPABASE_URL: LOCAL_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_MARKER,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_MARKER,
      PLAYWRIGHT_WEB_PORT: '3999',
    });
  });

  it('lets validated local process env win over the file values', () => {
    writeEnv('.env.local', { NEXT_PUBLIC_SUPABASE_URL: REMOTE_URL });
    const spawn = stubSpawn();

    startIntegrationWeb({
      rootDir,
      env: {
        NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:54321',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_MARKER,
        SUPABASE_SERVICE_ROLE_KEY: SERVICE_MARKER,
      },
      spawn,
    });

    const options = spawn.mock.calls[0]?.[2] as unknown as { env: Record<string, string> };
    expect(options.env.NEXT_PUBLIC_SUPABASE_URL).toBe('http://localhost:54321');
  });

  it.each([
    ['a remote URL', REMOTE_URL],
    ['0.0.0.0', 'http://0.0.0.0:54321'],
    ['a loopback URL with credentials', urlWithUserinfo('http://127.0.0.1:54321')],
    ['a non-http scheme', 'ftp://127.0.0.1:54321'],
    ['an unparseable value', 'not a url'],
  ])('refuses to spawn for %s, and the error leaks no URL or key', (_label, url) => {
    const spawn = stubSpawn();
    const env = {
      NEXT_PUBLIC_SUPABASE_URL: url,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_MARKER,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_MARKER,
    };

    let message = '';
    try {
      startIntegrationWeb({ rootDir, env, spawn });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(spawn).not.toHaveBeenCalled();
    expect(message).toMatch(/Refusing/);
    for (const leaked of [
      url,
      'user-marker',
      'pass-marker',
      'project-ref',
      ANON_MARKER,
      SERVICE_MARKER,
    ]) {
      expect(message).not.toContain(leaked);
    }
  });

  it('refuses to spawn when the settings are incomplete', () => {
    const spawn = stubSpawn();
    expect(() =>
      startIntegrationWeb({ rootDir, env: { NEXT_PUBLIC_SUPABASE_URL: LOCAL_URL }, spawn })
    ).toThrow(/incomplete/);
    expect(spawn).not.toHaveBeenCalled();
  });
});
