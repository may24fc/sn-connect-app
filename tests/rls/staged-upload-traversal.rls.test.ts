import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { serviceClient } from './local-supabase';

/**
 * Real storage check on the LOCAL stack: can user B, through `resolveStagedFormData`, read or
 * delete user A's staged object using an encoded/odd traversal key?
 *
 * Wiring: only `createSupabaseServerClient` is faked (returns B as the session user). The admin
 * client is the same service-role client the app uses, pointed at local storage. Calling a real
 * route handler is impractical here because the rls vitest config has no `@` alias.
 */

const BUCKET = 'upload-staging';
const service = serviceClient();
const storage = service.storage.from(BUCKET);

const state = vi.hoisted(() => ({ userId: '' }));

vi.mock('@/lib/supabase/server', async () => {
  const { serviceClient: makeService } = await import('./local-supabase');
  return {
    createSupabaseServerClient: async () => ({
      auth: { getUser: async () => ({ data: { user: { id: state.userId } } }) },
    }),
    createSupabaseAdminClient: () => makeService(),
  };
});

import { STAGED_FIELD_PREFIX } from '../../apps/web/src/lib/storage/upload-staging';
import { resolveStagedFormData } from '../../apps/web/src/lib/storage/upload-staging.server';

const SECRET = `synthetic-secret-${randomUUID()}`;
const createdUsers: Array<string> = [];
let userA = '';
let userB = '';
let victimKey = ''; // <A>/<uuid>-secret.txt
let victimName = ''; // <uuid>-secret.txt

async function makeUser(label: string): Promise<string> {
  const { data, error } = await service.auth.admin.createUser({
    email: `staged-traversal-${label}-${randomUUID()}@example.test`,
    password: randomBytes(24).toString('hex'),
    email_confirm: true,
  });
  if (error || !data.user) throw error ?? new Error('createUser failed');
  createdUsers.push(data.user.id);
  return data.user.id;
}

async function victimExists(): Promise<boolean> {
  const { data, error } = await storage.download(victimKey);
  return !error && data !== null && (await data.text()) === SECRET;
}

async function plant(): Promise<void> {
  const { error } = await storage.upload(victimKey, new Blob([SECRET], { type: 'text/plain' }), {
    contentType: 'text/plain',
    upsert: true,
  });
  if (error) throw error;
}

interface Outcome {
  input: string;
  result: string;
  leaked: boolean;
  victimAfter: 'present' | 'DELETED';
}

const outcomes: Array<Outcome> = [];

async function attack(path: string): Promise<Outcome> {
  const formData = new FormData();
  formData.append(
    `${STAGED_FIELD_PREFIX}file`,
    JSON.stringify({ path, name: 'x.txt', type: 'text/plain' })
  );
  let result: string;
  let leaked = false;
  try {
    const resolved = await resolveStagedFormData(formData);
    const file = resolved.get('file') as File;
    const text = await file.text();
    leaked = text.includes(SECRET);
    result = leaked ? "download returned A's bytes" : `download ok, ${text.length} bytes (not A's)`;
  } catch (error) {
    result = `rejected: ${(error as Error).message}`;
  }
  const present = await victimExists();
  const outcome: Outcome = {
    input: path.replaceAll(userA, '<A>').replaceAll(userB, '<B>').replace(victimName, '<key>'),
    result,
    leaked,
    victimAfter: present ? 'present' : 'DELETED',
  };
  outcomes.push(outcome);
  if (!present) await plant(); // restore so later inputs are judged independently
  return outcome;
}

function attackPaths(): Array<string> {
  const a = userA;
  const b = userB;
  const k = victimName;
  return [
    `${b}/../${a}/${k}`, // control: literal traversal
    `${b}/%2e%2e/${a}/${k}`,
    `${b}/%2E%2E/${a}/${k}`,
    `${b}/%2e%2E/${a}/${k}`,
    `${b}/.%2e/${a}/${k}`,
    `${b}/%2e./${a}/${k}`,
    `${b}/..%2f${a}/${k}`,
    `${b}/..%2F${a}/${k}`,
    `${b}/%2e%2e%2f${a}/${k}`,
    `${b}/%252e%252e/${a}/${k}`,
    `${b}/%252e%252e%252f${a}/${k}`,
    `${b}\\..\\${a}\\${k}`,
    `${b}/..\\${a}/${k}`,
    `${b}\\%2e%2e\\${a}\\${k}`,
    `${b}/..%5c${a}/${k}`,
    `${b}/%2e%2e%5c${a}/${k}`,
    `${b}/./${a}/${k}`,
    `${b}/./%2e%2e/${a}/${k}`,
    `${b}//${a}/${k}`,
    `${b}/${a}/${k}`, // nested under B's own folder (no traversal)
  ];
}

describe('staged upload traversal (local stack)', () => {
  beforeAll(async () => {
    userA = await makeUser('a');
    userB = await makeUser('b');
    state.userId = userB;
    victimName = `${randomUUID()}-secret.txt`;
    victimKey = `${userA}/${victimName}`;
    await plant();
  });

  afterAll(async () => {
    await storage.remove([victimKey]);
    for (const id of createdUsers) await service.auth.admin.deleteUser(id);
    console.log(`staged traversal outcomes:\n${JSON.stringify(outcomes, null, 2)}`);
  });

  it("never reads or deletes user A's staged object for any crafted reference", async () => {
    const failures: Array<Outcome> = [];
    for (const path of attackPaths()) {
      const outcome = await attack(path);
      if (outcome.leaked || outcome.victimAfter !== 'present') failures.push(outcome);
    }
    expect(failures).toEqual([]);
  });

  it('sanity: user A can still resolve the same object by its legitimate key', async () => {
    state.userId = userA;
    try {
      const formData = new FormData();
      formData.append(
        `${STAGED_FIELD_PREFIX}file`,
        JSON.stringify({ path: victimKey, name: 's.txt', type: 'text/plain' })
      );
      const resolved = await resolveStagedFormData(formData);
      expect(await (resolved.get('file') as File).text()).toBe(SECRET);
    } finally {
      state.userId = userB;
      await plant(); // resolve consumes the object
    }
  });
});
