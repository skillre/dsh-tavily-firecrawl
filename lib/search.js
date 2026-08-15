/**
 * `TavilySearchProvider`: a `WebSearchProvider` backed by the Tavily search
 * API (`POST /search`). Maps Tavily's `results[]` into the seam's normalized
 * `WebSearchSource` list and its synthesized answer into `content`.
 * @module dsh-web-search-tavily/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'

/** Stable id this provider registers under. */
export const TAVILY_PROVIDER_ID = 'tavily'

/** Default Tavily search endpoint; `/search` is the operation. */
export const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com'

/** Default retrieval depth: basic (fast) or advanced. */
export const TAVILY_DEFAULT_SEARCH_DEPTH = 'basic'

/** Default: ask Tavily for a synthesized answer alongside the sources. */
export const TAVILY_DEFAULT_INCLUDE_ANSWER = true

/** Snippet cap: Tavily's `content` field can run to thousands of characters. */
export const TAVILY_MAX_SNIPPET_CHARS = 600

/** Attribution header sent on every request. Bump with the package version. */
const USER_AGENT = 'deepseek-harness-tavily/0.1.0'

/**
 * The Tavily-backed search provider; HTTP redirects fail as `WEB_PROVIDER_ERROR`.
 * `available()` is a cheap local check (credential + config shape) and never
 * touches the network, per the seam's selection contract.
 */
export class TavilySearchProvider {
  constructor(options) {
    this.id = TAVILY_PROVIDER_ID
    this.options = options
  }

  available() {
    return this.options.apiKey.length > 0
      && URL.canParse(this.options.baseURL)
      && (this.options.maxResults === undefined || (Number.isInteger(this.options.maxResults) && this.options.maxResults > 0))
  }

  async search(request, signal) {
    const maxResults = request.maxResults ?? this.options.maxResults
    let response
    try {
      response = await fetch(`${this.options.baseURL}/search`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          api_key: this.options.apiKey,
          query: request.query,
          search_depth: this.options.searchDepth,
          include_answer: this.options.includeAnswer,
          ...(maxResults !== undefined ? { max_results: maxResults } : {}),
        }),
        ...(signal !== undefined ? { signal } : {}),
      })
    } catch (error) {
      if (isAbortError(error)) throw new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(`Tavily search request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }

    if (!response.ok) {
      const status = response.status
      let message = `Tavily API error (HTTP ${status})`
      try {
        const parsed = await response.json()
        if (parsed?.error) message = String(parsed.error)
      } catch {
        // The HTTP status above already carries the failure; a malformed error
        // body only costs a richer message, never the real error.
      }
      throw new WebError(message, 'WEB_PROVIDER_ERROR')
    }

    try {
      const payload = await response.json()
      return mapTavilyResponse(payload)
    } catch (error) {
      if (isAbortError(error)) throw new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(`Tavily returned an unprocessable response body: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
  }
}

/**
 * Map a Tavily response envelope to a normalized search result: `answer` →
 * `content`, each `results[]` entry → one source (entries without a URL are
 * dropped; `content` becomes the truncated snippet; `published_date` →
 * `publishedAt`).
 */
export function mapTavilyResponse(payload) {
  const sources = (payload.results ?? [])
    .map((result) => ({
      url: String(result.url ?? ''),
      ...(result.title ? { title: String(result.title) } : {}),
      ...(result.content ? { snippet: truncateSnippet(String(result.content)) } : {}),
      ...(result.published_date ? { publishedAt: String(result.published_date) } : {}),
    }))
    .filter((source) => source.url.length > 0)
  return {
    ...(typeof payload.answer === 'string' && payload.answer.length > 0 ? { content: payload.answer } : {}),
    sources,
    truncated: false,
  }
}

/** Cap one result's snippet so a long `content` field cannot bloat context. */
function truncateSnippet(text) {
  const trimmed = text.trim()
  return trimmed.length > TAVILY_MAX_SNIPPET_CHARS
    ? `${trimmed.slice(0, TAVILY_MAX_SNIPPET_CHARS - 1)}…`
    : trimmed
}

/** True for a fetch/`AbortSignal` abort, surfaced as `WEB_ABORTED`. */
function isAbortError(error) {
  return error instanceof DOMException && error.name === 'AbortError'
}
