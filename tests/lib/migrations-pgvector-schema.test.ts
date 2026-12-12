import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * pgvector lives in `public` on the local stack and may live in `extensions` elsewhere. A
 * migration that names the type `public.vector` applies locally and fails wherever pgvector is in
 * `extensions`, and no later migration can rescue one that fails to apply. From 2026-12-11 on
 * (the unified RAG migrations), the type is written unqualified and resolved through
 * `search_path = public, extensions`, as in 20261211000002.
 */

const MIGRATIONS = path.resolve(__dirname, '..', '..', 'supabase', 'migrations');
const FROM = '20261211';

function featureMigrations(): Array<string> {
  return readdirSync(MIGRATIONS)
    .filter((name) => /^\d{14}_.+\.sql$/.test(name) && name.slice(0, 8) >= FROM)
    .sort();
}

describe('migrations from 2026-12-11 on resolve pgvector through the search path', () => {
  it('finds the migrations it guards', () => {
    expect(featureMigrations()).toEqual(
      expect.arrayContaining([
        '20261211000002_unified_rag_retrieval_index.sql',
        '20261212000003_unified_rag_turn_persist_hardening.sql',
      ])
    );
  });

  it('never schema-qualifies the vector type', () => {
    const offenders = featureMigrations().flatMap((name) => {
      const sql = readFileSync(path.join(MIGRATIONS, name), 'utf8');
      return sql
        .split('\n')
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => /\b(public|extensions)\s*\.\s*"?vector"?\b/i.test(line))
        .map(({ index }) => `${name}:${index + 1}`);
    });
    expect(offenders).toEqual([]);
  });
});
