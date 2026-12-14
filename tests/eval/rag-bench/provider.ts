/**
 * The OpenAI endpoint the bench and the live eval may call: the official one, nothing else.
 *
 * The production clients (`completeJson`, `streamCompletion`, the fast-tier calls, `openAiEmbed`)
 * build the OpenAI SDK client without a `baseURL`, so the SDK falls back to `OPENAI_BASE_URL`. The
 * evals cannot change production code, so they pin the endpoint by refusing every endpoint
 * override variable: in the launchers, at process start, and again at every model-call boundary
 * (`pinned`). The bench's own embedding client also passes the pinned `baseURL` explicitly.
 */

export const OPENAI_PINNED_BASE_URL = 'https://api.openai.com/v1';

/** Environment names that can redirect an OpenAI client (any OPENAI_* base/url/host/endpoint/proxy). */
export const ENDPOINT_OVERRIDE =
  /^OPENAI_(?:[A-Z0-9]+_)*(?:BASE|BASE_URL|API_BASE|HOST|ENDPOINT|URL|PROXY)$/;

/** Set (non-empty) endpoint override variables, by name (values are never read out). */
export function endpointOverrides(
  env: Record<string, string | undefined> = process.env
): Array<string> {
  return Object.keys(env)
    .filter((name) => ENDPOINT_OVERRIDE.test(name.toUpperCase()))
    .filter((name) => (env[name] ?? '').trim() !== '')
    .sort();
}

export class ProviderEndpointRefused extends Error {
  readonly reason = 'endpoint_override' as const;
  constructor() {
    super(
      'OpenAI endpoint overrides are refused: the evals call the official endpoint only. Unset the OPENAI_* base URL variables.'
    );
    this.name = 'ProviderEndpointRefused';
  }
}

/** Throws unless no endpoint override is set. */
export function assertPinnedEndpoint(env: Record<string, string | undefined> = process.env): void {
  if (endpointOverrides(env).length > 0) throw new ProviderEndpointRefused();
}

/**
 * Wraps a model call so every invocation first re-checks the endpoint pin (an override set after
 * start-up still never reaches a request). Works for plain, async and async-generator functions.
 */
export function pinned<A extends Array<unknown>, R>(fn: (...args: A) => R): (...args: A) => R {
  return (...args: A) => {
    assertPinnedEndpoint();
    return fn(...args);
  };
}
