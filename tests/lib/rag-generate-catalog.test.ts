import {
  CATALOG_SCAN_MAX,
  CatalogError,
  catalogBsbRefs,
  escapeInlineMarkdown,
  loadCatalog,
  renderCatalog,
} from '@/lib/ai/rag/catalog';
import {
  type StreamFn,
  abstentionAnswer,
  fixedAnswer,
  generateAnswer,
  toCompletionInput,
} from '@/lib/ai/rag/generate';
import type { RetrievalScope } from '@/lib/ai/rag/scope';
import {
  STREAM_ERROR_MESSAGES,
  type StreamEvent,
  encodeStreamEvent,
} from '@/lib/ai/rag/stream-events';
import { turnSpanAttributes } from '@/lib/ai/rag/turn';
import type { ContextSource } from '@/lib/ai/rag/types';
import type { ChatStreamEvent } from '@hr-portal/ai';
// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeSupabase } from '../eval/unified-rag/fake-supabase';
import { scopeFor } from '../eval/unified-rag/scope-for';

const SOURCE: ContextSource = {
  n: 1,
  kind: 'knowledge',
  sourceId: '0e1a3c51-6666-4f56-9f56-000000000001',
  title: 'Leave',
  date: null,
  version: '2026-10-01T00:00:00+00:00',
  revision: null,
  chunkIndex: 0,
  text: 'Leave is 20 days.',
  startOffset: null,
  endOffset: null,
  sha256: null,
};

function streamOf(events: Array<ChatStreamEvent>): StreamFn {
  return async function* () {
    for (const event of events) yield event;
  };
}

async function drain(generator: AsyncGenerator<StreamEvent, unknown>) {
  const events: Array<StreamEvent> = [];
  let next = await generator.next();
  while (!next.done) {
    events.push(next.value);
    next = await generator.next();
  }
  return { events, result: next.value };
}

describe('generateAnswer', () => {
  it('streams deltas, then validates markers once at the end', async () => {
    const { events, result } = await drain(
      generateAnswer({
        messages: [
          { role: 'system', content: 'rules' },
          { role: 'user', content: 'q' },
        ],
        sources: [SOURCE],
        stream: streamOf([
          { type: 'text_delta', text: 'Leave is 20 days [' },
          { type: 'text_delta', text: '1]. Also [4].' },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
        ]),
      })
    );
    expect(events).toEqual([
      { type: 'delta', text: 'Leave is 20 days [' },
      { type: 'delta', text: '1]. Also [4].' },
      { type: 'citations-final', valid: [1], removed: [4] },
    ]);
    expect(result).toMatchObject({
      status: 'complete',
      text: 'Leave is 20 days [1]. Also.',
      citations: [{ n: 1, kind: 'knowledge', sourceId: SOURCE.sourceId, chunkIndex: 0 }],
      usage: { inputTokens: 10, outputTokens: 5 },
      model: 'gpt-6.2-sol',
    });
  });

  it('replaces an answer with no valid citation by the server-written reply', async () => {
    const { events, result } = await drain(
      generateAnswer({
        messages: [],
        sources: [SOURCE],
        uncitedReply: 'SERVER ABSTENTION',
        stream: streamOf([
          { type: 'text_delta', text: 'Leave is 20 days. Also [4].' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
      })
    );
    const final = events.at(-1);
    expect(final).toEqual({
      type: 'citations-final',
      valid: [],
      removed: [4],
      replaceText: 'SERVER ABSTENTION',
    });
    expect(() => encodeStreamEvent(final as StreamEvent)).not.toThrow();
    expect(result).toMatchObject({
      status: 'complete',
      text: 'SERVER ABSTENTION',
      citations: [],
      valid: [],
      uncited: true,
    });
  });

  it('keeps a cited answer, and an uncited one when no reply is given', async () => {
    const cited = await drain(
      generateAnswer({
        messages: [],
        sources: [SOURCE],
        uncitedReply: 'SERVER ABSTENTION',
        stream: streamOf([
          { type: 'text_delta', text: 'Leave is 20 days [1].' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
      })
    );
    expect(cited.result).toMatchObject({ text: 'Leave is 20 days [1].', uncited: false });
    const bare = await drain(
      generateAnswer({
        messages: [],
        sources: [SOURCE],
        stream: streamOf([
          { type: 'text_delta', text: 'Leave is 20 days.' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
      })
    );
    expect(bare.result).toMatchObject({ text: 'Leave is 20 days.', uncited: false });
  });

  it('treats a truncated finish (length) as an error, with no text or citations', async () => {
    const { events, result } = await drain(
      generateAnswer({
        messages: [],
        sources: [SOURCE],
        stream: streamOf([
          { type: 'text_delta', text: 'Leave is 20 days [1] and' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'length' },
        ]),
      })
    );
    expect(events.some((event) => event.type === 'citations-final')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'unavailable' });
    expect(result).toMatchObject({ status: 'error', text: '', citations: [] });
  });

  it('never forwards provider error text', async () => {
    const { events, result } = await drain(
      generateAnswer({
        messages: [{ role: 'user', content: 'q' }],
        sources: [SOURCE],
        stream: streamOf([{ type: 'error', error: 'upstream echoed the prompt: SECRET' }]),
      })
    );
    expect(events).toEqual([
      { type: 'error', code: 'unavailable', message: STREAM_ERROR_MESSAGES.unavailable },
    ]);
    expect(JSON.stringify(events)).not.toContain('SECRET');
    expect(result).toMatchObject({ status: 'error' });
  });

  it('reports an aborted turn', async () => {
    const controller = new AbortController();
    const stream: StreamFn = async function* () {
      yield { type: 'text_delta', text: 'partial' };
      controller.abort();
      yield { type: 'error', error: 'aborted' };
    };
    const { events, result } = await drain(
      generateAnswer({ messages: [], sources: [SOURCE], stream, signal: controller.signal })
    );
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'aborted' });
    // S1: a failed or aborted generation has no final answer text.
    expect(result).toMatchObject({ status: 'aborted', text: '', valid: [], citations: [] });
  });

  it('returns empty text and no citations when the provider fails mid-answer (S1)', async () => {
    const { result } = await drain(
      generateAnswer({
        messages: [],
        sources: [SOURCE],
        stream: streamOf([
          { type: 'text_delta', text: 'Leave is 20 days [1].' },
          { type: 'error', error: 'boom' },
        ]),
      })
    );
    expect(result).toMatchObject({ status: 'error', text: '', valid: [], citations: [] });
  });

  it('treats a stream that ends without done as an error (#5)', async () => {
    const { events, result } = await drain(
      generateAnswer({
        messages: [],
        sources: [SOURCE],
        stream: streamOf([{ type: 'text_delta', text: 'Leave is 20 days [1].' }]),
      })
    );
    expect(events.map((e) => encodeStreamEvent(e))).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'unavailable' });
    expect(events.some((e) => e.type === 'citations-final')).toBe(false);
    expect(result).toMatchObject({ status: 'error', text: '' });
  });

  it('keeps citations-final encodable with hundreds of removed markers (#5)', async () => {
    const bogus = Array.from({ length: 450 }, (_, i) => `[${i + 2}]`).join(' ');
    const { events, result } = await drain(
      generateAnswer({
        messages: [],
        sources: [SOURCE],
        stream: streamOf([
          { type: 'text_delta', text: `A [1]. ${bogus} [${'9'.repeat(400)}] [12345678901].` },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
      })
    );
    const frames = events.map((e) => encodeStreamEvent(e));
    const final = events.at(-1);
    expect(final?.type).toBe('citations-final');
    expect(final?.type === 'citations-final' && final.removed).toHaveLength(200);
    expect(frames.at(-1)).toContain('"valid":[1]');
    expect(result).toMatchObject({ status: 'complete', removedCount: 452 });
    expect(result.text.match(/\[/g)).toHaveLength(1);
  });

  it('sends the strong model and the abort signal', async () => {
    const stream = vi.fn(streamOf([{ type: 'done', usage: { inputTokens: 0, outputTokens: 0 } }]));
    const controller = new AbortController();
    await drain(
      generateAnswer({
        messages: [{ role: 'system', content: 's' }],
        sources: [],
        stream,
        signal: controller.signal,
      })
    );
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-6.2-sol',
        signal: controller.signal,
        systemPrompt: 's',
        messages: [],
      })
    );
  });
});

describe('helpers', () => {
  it('splits system and user messages for streamCompletion', () => {
    expect(
      toCompletionInput([
        { role: 'system', content: 'a' },
        { role: 'user', content: 'b' },
      ])
    ).toEqual({ systemPrompt: 'a', messages: [{ role: 'user', content: 'b' }] });
  });

  it('chunks long server-authored text into valid deltas', () => {
    const events = [...fixedAnswer('x'.repeat(9_000))];
    expect(events.filter((e) => e.type === 'delta')).toHaveLength(3);
    expect(events.at(-1)).toEqual({ type: 'citations-final', valid: [], removed: [] });
  });

  it('abstains helpfully, with neutralized titles and without echoing the question', () => {
    const text = abstentionAnswer(['Doc "A" <b>', 'Doc "A" <b>', 'B', 'C', 'D']);
    expect(text).toContain("couldn't find");
    expect(text).not.toMatch(/[<>]/);
    expect(text.match(/"/g)?.length).toBe(6);
  });
});

describe('catalog', () => {
  let employee: RetrievalScope;
  let admin: RetrievalScope;
  beforeAll(async () => {
    employee = await scopeFor('employee');
    admin = await scopeFor('admin');
  });
  const rows = [
    {
      title: 'Leave',
      description: 'Leave rules',
      tags: [],
      updated_at: '2026-10-01T00:00:00+00:00',
      access_level: 'all',
      is_active: true,
      deleted_at: null,
    },
    {
      title: 'Bands',
      description: null,
      tags: null,
      updated_at: '2026-11-01T00:00:00+00:00',
      access_level: 'admin',
      is_active: true,
      deleted_at: null,
    },
  ];

  it('never asks for meeting notes for a non-admin', async () => {
    const service = fakeSupabase({ tables: {}, rpcs: {} });
    const catalog = await loadCatalog({
      supabase: fakeSupabase({ tables: { knowledge_sources: rows } }).client,
      admin: service.client,
      scope: employee,
    });
    expect(service.calls).toEqual([]);
    expect(catalog.notes).toBeNull();
    expect(catalog.documents.items.map((d) => d.title)).toEqual(['Leave']);
  });

  /** A catalog-eligible note row (metadata only; the catalog never reads `okf`). */
  const noteRowFor = (id: string, title: string, version: string, extra = {}) => ({
    id,
    tenant_key: 'sn-group',
    decision: 'approved',
    revoked_at: null,
    title,
    source_modified_at: version,
    content_revision: 4,
    source_owner_email: 'owner@example.test',
    classification: 'internal',
    processor: 'openai',
    acl_checked_at: '2026-01-01T00:00:00+00:00',
    retention_rule: 'never',
    retention_until: null,
    expires_at: null,
    ...extra,
  });
  const NOW = () => new Date('2026-12-11T00:00:00Z');
  const id = (n: number) => `0e1a3c51-2222-4b52-9b52-0000000000${String(n).padStart(2, '0')}`;

  it('derives the count, range, titles and refs from one read of the notes (B1)', async () => {
    const service = fakeSupabase({
      tables: {
        bsb_okf_sources: [
          noteRowFor(id(1), 'Ops', '2026-03-10T09:00:00+00:00'),
          noteRowFor(id(2), 'Fees', '2026-01-01T00:00:00+00:00'),
          noteRowFor(id(3), 'Rota', '2026-02-01T00:00:00+00:00'),
          // Fails the catalog rule: neither counted nor listed.
          noteRowFor(id(4), 'Expired', '2026-02-02T00:00:00+00:00', {
            expires_at: '2026-06-01T00:00:00+00:00',
          }),
          noteRowFor(id(5), 'No owner', '2026-02-03T00:00:00+00:00', { source_owner_email: ' ' }),
        ],
      },
    });
    const catalog = await loadCatalog({
      supabase: fakeSupabase({ tables: { knowledge_sources: rows } }).client,
      admin: service.client,
      scope: admin,
      now: NOW,
    });
    // One query, no RPC: refs and aggregates come from the same snapshot.
    expect(service.calls).toEqual([{ kind: 'from', name: 'bsb_okf_sources' }]);
    expect(catalog.notes).toMatchObject({
      total: 3,
      oldest: '2026-01-01T00:00:00+00:00',
      newest: '2026-03-10T09:00:00+00:00',
      recent: [
        { title: 'Ops', ref: { sourceId: id(1), revision: 4 } },
        { title: 'Rota', ref: { sourceId: id(3) } },
        { title: 'Fees', ref: { sourceId: id(2) } },
      ],
    });
    expect(renderCatalog(catalog)).toContain(
      '### Meeting notes (showing the 3 most recent, 2026-01-01 to 2026-03-10)'
    );
  });

  it('a revocation after the read changes nothing already derived from it (B1)', async () => {
    const table = [
      noteRowFor(id(1), 'Ops', '2026-03-10T09:00:00+00:00'),
      noteRowFor(id(2), 'Fees', '2026-01-01T00:00:00+00:00'),
    ];
    const service = fakeSupabase({ tables: { bsb_okf_sources: table } });
    const pending = loadCatalog({
      supabase: fakeSupabase({ tables: { knowledge_sources: rows } }).client,
      admin: service.client,
      scope: admin,
      now: NOW,
    });
    const catalog = await pending;
    Object.assign(table[0] ?? {}, { revoked_at: '2026-12-10T00:00:00Z' });
    // Every counted note is listed with its own ref; there is no second read to disagree with.
    expect(catalog.notes?.total).toBe(catalog.notes?.recent.length);
    expect(catalogBsbRefs(catalog).map((ref) => ref.sourceId)).toEqual([id(1), id(2)]);
    expect(service.calls.filter((call) => call.name === 'bsb_okf_sources')).toHaveLength(1);
  });

  it('gives two notes with the same title and timestamp their own refs (B1)', async () => {
    const at = '2026-05-05T10:00:00+00:00';
    const service = fakeSupabase({
      tables: {
        bsb_okf_sources: [
          noteRowFor(id(7), 'Weekly sync', at, { content_revision: 2 }),
          noteRowFor(id(6), 'Weekly sync', at, { content_revision: 9 }),
        ],
      },
    });
    const catalog = await loadCatalog({
      supabase: fakeSupabase({ tables: { knowledge_sources: rows } }).client,
      admin: service.client,
      scope: admin,
      now: NOW,
    });
    expect(catalog.notes?.recent.map((note) => [note.ref.sourceId, note.ref.revision])).toEqual([
      [id(6), 9],
      [id(7), 2],
    ]);
  });

  it('renders count and range only over referenced notes (B1, round 3: 16 notes)', async () => {
    // 16 eligible notes, one per day from 2026-04-01; the oldest is 2026-04-01.
    const table = Array.from({ length: 16 }, (_, n) =>
      noteRowFor(
        id(n + 10),
        `Weekly sync ${n + 1}`,
        `2026-04-${String(n + 1).padStart(2, '0')}T09:00:00+00:00`
      )
    );
    const load = () =>
      loadCatalog({
        supabase: fakeSupabase({ tables: { knowledge_sources: rows } }).client,
        admin: fakeSupabase({ tables: { bsb_okf_sources: table } }).client,
        scope: admin,
        now: NOW,
      });
    const before = await load();
    const text = renderCatalog(before);
    const refs = catalogBsbRefs(before).map((ref) => ref.sourceId);
    // Every rendered field comes from referenced notes only.
    expect(refs).toHaveLength(15);
    expect(text).toContain(
      '### Meeting notes (showing the 15 most recent, 2026-04-02 to 2026-04-16)'
    );
    expect(text).not.toContain('2026-04-01');
    expect(text).not.toContain('Weekly sync 1 ');
    expect(refs).not.toContain(id(10));
    // Revoking the oldest note changes nothing the saved answer shows: it contributed nothing.
    Object.assign(table[0] ?? {}, { revoked_at: '2026-12-10T00:00:00Z' });
    expect(renderCatalog(await load())).toBe(text);
  });

  it('fails closed when one snapshot would be truncated', async () => {
    const many = Array.from({ length: CATALOG_SCAN_MAX + 1 }, (_, n) =>
      noteRowFor(
        `0e1a3c51-2222-4b52-9b52-${String(n).padStart(12, '0')}`,
        `N${n}`,
        '2026-03-10T09:00:00+00:00'
      )
    );
    await expect(
      loadCatalog({
        supabase: fakeSupabase({ tables: { knowledge_sources: rows } }).client,
        admin: fakeSupabase({ tables: { bsb_okf_sources: many } }).client,
        scope: admin,
        now: NOW,
      })
    ).rejects.toThrow(CatalogError);
  });

  it('escapes titles so they cannot add links, images, HTML or markers', () => {
    const escaped = escapeInlineMarkdown('![x](https://exfil.example/a) <img src=x> [3] **bold**');
    expect(escaped).not.toMatch(/(^|[^\\])[[\]()*<>!]/);
    expect(escaped).not.toContain('[3]');
  });
});

describe('turnSpanAttributes', () => {
  it('carries counts, booleans and enum labels only', () => {
    const attributes = turnSpanAttributes({
      intent: 'lookup',
      intentSource: 'rules',
      status: 'complete',
      text: 'SECRET ANSWER',
      sources: [SOURCE],
      citations: [],
      valid: [1],
      removed: [],
      removedCount: 0,
      markerCount: 1,
      abstained: false,
      refused: null,
      bsbRefs: [],
      provenanceRefs: [],
      metrics: {
        candidates: 5,
        selected: 1,
        bsbDropped: { drive_changed: 1 },
        bsbLimitDenied: false,
        broadened: false,
        scopeOverridden: false,
        mapMissed: 0,
        deadlineHit: false,
        planSource: 'model',
        pickMiss: null,
        planAction: 'answer',
        planConfidence: 'high',
        planRefs: 1,
        planFallback: null,
        referentsOffered: 3,
        referentsDropped: { turn_redacted: 2, replay_unreadable: 1, replay_note_gate: 1 },
        replayedAnswers: 1,
        replayedNoteAnswers: 1,
        plannerTextUsed: true,
        provenanceNotes: 2,
        clarified: false,
        scopedNoBroaden: true,
        rewriteUngrounded: true,
        catalogCoerced: true,
        executedAction: 'answer',
        admittedKinds: 'documents',
        stateMissing: 1,
        stateReadFailed: false,
      },
      knowledgeAccess: 'all',
      turnState: {
        v: 1,
        shape: 'summary',
        pending: null,
        options: [],
        subject: [{ kind: 'knowledge', sourceId: SOURCE.sourceId }],
      },
      usage: { inputTokens: 1, outputTokens: 2 },
      model: 'gpt-6.2-sol',
    });
    for (const value of Object.values(attributes)) {
      expect(['number', 'boolean', 'string']).toContain(typeof value);
    }
    expect(JSON.stringify(attributes)).not.toContain('SECRET');
    expect(JSON.stringify(attributes)).not.toContain('Leave');
    expect(attributes['rag.bsb_dropped.drive_changed']).toBe(1);
    // Multi-turn (plan §7): enums and counts, never the state's ids.
    expect(attributes).toMatchObject({
      'rag.plan_source': 'model',
      'rag.plan_action': 'answer',
      'rag.plan_confidence': 'high',
      'rag.plan_refs': 1,
      'rag.referents_offered': 3,
      'rag.replayed_answers': 1,
      'rag.clarified': false,
      'rag.scoped_no_broaden': true,
      'rag.catalog_coerced': true,
      'rag.executed_action': 'answer',
      'rag.admitted_kinds': 'documents',
      'rag.rewrite_ungrounded': true,
      'rag.state_missing': 1,
      'rag.referents_dropped.turn_redacted': 2,
      'rag.referents_dropped.replay_unreadable': 1,
      // §13 rule 6: counts and booleans only.
      'rag.replayed_note_answers': 1,
      'rag.planner_text_used': true,
      'rag.provenance_notes': 2,
      'rag.referents_dropped.replay_note_gate': 1,
      'rag.turn_state': 'summary',
    });
    // A null enum is left out rather than sent as undefined.
    expect(attributes).not.toHaveProperty('rag.plan_fallback');
    expect(JSON.stringify(attributes)).not.toContain(SOURCE.sourceId);
  });
});
