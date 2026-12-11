import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { isSameInstant } from '@/lib/bsb/okf';
import { BSB_TENANT_KEY } from './bsb-live';
import { neutralizeSourceText } from './prompt';
import type { RetrievalScope } from './scope';
import type { RetrievedChunk } from './types';

/**
 * D8: "what do you have?" is a metadata query, not a similarity search. The answer is an
 * inventory rendered by the server, with no model call: the same titles and descriptions every
 * time, and nothing a document says can steer it.
 *
 * - Knowledge: `knowledge_sources` through the caller's RLS client (title, description, tags,
 *   updated_at), filtered to the scope's access levels as well.
 * - Meeting notes: `list_eligible_bsb_sources` (titles, dates, count and range; no ids), AI admins
 *   only (owner-approved exception: DB eligibility, no per-title Drive check). Each listed title
 *   is then resolved to its note (id, approved version, revision) so the answer records a ref
 *   for every note it names (B1: a title is derived from the note, so withdrawal or demotion
 *   must hide the answer). A title that can't be resolved is left out (fail closed).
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
});

const noteRowSchema = z.object({
  title: z.string(),
  source_modified_at: z.string(),
  total_count: z.union([z.number(), z.string().regex(/^\d+$/)]),
  oldest_modified_at: z.string().nullable(),
  newest_modified_at: z.string().nullable(),
});

export interface CatalogDocument {
  title: string;
  description: string | null;
  tags: Array<string>;
  updatedAt: string;
}

export interface Catalog {
  documents: { total: number; items: Array<CatalogDocument> };
  notes: {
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

/** Every meeting note a topic answer renders, by its title or a snippet (B1). */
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

const noteIdentitySchema = z.object({
  id: z.string(),
  title: z.string(),
  source_modified_at: z.string(),
  content_revision: z.union([z.number(), z.string().regex(/^\d+$/)]),
});

/**
 * Resolves listed note titles to their rows: same title and the same approved version. Only
 * identity columns are read (never the note text).
 */
async function resolveNoteRefs(
  admin: SupabaseClient,
  rows: ReadonlyArray<{ title: string; source_modified_at: string }>
): Promise<Array<{ title: string; date: string; ref: BsbRef }>> {
  if (rows.length === 0) return [];
  const { data, error } = await admin
    .from('bsb_okf_sources')
    .select('id, title, source_modified_at, content_revision')
    .eq('tenant_key', BSB_TENANT_KEY)
    .eq('decision', 'approved')
    .is('revoked_at', null)
    .in('title', [...new Set(rows.map((row) => row.title))]);
  if (error) throw new CatalogError();
  const identities = (Array.isArray(data) ? data : [])
    .map((row) => noteIdentitySchema.safeParse(row))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []));
  return matchIdentities(rows, identities);
}

type NoteIdentity = z.infer<typeof noteIdentitySchema>;

/** Pairs each listed row with an unused identity of the same title and approved version. */
function matchIdentities(
  rows: ReadonlyArray<{ title: string; source_modified_at: string }>,
  identities: ReadonlyArray<NoteIdentity>
): Array<{ title: string; date: string; ref: BsbRef }> {
  const used = new Set<string>();
  const resolved: Array<{ title: string; date: string; ref: BsbRef }> = [];
  for (const row of rows) {
    const match = identities.find(
      (identity) =>
        !used.has(identity.id) &&
        identity.title === row.title &&
        isSameInstant(identity.source_modified_at, row.source_modified_at)
    );
    if (!match) continue;
    used.add(match.id);
    resolved.push({
      title: row.title,
      date: row.source_modified_at,
      ref: {
        sourceId: match.id,
        version: match.source_modified_at,
        revision: Number(match.content_revision),
      },
    });
  }
  return resolved;
}

export class CatalogError extends Error {
  constructor() {
    super('Catalog unavailable');
    this.name = 'CatalogError';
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
            },
          ]
        : []
    );
}

async function summarizeNotes(admin: SupabaseClient, data: unknown): Promise<Catalog['notes']> {
  const rows = (Array.isArray(data) ? data : [])
    .map((row) => noteRowSchema.safeParse(row))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []));
  const first = rows[0];
  return {
    total: first ? Number(first.total_count) : 0,
    oldest: first?.oldest_modified_at ?? null,
    newest: first?.newest_modified_at ?? null,
    recent: await resolveNoteRefs(admin, rows),
  };
}

export async function loadCatalog(deps: {
  supabase: SupabaseClient;
  admin: SupabaseClient;
  scope: RetrievalScope;
}): Promise<Catalog> {
  const docsQuery = deps.supabase
    .from('knowledge_sources')
    .select('title, description, tags, updated_at', { count: 'exact' })
    .in('access_level', [...deps.scope.allowedAccessLevels])
    // The retrieval RPC's lifecycle filters, applied here too (not left to RLS).
    .eq('is_active', true)
    .is('deleted_at', null)
    .order('updated_at', { ascending: false })
    .limit(CATALOG_DOC_LIMIT);

  const notesQuery = deps.scope.includeBsb
    ? deps.admin.rpc('list_eligible_bsb_sources', { p_query: null, p_limit: CATALOG_NOTE_LIMIT })
    : null;

  const [docs, notes] = await Promise.all([docsQuery, notesQuery]);
  if (docs.error) throw new CatalogError();

  const items = parseDocuments(docs.data);
  let noteSummary: Catalog['notes'] = null;
  if (notes) {
    if (notes.error) throw new CatalogError();
    noteSummary = await summarizeNotes(deps.admin, notes.data);
  }

  return { documents: { total: docs.count ?? items.length, items }, notes: noteSummary };
}

/**
 * Escapes text for inline Markdown so a title or description can't add links, images, emphasis,
 * HTML or citation-looking markers to the rendered inventory.
 */
export function escapeInlineMarkdown(text: string): string {
  return neutralizeSourceText(text)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_{}[\]()<>#+!|~]/g, (char) => `\\${char}`);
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
        `### Meeting notes (${notes.total}, ${day(notes.oldest)} to ${day(notes.newest)})`,
        'Most recent:',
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
 * "What do you know about X": hybrid hits grouped by source, best first, one snippet each.
 * BSB hits must already have passed the live gate (snippets are note text).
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
  const lines = groups.map(({ chunk }, index) => {
    const kind = chunk.kind === 'bsb' ? 'Meeting note' : 'Document';
    const snippet = escapeInlineMarkdown(clip(chunk.chunkText, 220));
    return `${index + 1}. **${escapeInlineMarkdown(clip(chunk.sourceTitle, 200))}** (${kind}) — ${snippet}`;
  });
  return [
    `Here is where "${escapeInlineMarkdown(clip(topic, 120))}" comes up:`,
    lines.join('\n'),
    'Ask a specific question about any of these for a full answer.',
  ].join('\n\n');
}
