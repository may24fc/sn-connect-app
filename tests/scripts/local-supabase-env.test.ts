// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isLocalSupabaseUrl,
  loadLocalSupabaseEnv,
  localSupabaseServerEnv,
} from '../../scripts/e2e/local-supabase-env.mjs';

const ANON_MARKER = 'anon-key-marker';
const SERVICE_MARKER = 'service-key-marker';

const USER_MARKER = 'user-marker';
const SECRET_MARKER = 'pass-marker';

/** A URL carrying userinfo, built at runtime so no credentialed URL literal sits in the source. */
function urlWithUserinfo(base: string): string {
  const url = new URL(base);
  url.username = USER_MARKER;
  url.password = SECRET_MARKER;
  return url.href;
}

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the call to throw');
}

function envWith(url: string) {
  return {
    NEXT_PUBLIC_SUPABASE_URL: url,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_MARKER,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_MARKER,
  };
}

describe('isLocalSupabaseUrl', () => {
  it.each([
    'http://127.0.0.1:54321',
    'http://localhost:54321',
    'http://localhost',
    'http://[::1]:54321',
    'https://localhost:8443/',
  ])('accepts %s', (url) => {
    expect(isLocalSupabaseUrl(url)).toBe(true);
  });

  it.each([
    'https://project-ref.supabase.co',
    'https://project-ref.supabase.co:443',
    'http://192.168.1.20:54321',
    'http://localhost.example.com:54321',
    'http://127.0.0.1.example.com',
    // userinfo that looks local while the real host is remote
    'http://127.0.0.1@project-ref.supabase.co',
    ['http://localhost:54321', 'project-ref.supabase.co'].join('@'),
    // wildcard bind address, not loopback
    'http://0.0.0.0:54321',
    // only http(s) is a Supabase API scheme
    'ftp://localhost:54321',
    'ws://127.0.0.1:54321',
    // any userinfo, even on a loopback host
    'http://user-marker@127.0.0.1:54321',
    urlWithUserinfo('http://localhost:54321'),
    'not a url',
    '',
  ])('refuses %s', (url) => {
    expect(isLocalSupabaseUrl(url)).toBe(false);
  });
});

describe('loadLocalSupabaseEnv / localSupabaseServerEnv', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-supabase-env-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('refuses a remote URL without echoing it', () => {
    const env = envWith('https://project-ref.supabase.co');
    expect(() => loadLocalSupabaseEnv(rootDir, env)).toThrow(/Refusing to run local test tooling/);
    expect(() => localSupabaseServerEnv(rootDir, env)).toThrow(/Refusing/);
    expect(messageOf(() => loadLocalSupabaseEnv(rootDir, env))).not.toContain('project-ref');
  });

  it('refuses 0.0.0.0', () => {
    expect(() => localSupabaseServerEnv(rootDir, envWith('http://0.0.0.0:54321'))).toThrow(
      /Refusing/
    );
  });

  it('refuses a remote URL that comes from apps/web/.env.local', () => {
    const webDir = path.join(rootDir, 'apps', 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(
      path.join(webDir, '.env.local'),
      [
        'NEXT_PUBLIC_SUPABASE_URL=https://project-ref.supabase.co',
        `NEXT_PUBLIC_SUPABASE_ANON_KEY=${ANON_MARKER}`,
        `SUPABASE_SERVICE_ROLE_KEY=${SERVICE_MARKER}`,
      ].join('\n')
    );
    expect(() => localSupabaseServerEnv(rootDir, {})).toThrow(/Refusing/);
  });

  it('lets process env override the file, so a local value wins over a remote file', () => {
    const webDir = path.join(rootDir, 'apps', 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(
      path.join(webDir, '.env.local'),
      'NEXT_PUBLIC_SUPABASE_URL=https://project-ref.supabase.co\n'
    );
    const server = localSupabaseServerEnv(rootDir, envWith('http://127.0.0.1:54321'));
    expect(server.NEXT_PUBLIC_SUPABASE_URL).toBe('http://127.0.0.1:54321');
  });

  it.each(['http://127.0.0.1:54321', 'http://localhost:54321', 'http://[::1]:54321'])(
    'returns the three server variables for %s',
    (url) => {
      expect(localSupabaseServerEnv(rootDir, envWith(url))).toEqual({
        NEXT_PUBLIC_SUPABASE_URL: url,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_MARKER,
        SUPABASE_SERVICE_ROLE_KEY: SERVICE_MARKER,
      });
    }
  );

  it('strips a trailing slash from the URL', () => {
    const server = localSupabaseServerEnv(rootDir, envWith('http://127.0.0.1:54321/'));
    expect(server.NEXT_PUBLIC_SUPABASE_URL).toBe('http://127.0.0.1:54321');
  });

  it('refuses an incomplete environment', () => {
    const env = { ...envWith('http://127.0.0.1:54321'), SUPABASE_SERVICE_ROLE_KEY: '' };
    expect(() => localSupabaseServerEnv(rootDir, env)).toThrow(/Local Supabase env is incomplete/);
  });

  it('never echoes a malformed or credential-bearing URL', () => {
    for (const url of ['secret-looking-garbage', urlWithUserinfo('http://project-ref.test')]) {
      const message = messageOf(() => loadLocalSupabaseEnv(rootDir, envWith(url)));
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
    }
  });
});
