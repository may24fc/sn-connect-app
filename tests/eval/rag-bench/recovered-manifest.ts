import { createHash } from 'node:crypto';
import type { SeedManifest } from './local-db';
import type { Corpus } from './types';

/**
 * Rescore-only recovery of a seed manifest from a checkpoint's own evidence, for a legacy
 * checkpoint that never stored its manifest (and whose seed was since reset).
 *
 * Every source id the evidence shows maps to its corpus entry by title (titles must be unique);
 * each recovered version and revision must equal the value the seed derives. Sources the evidence
 * never shows get deterministic placeholder ids: they were never retrieved, so no score can depend
 * on their real ids. Any inconsistency refuses (fixed messages, no ids or text echoed).
 */

export type ManifestSource = 'recovered' | 'seeded';

export class ManifestRecoveryRefused extends Error {
  constructor(
    readonly reason:
      | 'duplicate_title'
      | 'unknown_evidence_id'
      | 'unknown_evidence_title'
      | 'conflicting_ids'
      | 'version_mismatch'
      | 'revision_mismatch'
      | 'kind_mismatch'
      | 'placeholder_collision'
      | 'malformed_evidence'
  ) {
    super(`manifest recovery refused: ${reason}`);
    this.name = 'ManifestRecoveryRefused';
  }
}

/** The `source_modified_at` text the database returns for a seeded note (`…+00:00`, whole seconds). */
export function seededVersion(modifiedAt: string): string {
  const iso = new Date(modifiedAt).toISOString();
  if (!iso.endsWith('.000Z')) throw new ManifestRecoveryRefused('version_mismatch');
  return `${iso.slice(0, 19)}+00:00`;
}

/** A deterministic uuid-shaped placeholder (v5 layout) for a source the evidence never shows. */
export function placeholderId(lockHash: string, kind: 'note' | 'document', key: string): string {
  const h = createHash('sha1').update(`ragbench-recovered|${lockHash}|${kind}|${key}`).digest();
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x50;
  h[8] = ((h[8] ?? 0) & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** One source reference as stored in the evidence (search rows and answer sources). */
interface SeenRef {
  id: string;
  title: string | null;
  kind: 'note' | 'document' | null;
  version: unknown;
  revision: unknown;
}

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const kindOf = (value: unknown): 'note' | 'document' | null =>
  value === 'bsb' || value === 'note'
    ? 'note'
    : value === 'knowledge' || value === 'document'
      ? 'document'
      : null;

/** Every source reference in the evidence: search rows, answer sources and search restrictions. */
export function evidenceRefs(steps: Iterable<unknown>): Array<SeenRef> {
  const out: Array<SeenRef> = [];
  for (const step of steps) {
    if (!isRecord(step)) throw new ManifestRecoveryRefused('malformed_evidence');
    const searches = Array.isArray(step.searches) ? step.searches : [];
    for (const search of searches) {
      if (!isRecord(search)) throw new ManifestRecoveryRefused('malformed_evidence');
      for (const row of Array.isArray(search.rows) ? search.rows : []) {
        if (!isRecord(row)) throw new ManifestRecoveryRefused('malformed_evidence');
        const id = str(row.sourceId);
        if (!id) throw new ManifestRecoveryRefused('malformed_evidence');
        out.push({
          id: id.toLowerCase(),
          title: str(row.sourceTitle),
          kind: kindOf(row.kind),
          version: row.sourceVersion,
          revision: row.sourceRevision,
        });
      }
      for (const id of Array.isArray(search.sourceIds) ? search.sourceIds : []) {
        const value = str(id);
        if (!value) throw new ManifestRecoveryRefused('malformed_evidence');
        out.push({
          id: value.toLowerCase(),
          title: null,
          kind: null,
          version: undefined,
          revision: undefined,
        });
      }
    }
    const outcome = isRecord(step.outcome) ? step.outcome : null;
    for (const source of Array.isArray(outcome?.sources) ? outcome.sources : []) {
      if (!isRecord(source)) throw new ManifestRecoveryRefused('malformed_evidence');
      const id = str(source.sourceId);
      if (!id) throw new ManifestRecoveryRefused('malformed_evidence');
      out.push({
        id: id.toLowerCase(),
        title: str(source.title),
        kind: kindOf(source.kind),
        version: source.version,
        revision: source.revision,
      });
    }
  }
  return out;
}

export interface RecoveredManifest {
  manifest: SeedManifest;
  /** Sources whose id the evidence showed (the rest are placeholders). */
  seen: number;
  placeholders: number;
}

/**
 * Recovers the seed manifest of `lockHash` from a checkpoint's step evidence. Refuses on a
 * duplicate corpus title, an evidence id or title the corpus doesn't explain, two ids for one
 * source (or one id for two), a version or revision the seed would not have written, or a
 * placeholder colliding with a seen id.
 */
export function recoverManifest(
  corpus: Corpus,
  lockHash: string,
  steps: Iterable<unknown>
): RecoveredManifest {
  const byTitle = new Map<string, { kind: 'note' | 'document'; key: string }>();
  const entries = [
    ...corpus.notes.map((n) => ({ kind: 'note' as const, key: n.key, title: n.title })),
    ...corpus.documents.map((d) => ({ kind: 'document' as const, key: d.key, title: d.title })),
  ];
  for (const entry of entries) {
    if (byTitle.has(entry.title)) throw new ManifestRecoveryRefused('duplicate_title');
    byTitle.set(entry.title, entry);
  }
  const notesByKey = new Map(corpus.notes.map((n) => [n.key, n]));

  const refs = evidenceRefs(steps);
  // Titled refs first: they bind ids to sources; restriction-only ids must then be known.
  const idOf = new Map<string, string>(); // `${kind}:${key}` -> id
  const sourceOf = new Map<string, string>(); // id -> `${kind}:${key}`
  for (const ref of refs) {
    if (ref.title === null) continue;
    const entry = byTitle.get(ref.title);
    if (!entry) throw new ManifestRecoveryRefused('unknown_evidence_title');
    if (ref.kind !== null && ref.kind !== entry.kind)
      throw new ManifestRecoveryRefused('kind_mismatch');
    const slot = `${entry.kind}:${entry.key}`;
    if ((idOf.get(slot) ?? ref.id) !== ref.id || (sourceOf.get(ref.id) ?? slot) !== slot)
      throw new ManifestRecoveryRefused('conflicting_ids');
    idOf.set(slot, ref.id);
    sourceOf.set(ref.id, slot);
    if (entry.kind === 'note') {
      const note = notesByKey.get(entry.key);
      if (!note) throw new ManifestRecoveryRefused('unknown_evidence_title');
      if (ref.version !== undefined && ref.version !== null) {
        if (typeof ref.version !== 'string' || ref.version !== seededVersion(note.modifiedAt))
          throw new ManifestRecoveryRefused('version_mismatch');
      }
      if (ref.revision !== undefined && ref.revision !== null && Number(ref.revision) !== 1)
        throw new ManifestRecoveryRefused('revision_mismatch');
    }
  }
  for (const ref of refs) {
    if (!sourceOf.has(ref.id)) throw new ManifestRecoveryRefused('unknown_evidence_id');
  }

  const manifest: SeedManifest = { lockHash, notes: {}, documents: {} };
  let placeholders = 0;
  const idFor = (kind: 'note' | 'document', key: string): string => {
    const seen = idOf.get(`${kind}:${key}`);
    if (seen) return seen;
    const id = placeholderId(lockHash, kind, key);
    if (sourceOf.has(id)) throw new ManifestRecoveryRefused('placeholder_collision');
    sourceOf.set(id, `${kind}:${key}`);
    placeholders += 1;
    return id;
  };
  for (const note of corpus.notes) {
    manifest.notes[note.key] = {
      id: idFor('note', note.key),
      driveFileId: `ragbench-${lockHash.slice(0, 8)}-${note.key}`,
      version: seededVersion(note.modifiedAt),
      // A fresh seed inserts every note once: the column default (1).
      revision: 1,
    };
  }
  for (const doc of corpus.documents) {
    manifest.documents[doc.key] = { id: idFor('document', doc.key) };
  }
  return { manifest, seen: idOf.size, placeholders };
}
