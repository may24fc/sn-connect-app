import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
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
 *   only (owner-approved exception: DB eligibility, no per-title Drive check).
 */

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
    recent: Array<{ title: string; date: string }>;
  } | null;
}

export class CatalogError extends Error {
  constructor() {
    super('Catalog unavailable');
    this.name = 'CatalogError';
  }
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
    .order('updated_at', { ascending: false })
    .limit(CATALOG_DOC_LIMIT);

  const notesQuery = deps.scope.includeBsb
    ? deps.admin.rpc('list_eligible_bsb_sources', { p_query: null, p_limit: CATALOG_NOTE_LIMIT })
    : null;

  const [docs, notes] = await Promise.all([docsQuery, notesQuery]);
  if (docs.error) throw new CatalogError();

  const items: Array<CatalogDocument> = [];
  for (const row of docs.data ?? []) {
    const parsed = knowledgeRowSchema.safeParse(row);
    if (!parsed.success) continue;
    items.push({
      title: parsed.data.title,
      description: parsed.data.description,
      tags: parsed.data.tags ?? [],
      updatedAt: parsed.data.updated_at,
    });
  }

  let noteSummary: Catalog['notes'] = null;
  if (notes) {
    if (notes.error) throw new CatalogError();
    const rows = (Array.isArray(notes.data) ? notes.data : [])
      .map((row) => noteRowSchema.safeParse(row))
      .flatMap((parsed) => (parsed.success ? [parsed.data] : []));
    const first = rows[0];
    noteSummary = {
      total: first ? Number(first.total_count) : 0,
      oldest: first?.oldest_modified_at ?? null,
      newest: first?.newest_modified_at ?? null,
      recent: rows.map((row) => ({ title: row.title, date: row.source_modified_at })),
    };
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
