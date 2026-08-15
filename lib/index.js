/**
 * `dsh-tavily-firecrawl`: a combined bundle plugin registering TWO web
 * providers with `ctx.web`:
 *   - search: Tavily (`POST /search`) → the `web_search` tool
 *   - fetch:  Firecrawl (`POST /v1/scrape`, markdown) → the `web_fetch` tool
 *
 * A function/namespace plugin (NOT a default-export service): providers
 * register INTO the seam's registry, mirroring the shipped `dsh-web-search-exa`
 * and `dsh-web-fetch-http` packages. One entry, one apply — the bundle patch
 * wires the seam in a single step, so `dsh plugin add dsh-tavily-firecrawl`
 * is all an installation needs.
 * @module dsh-tavily-firecrawl
 */

import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import z from '@deepseek-ai/schemastery'
import {
  TavilySearchProvider,
  TAVILY_DEFAULT_BASE_URL,
  TAVILY_DEFAULT_INCLUDE_ANSWER,
  TAVILY_DEFAULT_SEARCH_DEPTH,
  TAVILY_PROVIDER_ID,
} from './search.js'
import {
  FirecrawlFetchProvider,
  FIRECRAWL_DEFAULT_BASE_URL,
  FIRECRAWL_DEFAULT_MAX_BODY_CHARS,
  FIRECRAWL_DEFAULT_ONLY_MAIN_CONTENT,
  FIRECRAWL_DEFAULT_TIMEOUT_MS,
  FIRECRAWL_PROVIDER_ID,
} from './fetch.js'

export { TAVILY_PROVIDER_ID, TavilySearchProvider } from './search.js'
export { FIRECRAWL_PROVIDER_ID, FirecrawlFetchProvider } from './fetch.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-tavily-firecrawl'

/** The web seam this plugin registers providers into. */
export const inject = ['web']

/** Plugin config (all optional — `apply` fills env-var and constant defaults). */
export const Config = z.object({
  /** Search-side (Tavily) options. */
  search: z.object({
    /** Literal Tavily API key; prefer the `TAVILY_API_KEY` launch-env fallback. */
    apiKey: z.string(),
    /** Endpoint base; `/search` is appended. Defaults to the public API. */
    baseURL: z.string(),
    /** Retrieval depth sent as Tavily's `search_depth`. Defaults to `basic`. */
    searchDepth: z.union(['basic', 'advanced']),
    /** Ask Tavily for a synthesized answer (becomes the result `content`). */
    includeAnswer: z.boolean(),
    /** Default result count when a request carries no `maxResults`. Omitted = none. */
    maxResults: z.number().step(1).min(1),
  }),
  /** Fetch-side (Firecrawl) options. */
  fetch: z.object({
    /** Literal Firecrawl API key; prefer the `FIRECRAWL_API_KEY` launch-env fallback. */
    apiKey: z.string(),
    /** Endpoint base; `/v1/scrape` is appended. Defaults to the public API. */
    baseURL: z.string(),
    /** Provider-side request timeout in milliseconds. */
    timeoutMs: z.number().step(1).min(1),
    /** Cap on the markdown body carried in a result (chars). */
    maxBodyChars: z.number().step(1).min(1),
    /** Extract only the page's main content. */
    onlyMainContent: z.boolean(),
  }),
  /** Register the Tavily search provider. Defaults to true. */
  searchEnabled: z.boolean(),
  /** Register the Firecrawl fetch provider. Defaults to true. */
  fetchEnabled: z.boolean(),
})

/** Register the providers with `ctx.web`. Either side can be opted out. */
export function apply(ctx, config) {
  if (config.searchEnabled !== false) {
    ctx.web.registerSearchProvider(new TavilySearchProvider({
      // Every launch environment layer may name this key (inherited env,
      // `<invocation cwd>/.env`, `$DSH_HOME/.env`).
      apiKey: config.search?.apiKey ?? launchEnvironmentOf(ctx).get('TAVILY_API_KEY')?.value ?? '',
      baseURL: config.search?.baseURL ?? TAVILY_DEFAULT_BASE_URL,
      searchDepth: config.search?.searchDepth ?? TAVILY_DEFAULT_SEARCH_DEPTH,
      includeAnswer: config.search?.includeAnswer ?? TAVILY_DEFAULT_INCLUDE_ANSWER,
      ...(config.search?.maxResults !== undefined ? { maxResults: config.search.maxResults } : {}),
    }))
  }
  if (config.fetchEnabled !== false) {
    ctx.web.registerFetchProvider(new FirecrawlFetchProvider({
      apiKey: config.fetch?.apiKey ?? launchEnvironmentOf(ctx).get('FIRECRAWL_API_KEY')?.value ?? '',
      baseURL: config.fetch?.baseURL ?? FIRECRAWL_DEFAULT_BASE_URL,
      timeoutMs: config.fetch?.timeoutMs ?? FIRECRAWL_DEFAULT_TIMEOUT_MS,
      maxBodyChars: config.fetch?.maxBodyChars ?? FIRECRAWL_DEFAULT_MAX_BODY_CHARS,
      onlyMainContent: config.fetch?.onlyMainContent ?? FIRECRAWL_DEFAULT_ONLY_MAIN_CONTENT,
    }))
  }
}
