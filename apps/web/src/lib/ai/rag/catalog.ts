import 'server-only';
import { meetsPublishMetadataRules } from '@/lib/bsb/okf';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { BSB_TENANT_KEY } from './bsb-live';

export { escapeInlineMarkdown } from './markdown-escape';
import { escapeInlineMarkdown } from './markdown-escape';
import type { RetrievalScope } from './scope';
import type { RetrievedChunk } from './types';

/**
 * D8: "what do you have?" is a metadata query, not a similarity search. The answer is an
 * inventory rendered by the server, with no model call: the same titles and descriptions every
 * time, and nothing a document says can steer it.
 *
 * - Knowledge: `knowledge_sources` through the caller's RLS client (title, description, tags,
 *   updated_at), filtered to the scope's access levels as well.
 * - Meeting notes: AI admins only (owner-approved exception: the eligibility rule over metadata,
 *   no per-title Drive check). ONE query reads each candidate note's id, title, approved
 *   version, revision and eligibility columns (never the text); the catalog rule is applied in
 *   TypeScript and the count, date range and listed titles are all derived from that one
 *   snapshot, so every listed title carries the ref of the row it came from (B1, round 2).
 */

export interface BsbRef {
  sourceId: string;
  version: string;
  revision: number;
}

export const CATALOG_DOC_LIMIT = 40;
export const CATALOG_NOTE_LIMIT = 15;
const DESCRIPTION_MAX = 240;

const knowledgeRowSchema = z.object({
  title: z.string(),
  description: z.string().nullable(),
  tags: z.array(z.string()).nullable(),
  updated_at: z.string(),
  access_level: z.string().nullable().optional(),
});

const noteRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  source_modified_at: z.string(),
  content_revision: z.union([z.number(), z.string().regex(/^\d+$/)]),
});

/** Identity plus the columns the catalog eligibility rule reads (never `okf`, the note text). */
const NOTE_COLUMNS =
  'id, title, source_modified_at, content_revision, tenant_key, decision, revoked_at, source_owner_email, classification, processor, acl_checked_at, retention_rule, retention_until, expires_at';

/**
 * The most rows one catalog snapshot reads (under PostgREST's 1,000-row cap). More eligible
 * notes than this fails closed: a count over a truncated read would be wrong.
 */
export const CATALOG_SCAN_MAX = 999;

export interface CatalogDocument {
  title: string;
  description: string | null;
  tags: Array<string>;
  updatedAt: string;
  /** R2-5: the level the title was read at. */
  accessLevel: string | null;
}

export interface Catalog {
  documents: { total: number; items: Array<CatalogDocument> };
  notes: {
    /**
     * How many notes are listed (B1, round 3): the count and range cover only the listed notes,
     * each of which has a ref, so no note contributes to the answer without provenance.
     */
    total: number;
    oldest: string | null;
    newest: string | null;
    recent: Array<{ title: string; date: string; ref: BsbRef }>;
  } | null;
}

/** Every meeting note the rendered catalog names (B1). */
export function catalogBsbRefs(catalog: Catalog): Array<BsbRef> {
  return (catalog.notes?.recent ?? []).map((note) => note.ref);
}

/** Every meeting note a topic answer renders, by its title (B1). */
export function topicBsbRefs(groups: ReadonlyArray<{ chunk: RetrievedChunk }>): Array<BsbRef> {
  const refs = new Map<string, BsbRef>();
  for (const { chunk } of groups) {
    if (chunk.kind === 'bsb' && chunk.sourceRevision !== null && !refs.has(chunk.sourceId)) {
      refs.set(chunk.sourceId, {
        sourceId: chunk.sourceId,
        version: chunk.sourceVersion,
        revision: chunk.sourceRevision,
      });
    }
  }
  return [...refs.values()];
}

export class CatalogError extends Error {
  /** The database error code, or `too_many_notes` (safe to log). */
  readonly code: string | undefined;
  constructor(code?: unknown) {
    super('Catalog unavailable');
    this.name = 'CatalogError';
    this.code = typeof code === 'string' ? code : undefined;
  }
}

function parseDocuments(data: unknown): Array<CatalogDocument> {
  return (Array.isArray(data) ? data : [])
    .map((row) => knowledgeRowSchema.safeParse(row))
    .flatMap((parsed) =>
      parsed.success
        ? [
            {
              title: parsed.data.title,
              description: parsed.data.description,
              tags: parsed.data.tags ?? [],
              updatedAt: parsed.data.updated_at,
              accessLevel: parsed.data.access_level ?? null,
            },
          ]
        : []
    );
}

/** The catalog rule (`list_eligible_bsb_sources`' WHERE, in TypeScript) over one row. */
export function isCatalogEligible(row: Record<string, unknown>, now: Date): boolean {
  return (
    row.tenant_key === BSB_TENANT_KEY &&
    row.decision === 'approved' &&
    (row.revoked_at === null || row.revoked_at === undefined) &&
    meetsPublishMetadataRules(row, now)
  );
}

/**
 * The newest titles, and a count and date range over exactly those notes, from one snapshot.
 * B1 (round 3): every note behind any rendered field (count, range, title) is in `bsbRefs`.
 * PR1's answer store accepts at most 50 refs per turn, so the catalog reports over the listed
 * set (at most CATALOG_NOTE_LIMIT) rather than every eligible note, and says so in its text.
 */
export function summarizeNotes(data: unknown, now: Date): Catalog['notes'] {
  const rows = (Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [])
    .filter((row) => isCatalogEligible(row, now))
    .map((row) => noteRowSchema.safeParse(row))
    .flatMap((parsed) =>
      parsed.success && Number.isFinite(Date.parse(parsed.data.source_modified_at))
        ? [parsed.data]
        : []
    )
    .sort(
      (a, b) =>
        Date.parse(b.source_modified_at) - Date.parse(a.source_modified_at) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  const listed = rows.slice(0, CATALOG_NOTE_LIMIT);
  return {
    total: listed.length,
    oldest: listed[listed.length - 1]?.source_modified_at ?? null,
    newest: listed[0]?.source_modified_at ?? null,
    recent: listed.map((row) => ({
      title: row.title,
      date: row.source_modified_at,
      ref: {
        sourceId: row.id,
        version: row.source_modified_at,
        revision: Number(row.content_revision),
      },
    })),
  };
}

export async function loadCatalog(deps: {
  supabase: SupabaseClient;
  admin: SupabaseClient;
  scope: RetrievalScope;
  now?: () => Date;
}): Promise<Catalog> {
  const docsQuery = deps.supabase
    .from('knowledge_sources')
    .select('title, description, tags, updated_at, access_level', { count: 'exact' })
    .in('access_level', [...deps.scope.allowedAccessLevels])
    // The retrieval RPC's lifecycle filters, applied here too (not left to RLS).
    .eq('is_active', true)
    .is('deleted_at', null)
    .order('updated_at', { ascending: false })
    .limit(CATALOG_DOC_LIMIT);

  const notesQuery = deps.scope.includeBsb
    ? deps.admin
        .from('bsb_okf_sources')
        .select(NOTE_COLUMNS)
        .eq('tenant_key', BSB_TENANT_KEY)
        .eq('decision', 'approved')
        .is('revoked_at', null)
        .order('source_modified_at', { ascending: false })
        .limit(CATALOG_SCAN_MAX + 1)
    : null;

  const [docs, notes] = await Promise.all([docsQuery, notesQuery]);
  if (docs.error) throw new CatalogError(docs.error.code);

  const items = parseDocuments(docs.data);
  let noteSummary: Catalog['notes'] = null;
  if (notes) {
    if (notes.error) throw new CatalogError(notes.error.code);
    if (Array.isArray(notes.data) && notes.data.length > CATALOG_SCAN_MAX)
      throw new CatalogError('too_many_notes');
    noteSummary = summarizeNotes(notes.data, deps.now?.() ?? new Date());
  }

  return { documents: { total: docs.count ?? items.length, items }, notes: noteSummary };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function day(iso: string | null): string {
  return iso ? iso.slice(0, 10) : 'unknown date';
}

/** The inventory answer (GFM). */
export function renderCatalog(catalog: Catalog): string {
  const parts: Array<string> = [];
  const { documents, notes } = catalog;

  if (documents.total === 0) {
    parts.push('You have no documents available to me yet.');
  } else {
    parts.push(
      `### Documents (${documents.total})`,
      documents.items
        .map((doc) => {
          const title = `**${escapeInlineMarkdown(clip(doc.title, 200))}**`;
          const description = doc.description?.trim()
            ? ` — ${escapeInlineMarkdown(clip(doc.description, DESCRIPTION_MAX))}`
            : '';
          return `- ${title}${description} _(updated ${day(doc.updatedAt)})_`;
        })
        .join('\n')
    );
    if (documents.total > documents.items.length) {
      parts.push(`…and ${documents.total - documents.items.length} more.`);
    }
  }

  if (notes) {
    if (notes.total === 0) {
      parts.push('### Meeting notes', 'There are no approved meeting notes available right now.');
    } else {
      parts.push(
        // The same wording at any count, so the text never hints at notes it doesn't list.
        `### Meeting notes (showing the ${notes.total} most recent, ${day(notes.oldest)} to ${day(notes.newest)})`,
        notes.recent
          .map((note) => `- ${escapeInlineMarkdown(clip(note.title, 200))} _(${day(note.date)})_`)
          .join('\n')
      );
    }
  }

  parts.push('Ask about any of these, or ask me to summarize one by its title.');
  return parts.join('\n\n');
}

/**
 * "What do you know about X": hybrid hits grouped by source, best first. Rendered title-only
 * (S4: no excerpt text). BSB hits must already have passed the live gate.
 */
export function groupHitsBySource(
  chunks: ReadonlyArray<RetrievedChunk>,
  maxSources = 8
): Array<{ chunk: RetrievedChunk; hits: number }> {
  const groups = new Map<string, { chunk: RetrievedChunk; hits: number }>();
  for (const chunk of [...chunks].sort((a, b) => b.rrfScore - a.rrfScore)) {
    const group = groups.get(chunk.sourceId);
    if (group) group.hits += 1;
    else groups.set(chunk.sourceId, { chunk, hits: 1 });
  }
  return [...groups.values()].slice(0, maxSources);
}

export function renderTopicCatalog(
  topic: string,
  groups: ReadonlyArray<{ chunk: RetrievedChunk; hits: number }>
): string {
  if (groups.length === 0) {
    return `I couldn't find anything about "${escapeInlineMarkdown(clip(topic, 120))}" in the sources you can access. Try a different word, or ask what documents are available.`;
  }
  // S4: titles only. An excerpt would show document text without the answer path's privacy
  // controls, so a question worded to miss the PII rules could surface a private field.
  const lines = groups.map(({ chunk, hits }, index) => {
    const kind = chunk.kind === 'bsb' ? 'Meeting note' : 'Document';
    const matches = hits === 1 ? '1 matching passage' : `${hits} matching passages`;
    return `${index + 1}. **${escapeInlineMarkdown(clip(chunk.sourceTitle, 200))}** (${kind}, ${matches})`;
  });
  return [
    `Here is where "${escapeInlineMarkdown(clip(topic, 120))}" comes up:`,
    lines.join('\n'),
    'Ask a specific question about any of these for a full answer.',
  ].join('\n\n');
}
