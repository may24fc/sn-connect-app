import { parseEnv } from 'node:util';

/**
 * Argument parsing and target resolution for `backfill-bsb-note-index.ts`, kept pure so it can
 * be unit tested. Review round 1:
 *
 * - S3: credentials come from the selected env file ONLY, never from the inherited shell
 *   environment, so the production gate (`--env-file=.env.local.prodops`) can't be bypassed by
 *   variables exported in the shell. A remote target must also be the expected production
 *   project: the Supabase project linked in this checkout (`supabase/.temp/project-ref`), or
 *   `--project-ref=<ref>`. This is checked before any client is constructed.
 * - S4: every error is a fixed message from the table below; no argument value, file content or
 *   upstream error text is ever printed.
 *
 * Known limit: "local" means a loopback host. A tunnel or port-forward on 127.0.0.1 that reaches
 * a remote database would be treated as local (no prod flags needed). Don't run the script
 * through such a tunnel; this is documented in the script's help text and the ADR.
 */

export const PROD_ENV_FILE = '.env.local.prodops';
export const BACKFILL_MAX_LIMIT = 1_000;
export const SOURCE_IDS_MAX = 50;

const MESSAGES = {
  unknown_argument: 'Unknown or malformed argument (see the usage at the top of the script)',
  bad_limit: `--limit must be a whole number from 1 to ${BACKFILL_MAX_LIMIT}`,
  bad_source_ids: `--source-ids must be 1 to ${SOURCE_IDS_MAX} comma-separated UUIDs`,
  bad_project_ref: '--project-ref must be a 20-character Supabase project ref',
  env_file_unreadable: 'The env file could not be read',
  env_missing: 'The env file must set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY',
  url_invalid: 'NEXT_PUBLIC_SUPABASE_URL in the env file is not a valid URL',
  remote_needs_prod_env: `A remote database needs --env-file=${PROD_ENV_FILE}`,
  remote_needs_project: 'A remote database needs a linked project (supabase link) or --project-ref',
  remote_wrong_project: 'The env file points at a different Supabase project than the expected one',
  prod_apply_needs_confirm: 'A production apply needs --confirm-prod',
  fake_embeddings_local_only: '--fake-embeddings is for a local database only',
  source_ids_local_only: '--source-ids is for a local database only',
  openai_key_missing: 'OPENAI_API_KEY missing in the env file',
} as const;

export type ConfigErrorCode = keyof typeof MESSAGES;

export class BackfillConfigError extends Error {
  constructor(readonly code: ConfigErrorCode) {
    super(MESSAGES[code]);
    this.name = 'BackfillConfigError';
  }
}

export interface BackfillArgs {
  apply: boolean;
  confirmProd: boolean;
  fakeEmbeddings: boolean;
  json: boolean;
  /** Check ready sets with the server's validity rule instead of selecting stale notes. */
  verify: boolean;
  limit: number;
  envFile: string;
  sourceIds: Array<string> | null;
  projectRef: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROJECT_REF = /^[a-z0-9]{20}$/;
const FLAGS = new Set(['--apply', '--confirm-prod', '--fake-embeddings', '--json', '--verify']);

export function parseArgs(argv: ReadonlyArray<string>): BackfillArgs {
  const args: BackfillArgs = {
    apply: false,
    confirmProd: false,
    fakeEmbeddings: false,
    json: false,
    verify: false,
    limit: BACKFILL_MAX_LIMIT,
    envFile: '.env.local',
    sourceIds: null,
    projectRef: null,
  };
  for (const arg of argv) {
    // pnpm forwards the `--` separator itself.
    if (arg === '--') continue;
    if (FLAGS.has(arg)) {
      if (arg === '--apply') args.apply = true;
      if (arg === '--confirm-prod') args.confirmProd = true;
      if (arg === '--fake-embeddings') args.fakeEmbeddings = true;
      if (arg === '--json') args.json = true;
      if (arg === '--verify') args.verify = true;
      continue;
    }
    const [flag, value, ...rest] = arg.split('=');
    if (rest.length > 0 || value === undefined) throw new BackfillConfigError('unknown_argument');
    if (flag === '--limit') {
      const limit = /^\d{1,4}$/.test(value) ? Number(value) : Number.NaN;
      if (!(limit >= 1 && limit <= BACKFILL_MAX_LIMIT)) throw new BackfillConfigError('bad_limit');
      args.limit = limit;
    } else if (flag === '--env-file') {
      if (!/^\.env[\w.-]*$/.test(value)) throw new BackfillConfigError('unknown_argument');
      args.envFile = value;
    } else if (flag === '--source-ids') {
      const ids = value.split(',').map((id) => id.trim().toLowerCase());
      if (ids.length < 1 || ids.length > SOURCE_IDS_MAX || !ids.every((id) => UUID.test(id))) {
        throw new BackfillConfigError('bad_source_ids');
      }
      args.sourceIds = [...new Set(ids)];
    } else if (flag === '--project-ref') {
      if (!PROJECT_REF.test(value)) throw new BackfillConfigError('bad_project_ref');
      args.projectRef = value;
    } else {
      throw new BackfillConfigError('unknown_argument');
    }
  }
  return args;
}

/**
 * The only embedding endpoint the backfill sends note text to (review round 2, S4). Pinned: the
 * SDK would otherwise read OPENAI_BASE_URL from the inherited shell, which the env-file rule
 * does not cover.
 */
export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

export interface BackfillTarget {
  url: string;
  serviceKey: string;
  /** Null when the file has none (allowed for a dry run or fake embeddings). */
  openAiKey: string | null;
  /** Always OPENAI_DEFAULT_BASE_URL, whatever the shell or the env file says. */
  openAiBaseUrl: string;
  local: boolean;
  host: string;
}

function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/**
 * Resolves the target from the env file's text alone (the inherited environment is ignored) and
 * enforces every production gate. `linkedProjectRef` is the content of
 * `supabase/.temp/project-ref`, or null when the checkout isn't linked.
 */
export function resolveTarget(
  args: BackfillArgs,
  envFileText: string,
  linkedProjectRef: string | null
): BackfillTarget {
  let env: Record<string, string | undefined>;
  try {
    env = parseEnv(envFileText);
  } catch {
    throw new BackfillConfigError('env_file_unreadable');
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? '';
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? '';
  if (!(url && serviceKey)) throw new BackfillConfigError('env_missing');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BackfillConfigError('url_invalid');
  }
  const local = isLoopback(parsed.hostname);

  if (!local) {
    if (args.envFile !== PROD_ENV_FILE) throw new BackfillConfigError('remote_needs_prod_env');
    const expected = args.projectRef ?? linkedProjectRef?.trim() ?? null;
    if (!(expected && PROJECT_REF.test(expected))) {
      throw new BackfillConfigError('remote_needs_project');
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== `${expected}.supabase.co`) {
      throw new BackfillConfigError('remote_wrong_project');
    }
    if (args.apply && !args.confirmProd) throw new BackfillConfigError('prod_apply_needs_confirm');
    if (args.fakeEmbeddings) throw new BackfillConfigError('fake_embeddings_local_only');
    if (args.sourceIds) throw new BackfillConfigError('source_ids_local_only');
  }

  const openAiKey = env.OPENAI_API_KEY?.trim() || null;
  if (args.apply && !args.fakeEmbeddings && !openAiKey) {
    throw new BackfillConfigError('openai_key_missing');
  }
  return {
    url,
    serviceKey,
    openAiKey,
    openAiBaseUrl: OPENAI_DEFAULT_BASE_URL,
    local,
    host: parsed.host,
  };
}
