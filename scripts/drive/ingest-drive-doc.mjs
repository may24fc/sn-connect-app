// Usage:
//   node scripts/drive/ingest-drive-doc.mjs <FILE_ID_OR_GOOGLE_DOC_URL> --direct
//
// --direct indexes one Google Doc without Inngest, the same way the sync job does (see
// _drive-direct-ingest.mjs): the revocation fence is read before the export, the chunks are
// staged in knowledge_embeddings_staging, and publish_knowledge_staging() swaps them into the
// served index in one transaction, refusing if access was revoked meanwhile. A failure leaves
// the served index untouched. Output, errors and the audit row carry the file id, counts and
// fixed codes only (never the title or text).
//
// The old default mode forged a push notification to /api/webhooks/drive. The webhook now
// accepts only the Doc's registered channel (drive_watch_channels), so that mode is gone. To
// re-sync the configured Docs through Inngest, call GET /api/cron/drive-doc-sync?force=1 with
// `Authorization: Bearer $CRON_SECRET`.

import { createClient } from '@supabase/supabase-js';
import { IngestError, ingestDirect } from './_drive-direct-ingest.mjs';
import { getDriveClient, loadWebEnv } from './_drive-watch-utils.mjs';

loadWebEnv();

// Must equal AI_MODELS.embedding in packages/ai/src/models.ts (a script cannot import the package;
// tests/lib/ai-model-ids.test.ts checks this).
const EMBEDDING_MODEL = 'text-embedding-3-small';

function printUsageAndExit() {
  console.error(
    'Usage: node scripts/drive/ingest-drive-doc.mjs <FILE_ID_OR_GOOGLE_DOC_URL> --direct'
  );
  process.exit(1);
}

function extractFileId(input) {
  const value = String(input || '').trim();
  if (!value) return null;
  const docUrlMatch = /docs\.google\.com\/document\/d\/([A-Za-z0-9_-]+)/.exec(value);
  if (docUrlMatch?.[1]) return docUrlMatch[1];
  const driveApiMatch = /\/files\/([A-Za-z0-9_-]+)/.exec(value);
  if (driveApiMatch?.[1]) return driveApiMatch[1];
  return /^[A-Za-z0-9_-]{10,128}$/.test(value) ? value : null;
}

function openAiEmbedder(apiKey) {
  return async (texts) => {
    if (!apiKey) throw new IngestError('embedding_not_configured');
    let response;
    try {
      response = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts, dimensions: 1536 }),
      });
    } catch {
      throw new IngestError('embedding_network_error');
    }
    if (!response.ok) throw new IngestError(`embedding_http_${response.status}`);
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new IngestError('embedding_bad_response');
    }
    const ordered = new Array(texts.length);
    for (const item of payload?.data ?? []) ordered[item.index] = item.embedding;
    if (ordered.some((vector) => !Array.isArray(vector) || vector.length !== 1536)) {
      throw new IngestError('embedding_bad_response');
    }
    return ordered;
  };
}

const args = process.argv.slice(2);
const target = args.find((value) => !value.startsWith('--'));
if (!target) printUsageAndExit();

const fileId = extractFileId(target);
if (!fileId) {
  console.error('Could not extract a valid Google Drive file ID from input.');
  printUsageAndExit();
}

if (!args.includes('--direct')) {
  console.error(
    'Push-trigger mode was removed: /api/webhooks/drive accepts only registered watch channels. ' +
      'Use --direct, or GET /api/cron/drive-doc-sync?force=1 with Authorization: Bearer $CRON_SECRET.'
  );
  process.exit(1);
}

try {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!(supabaseUrl && serviceRoleKey)) throw new IngestError('supabase_not_configured');
  const result = await ingestDirect({
    supabase: createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    }),
    drive: getDriveClient(),
    embed: openAiEmbedder(process.env.OPENAI_API_KEY),
    fileId,
  });
  console.log(JSON.stringify({ ok: true, mode: 'direct', fileId, ...result }, null, 2));
} catch (error) {
  const code = error instanceof IngestError ? error.message : 'unexpected_error';
  console.error(JSON.stringify({ ok: false, fileId, code }));
  process.exit(1);
}
