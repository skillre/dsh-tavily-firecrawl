/**
 * `FirecrawlFetchProvider`: a `WebFetchProvider` backed by Firecrawl's scrape
 * API (`POST /v1/scrape`, `formats: ['markdown']`). Maps the returned markdown
 * into the seam's `{ kind: 'text' }` body; a non-2xx API response is a result
 * with an empty body, not a throw (the fetch seam's contract).
 * @module dsh-web-fetch-firecrawl/provider
 */

import { WebError } from '@deepseek-ai/dsh-web'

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

/** Attribution header sent on every request. Bump with the package version. */
const USER_AGENT = 'deepseek-harness-firecrawl/0.1.0'

/**
 * The Firecrawl-backed fetch provider. `available()` is a cheap local check
 * (credential + config shape); it never touches the network.
 */
export class FirecrawlFetchProvider {
  constructor(options) {
    this.id = FIRECRAWL_PROVIDER_ID
    this.options = options
  }

  available() {
    return this.options.apiKey.length > 0
      && URL.canParse(this.options.baseURL)
      && Number.isInteger(this.options.timeoutMs) && this.options.timeoutMs > 0
      && Number.isInteger(this.options.maxBodyChars) && this.options.maxBodyChars > 0
  }

  async fetch(request, signal) {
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
          authorization: `Bearer ${this.options.apiKey}`,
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
      if (isAbortError(error)) throw new WebError('Firecrawl fetch aborted', 'WEB_ABORTED', { cause: error })
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new WebError('Firecrawl fetch timed out', 'WEB_PROVIDER_ERROR', { cause: error })
      }
      throw new WebError(`Firecrawl fetch request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }

    // A non-2xx API response is a result, not a throw: the caller sees the
    // status and an empty body (the fetch seam's contract).
    try {
      const payload = await response.json()
      const markdown = typeof payload?.data?.markdown === 'string' ? payload.data.markdown : ''
      const finalUrl = typeof payload?.data?.metadata?.url === 'string' && payload.data.metadata.url.length > 0
        ? payload.data.metadata.url
        : request.url
      const statusCode = response.ok
        ? (typeof payload?.data?.metadata?.statusCode === 'number' ? payload.data.metadata.statusCode : response.status)
        : response.status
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
    } catch (error) {
      if (isAbortError(error)) throw new WebError('Firecrawl fetch aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(`Firecrawl returned an unprocessable response body: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
  }
}

/** True for a fetch/`AbortSignal` abort, surfaced as `WEB_ABORTED`. */
function isAbortError(error) {
  return error instanceof DOMException && error.name === 'AbortError'
}
