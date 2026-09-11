/**
 * `TavilySearchProvider`: a `WebSearchProvider` backed by the Tavily search
 * API (`POST /search`). Maps Tavily's `results[]` into the seam's normalized
 * `WebSearchSource` list and its synthesized answer into `content`.
 *
 * Credentials are a rotating pool: several Tavily accounts can be listed, and a
 * request that a key refuses (quota, rate limit, invalid credential) continues
 * on the next usable key instead of failing the whole tool call.
 * @module dsh-web-search-tavily/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'
import {
  AttemptFailure,
  KEY_FAILURE,
  KeyPool,
  TRANSIENT_FAILURE,
  classifyHttpStatus,
  collectKeys,
  rotationMessage,
} from './key-pool.js'

/** Stable id this provider registers under. */
export const TAVILY_PROVIDER_ID = 'tavily'

/** Default Tavily search endpoint; `/search` is the operation. */
export const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com'

/** Default retrieval depth: basic (fast, 1 credit) or advanced (2 credits). */
export const TAVILY_DEFAULT_SEARCH_DEPTH = 'basic'

/** Default: ask Tavily for a synthesized answer alongside the sources. */
export const TAVILY_DEFAULT_INCLUDE_ANSWER = true

/** Default per-attempt request timeout in milliseconds. */
export const TAVILY_DEFAULT_TIMEOUT_MS = 30000

/** Snippet cap: Tavily's `content` field can run to thousands of characters. */
export const TAVILY_MAX_SNIPPET_CHARS = 600

/** Cap on a provider error message copied into a `WebError`. */
const MAX_ERROR_CHARS = 240

/** Attribution header sent on every request. Bump with the package version. */
const USER_AGENT = 'deepseek-harness-tavily/0.2.0'

/**
 * The Tavily-backed search provider; HTTP redirects fail as `WEB_PROVIDER_ERROR`.
 * `available()` is a cheap local check (at least one credential + config shape)
 * and never touches the network, per the seam's selection contract. It
 * deliberately ignores cooldowns: a pool whose keys are all cooling is still
 * "available", so the call can explain which keys are cooling instead of
 * degrading into a bare `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`.
 */
export class TavilySearchProvider {
  /**
   * @param {object} options - provider options.
   * @param {string} [options.apiKey] - one credential (legacy single-key form).
   * @param {string[]} [options.apiKeys] - the credential pool; wins over `apiKey`.
   * @param {string} options.baseURL - endpoint base; `/search` is appended.
   * @param {'basic' | 'advanced'} [options.searchDepth] - retrieval depth.
   * @param {boolean} [options.includeAnswer] - ask for a synthesized answer.
   * @param {number} [options.maxResults] - default result count when a request carries none.
   * @param {number} [options.timeoutMs] - per-attempt timeout in milliseconds.
   * @param {number} [options.maxAttempts] - how many keys one call may try. Defaults to the pool size.
   * @param {number} [options.rateLimitCooldownMs] - cooldown after HTTP 429.
   * @param {number} [options.quotaCooldownMs] - first cooldown after a plan/quota refusal.
   * @param {number} [options.quotaCooldownMaxMs] - ceiling for the escalating quota cooldown.
   */
  constructor(options) {
    this.id = TAVILY_PROVIDER_ID
    this.options = options
    this.pool = new KeyPool(collectKeys(options), {
      rateLimitCooldownMs: options.rateLimitCooldownMs,
      quotaCooldownMs: options.quotaCooldownMs,
      quotaCooldownMaxMs: options.quotaCooldownMaxMs,
    })
  }

  available() {
    return this.pool.size > 0
      && URL.canParse(this.options.baseURL)
      && (this.options.maxResults === undefined || (Number.isInteger(this.options.maxResults) && this.options.maxResults > 0))
  }

  async search(request, signal) {
    const maxResults = request.maxResults ?? this.options.maxResults
    const attempts = Math.max(1, Math.min(this.options.maxAttempts ?? this.pool.size, this.pool.size))
    const failures = []
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const entry = this.pool.next()
      if (entry === undefined) break
      try {
        const result = await this.searchWith(entry, request, maxResults, signal)
        this.pool.reportSuccess(entry)
        return result
      } catch (error) {
        if (!(error instanceof AttemptFailure)) throw error
        if (error.kind !== undefined && error.kind !== TRANSIENT_FAILURE) {
          this.pool.reportFailure(entry, error.kind, `HTTP ${error.status}: ${error.message}`)
        }
        failures.push({ entry, error })
        if (!error.retryable) break
      }
    }
    throw this.failureError(failures)
  }

  /**
   * Run one search attempt with one credential.
   * @param {object} entry - the pool entry to authenticate with.
   * @param {{ query: string, maxResults?: number }} request - the seam request.
   * @param {number | undefined} maxResults - the resolved result cap.
   * @param {AbortSignal} [signal] - caller cancellation.
   * @returns {Promise<object>} the normalized search result.
   */
  async searchWith(entry, request, maxResults, signal) {
    const timeoutMs = Number.isInteger(this.options.timeoutMs) && this.options.timeoutMs > 0
      ? this.options.timeoutMs
      : TAVILY_DEFAULT_TIMEOUT_MS
    const attemptSignal = signal === undefined
      ? AbortSignal.timeout(timeoutMs)
      : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    let response
    try {
      response = await fetch(`${this.options.baseURL}/search`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${entry.key}`,
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          api_key: entry.key,
          query: request.query,
          search_depth: this.options.searchDepth,
          include_answer: this.options.includeAnswer,
          ...(maxResults !== undefined ? { max_results: maxResults } : {}),
        }),
        signal: attemptSignal,
      })
    } catch (error) {
      if (signal !== undefined && signal.aborted) throw new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: error })
      if (isAbortError(error)) throw new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: error })
      if (isTimeoutError(error)) throw new WebError(`Tavily search timed out after ${timeoutMs} ms`, 'WEB_PROVIDER_ERROR', { cause: error })
      throw new WebError(`Tavily search request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }

    if (!response.ok) {
      const message = await readErrorMessage(response)
      throw new AttemptFailure(response.status, classifyHttpStatus(response.status), message)
    }

    try {
      const payload = await response.json()
      return mapTavilyResponse(payload)
    } catch (error) {
      if (isAbortError(error)) throw new WebError('Tavily search aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(`Tavily returned an unprocessable response body: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
  }

  /**
   * Build the error for a call whose attempts all failed, or that found no
   * usable credential at all. A single-credential pool keeps the shape it had
   * before rotation existed, now carrying the API's own explanation.
   * @param {{ entry: object, error: Error }[]} failures - attempts made by this call, in order.
   * @returns {WebError} the error to throw.
   */
  failureError(failures) {
    const quota = failures.some((failure) => failure.error.kind === KEY_FAILURE.QUOTA)
      || this.pool.entries.some((entry) => entry.quotaStrikes > 0)
    const hint = this.pool.size === 1 && quota
      ? 'Add more credentials with `search.apiKeys` or `TAVILY_API_KEYS` to rotate accounts.'
      : ''
    return new WebError(
      rotationMessage({ failure: 'Tavily API error', empty: 'Tavily search' }, this.pool, failures, { hint }),
      'WEB_PROVIDER_ERROR',
    )
  }
}

/**
 * Extract the human-readable reason from a Tavily error payload. Tavily nests
 * it under `detail.error` (`{"detail":{"error":"…"}}`) on its documented error
 * responses, but older and edge responses put a string in `detail`, an `error`,
 * or a `message`; all four shapes are accepted so the reason survives instead of
 * collapsing into a bare HTTP status.
 * @param {unknown} payload - the parsed response body.
 * @returns {string | undefined} the message, or `undefined` when the body carries none.
 */
export function tavilyErrorMessage(payload) {
  const detail = payload?.detail
  const candidates = [
    payload?.error,
    typeof detail === 'string' ? detail : detail?.error,
    detail?.message,
    payload?.message,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return undefined
}

/**
 * Read the failure reason from an unsuccessful response.
 * @param {Response} response - the failing response.
 * @returns {Promise<string>} the API's message, or a status-based fallback.
 */
async function readErrorMessage(response) {
  try {
    const message = tavilyErrorMessage(await response.json())
    if (message !== undefined) return truncate(message, MAX_ERROR_CHARS)
  } catch {
    // The HTTP status still carries the failure; a malformed body only costs a
    // richer message, never the real error.
  }
  return `${response.statusText.length > 0 ? response.statusText : 'request failed'} (no error detail in the response body)`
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

/** Cap an arbitrary string for embedding in an error message. */
function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** True for a caller or timeout abort of the request. */
function isAbortError(error) {
  return error instanceof DOMException && error.name === 'AbortError'
}

/** True for `AbortSignal.timeout()` firing rather than a caller cancellation. */
function isTimeoutError(error) {
  return error instanceof DOMException && error.name === 'TimeoutError'
}
