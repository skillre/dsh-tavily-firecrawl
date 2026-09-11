/**
 * `FirecrawlFetchProvider`: a `WebFetchProvider` backed by Firecrawl's scrape
 * API (`POST /v1/scrape`, `formats: ['markdown']`). Maps the returned markdown
 * into the seam's `{ kind: 'text' }` body.
 *
 * Two statuses must not be confused:
 *   - the SCRAPED PAGE's status arrives inside a successful API response
 *     (`data.metadata.statusCode`) and is returned as a result, never thrown —
 *     a non-2xx page is a result, per the fetch seam's contract;
 *   - the SCRAPE API's own status (credential, quota, rate limit) is a provider
 *     failure. Credential/quota answers rotate to the next key; other API
 *     failures raise `WEB_PROVIDER_ERROR` with Firecrawl's own explanation
 *     instead of masquerading as an empty page result.
 * @module dsh-web-fetch-firecrawl/provider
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
export const FIRECRAWL_PROVIDER_ID = 'firecrawl'

/** Default Firecrawl API base; `/v1/scrape` is the operation. */
export const FIRECRAWL_DEFAULT_BASE_URL = 'https://api.firecrawl.dev'

/** Default provider-side request timeout in milliseconds. */
export const FIRECRAWL_DEFAULT_TIMEOUT_MS = 30000

/** Default cap on the markdown body carried in a result (chars). */
export const FIRECRAWL_DEFAULT_MAX_BODY_CHARS = 200000

/** Default: extract only the page's main content. */
export const FIRECRAWL_DEFAULT_ONLY_MAIN_CONTENT = true

/** Cap on a provider error message copied into a `WebError`. */
const MAX_ERROR_CHARS = 240

/** Attribution header sent on every request. Bump with the package version. */
const USER_AGENT = 'deepseek-harness-firecrawl/0.2.0'

/**
 * The Firecrawl-backed fetch provider. `available()` is a cheap local check
 * (credential + config shape); it never touches the network. Cooldowns do not
 * make a pool unavailable — the call itself explains which keys are cooling.
 */
export class FirecrawlFetchProvider {
  /**
   * @param {object} options - provider options.
   * @param {string} [options.apiKey] - one credential (legacy single-key form).
   * @param {string[]} [options.apiKeys] - the credential pool; wins over `apiKey`.
   * @param {string} options.baseURL - endpoint base; `/v1/scrape` is appended.
   * @param {number} options.timeoutMs - per-attempt request timeout in milliseconds.
   * @param {number} options.maxBodyChars - cap on the markdown body carried in a result.
   * @param {boolean} [options.onlyMainContent] - extract only the page's main content.
   * @param {number} [options.maxAttempts] - how many keys one call may try. Defaults to the pool size.
   * @param {number} [options.rateLimitCooldownMs] - cooldown after HTTP 429.
   * @param {number} [options.quotaCooldownMs] - first cooldown after a plan/quota refusal.
   * @param {number} [options.quotaCooldownMaxMs] - ceiling for the escalating quota cooldown.
   */
  constructor(options) {
    this.id = FIRECRAWL_PROVIDER_ID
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
      && Number.isInteger(this.options.timeoutMs) && this.options.timeoutMs > 0
      && Number.isInteger(this.options.maxBodyChars) && this.options.maxBodyChars > 0
  }

  async fetch(request, signal) {
    const attempts = Math.max(1, Math.min(this.options.maxAttempts ?? this.pool.size, this.pool.size))
    const failures = []
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const entry = this.pool.next()
      if (entry === undefined) break
      try {
        const result = await this.scrapeWith(entry, request, signal)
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
   * Run one scrape attempt with one credential.
   * @param {object} entry - the pool entry to authenticate with.
   * @param {{ url: string }} request - the seam request.
   * @param {AbortSignal} [signal] - caller cancellation.
   * @returns {Promise<object>} the seam's fetch result.
   */
  async scrapeWith(entry, request, signal) {
    // One signal stops the request; the provider's own timeout bounds an
    // absent or leisurely caller signal (the tool also forwards its own).
    const combined = signal !== undefined
      ? AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs)])
      : AbortSignal.timeout(this.options.timeoutMs)
    let response
    try {
      response = await fetch(`${this.options.baseURL}/v1/scrape`, {
        method: 'POST',
        redirect: 'error',
        signal: combined,
        headers: {
          authorization: `Bearer ${entry.key}`,
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          url: request.url,
          formats: ['markdown'],
          onlyMainContent: this.options.onlyMainContent,
        }),
      })
    } catch (error) {
      if (signal !== undefined && signal.aborted) throw new WebError('Firecrawl fetch aborted', 'WEB_ABORTED', { cause: error })
      if (isAbortError(error)) throw new WebError('Firecrawl fetch aborted', 'WEB_ABORTED', { cause: error })
      if (isTimeoutError(error)) {
        throw new WebError(`Firecrawl fetch timed out after ${this.options.timeoutMs} ms`, 'WEB_PROVIDER_ERROR', { cause: error })
      }
      throw new WebError(`Firecrawl fetch request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }

    let payload
    try {
      payload = await response.json()
    } catch (error) {
      if (isAbortError(error)) throw new WebError('Firecrawl fetch aborted', 'WEB_ABORTED', { cause: error })
      if (!response.ok) {
        throw new AttemptFailure(response.status, classifyHttpStatus(response.status), `${response.statusText || 'request failed'} (unparsable error body)`)
      }
      throw new WebError(`Firecrawl returned an unprocessable response body: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }

    // The scrape API itself refused the request (bad key, quota, throttle, …).
    if (!response.ok) {
      const message = firecrawlErrorMessage(payload) ?? `${response.statusText || 'request failed'} (no error detail in the response body)`
      throw new AttemptFailure(response.status, classifyHttpStatus(response.status), truncate(message, MAX_ERROR_CHARS))
    }
    // A 2xx envelope can still carry `success: false` (Firecrawl reports some
    // validation failures this way instead of with a status code).
    if (payload?.success === false) {
      const message = firecrawlErrorMessage(payload) ?? 'unknown error'
      throw new WebError(`Firecrawl scrape failed: ${truncate(message, MAX_ERROR_CHARS)}`, 'WEB_PROVIDER_ERROR')
    }

    const markdown = typeof payload?.data?.markdown === 'string' ? payload.data.markdown : ''
    const finalUrl = typeof payload?.data?.metadata?.url === 'string' && payload.data.metadata.url.length > 0
      ? payload.data.metadata.url
      : request.url
    const statusCode = typeof payload?.data?.metadata?.statusCode === 'number' ? payload.data.metadata.statusCode : response.status
    const truncated = markdown.length > this.options.maxBodyChars
    return {
      url: finalUrl,
      statusCode,
      // The seam's WebFetchBody arms carry the payload as `content`
      // (`{ kind: 'text'; content: string }`), not `text` — the wrong field
      // name made tool-web map `content: undefined`, failing the tool's
      // lossless-JSON output validation with INVALID_TOOL_OUTPUT.
      body: { kind: 'text', content: truncated ? markdown.slice(0, this.options.maxBodyChars) : markdown },
      truncated,
    }
  }

  /**
   * Build the error for a call whose attempts all failed.
   * @param {{ entry: object, error: Error }[]} failures - attempts made by this call, in order.
   * @returns {WebError} the error to throw.
   */
  failureError(failures) {
    const quota = failures.some((failure) => failure.error.kind === KEY_FAILURE.QUOTA)
      || this.pool.entries.some((entry) => entry.quotaStrikes > 0)
    const hint = this.pool.size === 1 && quota
      ? 'Add more credentials with `fetch.apiKeys` or `FIRECRAWL_API_KEYS` to rotate accounts.'
      : ''
    return new WebError(
      rotationMessage({ failure: 'Firecrawl API error', empty: 'Firecrawl fetch' }, this.pool, failures, { hint }),
      'WEB_PROVIDER_ERROR',
    )
  }
}

/**
 * Extract the human-readable reason from a Firecrawl error envelope
 * (`{"success":false,"error":"…"}`), tolerating the shapes its gateway and
 * validation errors use in practice.
 * @param {unknown} payload - the parsed response body.
 * @returns {string | undefined} the message, or `undefined` when the body carries none.
 */
export function firecrawlErrorMessage(payload) {
  const candidates = [
    payload?.error,
    payload?.message,
    payload?.detail,
    payload?.data?.error,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
    if (typeof candidate === 'object' && candidate !== null) {
      const nested = candidate.error ?? candidate.message
      if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim()
    }
  }
  return undefined
}

/** Cap an arbitrary string for embedding in an error message. */
function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** True for a caller-induced abort. */
function isAbortError(error) {
  return error instanceof DOMException && error.name === 'AbortError'
}

/** True for `AbortSignal.timeout()` firing rather than a caller cancellation. */
function isTimeoutError(error) {
  return error instanceof DOMException && error.name === 'TimeoutError'
}
