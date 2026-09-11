/**
 * Provider tests against a local mock of the Tavily and Firecrawl APIs: no
 * external network, no real credentials, and full control over which status
 * each key receives.
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { TavilySearchProvider, mapTavilyResponse, tavilyErrorMessage } from '../lib/search.js'
import { FirecrawlFetchProvider, firecrawlErrorMessage } from '../lib/fetch.js'

const KEY = {
  quota: 'tvly-quota-0000000000000000',
  invalid: 'tvly-invalid-00000000000000',
  invalid2: 'tvly-invalid-11111111111111',
  badRequest: 'tvly-badrequest-0000000000',
  ok: 'tvly-primary-0000000000000',
  second: 'tvly-secondary-000000000000',
  fcQuota: 'fc-quota-00000000000000000',
  fcInvalid: 'fc-invalid-000000000000000',
  fcBadRequest: 'fc-badrequest-00000000000',
  fcOk: 'fc-primary-000000000000000',
  fcSecond: 'fc-secondary-0000000000000',
  fcTwoHundredFail: 'fc-twohundredfail-00000000',
}

/** Every request the mock API saw, in order. */
const calls = []
let server
let baseURL

/** Write one JSON response. */
function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/** Tavily's documented error envelope. */
const tavilyError = (message) => ({ detail: { error: message } })

before(async () => {
  server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      const key = String(request.headers.authorization ?? '').replace(/^Bearer\s+/, '')
      calls.push({ path: request.url, key, body })
      if (request.url === '/search') {
        if (key === KEY.quota) return send(response, 432, tavilyError("This request exceeds your plan's set usage limit. Please upgrade your plan or contact support@tavily.com"))
        if (key.startsWith('tvly-invalid')) return send(response, 401, tavilyError('Unauthorized: missing or invalid API key.'))
        if (key === KEY.badRequest) return send(response, 400, tavilyError("Invalid topic. Must be 'general' or 'news'."))
        if (key === KEY.second) return send(response, 200, { answer: 'second answer', results: [{ url: 'https://example.com/b' }] })
        return send(response, 200, {
          answer: '42',
          results: [
            { url: 'https://example.com/a', title: 'A', content: 'x'.repeat(700), published_date: 'Tue, 11 Mar 2025 17:00:00 GMT' },
            { title: 'no url, dropped' },
          ],
        })
      }
      if (request.url === '/v1/scrape') {
        if (key === KEY.fcQuota) return send(response, 402, { success: false, error: 'Payment Required: no credits remaining' })
        if (key === KEY.fcInvalid) return send(response, 401, { success: false, error: 'Unauthorized: invalid API key' })
        if (key === KEY.fcBadRequest) return send(response, 400, { success: false, error: 'Invalid URL' })
        if (key === KEY.fcTwoHundredFail) {
          return send(response, 200, { success: false, error: 'Scrape blocked by robots.txt' })
        }
        if (key === KEY.fcSecond) {
          return send(response, 200, { success: true, data: { markdown: 'second page', metadata: { url: 'https://example.com/b', statusCode: 200 } } })
        }
        return send(response, 200, { success: true, data: { markdown: '# Hello', metadata: { url: 'https://example.com/', statusCode: 200 } } })
      }
      send(response, 404, { error: 'not found' })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseURL = `http://127.0.0.1:${server.address().port}`
})

after(() => new Promise((resolve) => { server.close(resolve) }))

/** Build a Tavily provider pointed at the mock API. */
const tavily = (options) => new TavilySearchProvider({
  baseURL,
  searchDepth: 'basic',
  includeAnswer: true,
  timeoutMs: 5000,
  ...options,
})

/** Build a Firecrawl provider pointed at the mock API. */
const firecrawl = (options) => new FirecrawlFetchProvider({
  baseURL,
  timeoutMs: 5000,
  maxBodyChars: 1000,
  onlyMainContent: true,
  ...options,
})

test('tavily: a quota-exhausted key rotates to the next key and the call succeeds', async () => {
  const provider = tavily({ apiKeys: [KEY.quota, KEY.ok] })
  calls.length = 0
  const result = await provider.search({ query: 'hello' })
  assert.deepEqual(calls.map((call) => call.key), [KEY.quota, KEY.ok])
  assert.equal(result.content, '42')
  assert.equal(result.truncated, false)
  assert.equal(result.sources.length, 1)
  assert.equal(result.sources[0].url, 'https://example.com/a')
  assert.equal(result.sources[0].title, 'A')
  assert.equal(result.sources[0].publishedAt, 'Tue, 11 Mar 2025 17:00:00 GMT')
  assert.equal(result.sources[0].snippet.length, 600)
})

test('tavily: the cooling key is skipped by later calls, then rotation resumes', async () => {
  const provider = tavily({ apiKeys: [KEY.quota, KEY.ok] })
  calls.length = 0
  await provider.search({ query: 'first' })
  assert.deepEqual(calls.map((call) => call.key), [KEY.quota, KEY.ok])
  await provider.search({ query: 'second' })
  assert.deepEqual(calls.map((call) => call.key), [KEY.quota, KEY.ok, KEY.ok])
  assert.match(provider.pool.describe(), /1\/2 keys ready, 1 cooling/)
})

test('tavily: healthy keys are used round-robin rather than sticking to the first', async () => {
  const provider = tavily({ apiKeys: [KEY.ok, KEY.second] })
  calls.length = 0
  const first = await provider.search({ query: 'one' })
  const second = await provider.search({ query: 'two' })
  assert.deepEqual(calls.map((call) => call.key), [KEY.ok, KEY.second])
  assert.equal(first.content, '42')
  assert.equal(second.content, 'second answer')
})

test('tavily: a single key keeps the familiar message and now carries Tavily\'s own reason', async () => {
  const provider = tavily({ apiKey: KEY.quota })
  await assert.rejects(
    provider.search({ query: 'hello' }),
    (error) => {
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, /^Tavily API error \(HTTP 432\): This request exceeds your plan's set usage limit\./)
      assert.match(error.message, /TAVILY_API_KEYS/)
      return true
    },
  )
})

test('tavily: a request-level error is not blamed on the key and stops rotation', async () => {
  const provider = tavily({ apiKeys: [KEY.badRequest, KEY.ok] })
  calls.length = 0
  await assert.rejects(
    provider.search({ query: 'hello' }),
    (error) => {
      assert.match(error.message, /Tavily API error \(HTTP 400\): Invalid topic/)
      return true
    },
  )
  assert.deepEqual(calls.map((call) => call.key), [KEY.badRequest])
})

test('tavily: rejected credentials are reported with the pool state', async () => {
  const provider = tavily({ apiKeys: [KEY.invalid, KEY.invalid2] })
  await assert.rejects(
    provider.search({ query: 'hello' }),
    (error) => {
      assert.match(error.message, /Tavily API error \(HTTP 401\) on #2 \(tvly-i…1111\): Unauthorized/)
      assert.match(error.message, /\(tried 2 keys\)/)
      assert.match(error.message, /2 rejected/)
      return true
    },
  )
})

test('tavily: a pool with nothing usable explains itself before any attempt', async () => {
  const provider = tavily({ apiKey: KEY.quota, quotaCooldownMs: 60000 })
  await assert.rejects(provider.search({ query: 'first' }), /plan's set usage limit/)
  calls.length = 0
  await assert.rejects(
    provider.search({ query: 'second' }),
    (error) => {
      assert.match(error.message, /Tavily search has no usable API key \(0\/1 key ready, 1 cooling\); next key available in \d+[smhd]/)
      assert.match(error.message, /TAVILY_API_KEYS/)
      return true
    },
  )
  assert.equal(calls.length, 0, 'an unusable pool must not reach the API')
})

test('tavily: maxAttempts caps how many keys one call may burn through', async () => {
  const provider = tavily({ apiKeys: [KEY.quota, KEY.invalid, KEY.ok], maxAttempts: 2 })
  calls.length = 0
  await assert.rejects(provider.search({ query: 'hello' }), /Tavily API error \(HTTP 401\)/)
  assert.deepEqual(calls.map((call) => call.key), [KEY.quota, KEY.invalid])
})

test('tavily: a request maxResults reaches the API and the seam result', async () => {
  const provider = tavily({ apiKeys: [KEY.ok] })
  calls.length = 0
  await provider.search({ query: 'hello', maxResults: 5 })
  assert.equal(JSON.parse(calls[0].body).max_results, 5)
})

test('mapTavilyResponse drops sources without a URL and tolerates a missing answer', () => {
  const result = mapTavilyResponse({ results: [{ url: 'https://a/', content: ' short ' }] })
  assert.equal(result.content, undefined)
  assert.deepEqual(result.sources, [{ url: 'https://a/', snippet: 'short' }])
  assert.equal(result.truncated, false)
})

test('tavilyErrorMessage understands every envelope Tavily uses', () => {
  assert.equal(tavilyErrorMessage({ detail: { error: 'nested' } }), 'nested')
  assert.equal(tavilyErrorMessage({ detail: 'string detail' }), 'string detail')
  assert.equal(tavilyErrorMessage({ error: 'plain' }), 'plain')
  assert.equal(tavilyErrorMessage({ message: 'fallback' }), 'fallback')
  assert.equal(tavilyErrorMessage({}), undefined)
  assert.equal(tavilyErrorMessage(null), undefined)
})

test('firecrawl: a quota-refused key rotates to the next key and the page still arrives', async () => {
  const provider = firecrawl({ apiKeys: [KEY.fcQuota, KEY.fcOk] })
  calls.length = 0
  const result = await provider.fetch({ url: 'https://example.com/' })
  assert.deepEqual(calls.map((call) => call.key), [KEY.fcQuota, KEY.fcOk])
  assert.equal(result.body.content, '# Hello')
  assert.equal(result.statusCode, 200)
  assert.equal(result.url, 'https://example.com/')
  assert.equal(result.truncated, false)
})

test('firecrawl: healthy keys rotate round-robin across calls', async () => {
  const provider = firecrawl({ apiKeys: [KEY.fcOk, KEY.fcSecond] })
  calls.length = 0
  const first = await provider.fetch({ url: 'https://example.com/' })
  const second = await provider.fetch({ url: 'https://example.com/same' })
  assert.deepEqual(calls.map((call) => call.key), [KEY.fcOk, KEY.fcSecond])
  assert.equal(first.body.content, '# Hello')
  assert.equal(second.body.content, 'second page')
})

test('firecrawl: an over-long body is truncated and flagged', async () => {
  const provider = firecrawl({ apiKey: KEY.fcOk, maxBodyChars: 4 })
  const result = await provider.fetch({ url: 'https://example.com/' })
  assert.equal(result.body.content, '# He')
  assert.equal(result.truncated, true)
})

test('firecrawl: a single key reports Firecrawl\'s own reason', async () => {
  const provider = firecrawl({ apiKey: KEY.fcQuota })
  await assert.rejects(
    provider.fetch({ url: 'https://example.com/' }),
    (error) => {
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, /^Firecrawl API error \(HTTP 402\): Payment Required: no credits remaining/)
      assert.match(error.message, /FIRECRAWL_API_KEYS/)
      return true
    },
  )
})

test('firecrawl: an invalid credential is dropped and reported', async () => {
  const provider = firecrawl({ apiKeys: [KEY.fcInvalid] })
  await assert.rejects(
    provider.fetch({ url: 'https://example.com/' }),
    (error) => {
      assert.match(error.message, /Firecrawl API error \(HTTP 401\): Unauthorized: invalid API key/)
      return true
    },
  )
  assert.match(provider.pool.describe(), /1 rejected/)
})

test('firecrawl: a malformed request is not blamed on the key', async () => {
  const provider = firecrawl({ apiKeys: [KEY.fcBadRequest, KEY.fcOk] })
  calls.length = 0
  await assert.rejects(provider.fetch({ url: 'not-a-url' }), /Firecrawl API error \(HTTP 400\): Invalid URL/)
  assert.deepEqual(calls.map((call) => call.key), [KEY.fcBadRequest])
})

test('firecrawl: a 2xx envelope with success:false is a provider error, not an empty page', async () => {
  const provider = firecrawl({ apiKey: KEY.fcTwoHundredFail })
  await assert.rejects(
    provider.fetch({ url: 'https://example.com/' }),
    (error) => {
      assert.equal(error.code, 'WEB_PROVIDER_ERROR')
      assert.match(error.message, /Firecrawl scrape failed: Scrape blocked by robots\.txt/)
      return true
    },
  )
})

test('firecrawlErrorMessage understands the envelopes Firecrawl uses', () => {
  assert.equal(firecrawlErrorMessage({ success: false, error: 'plain' }), 'plain')
  assert.equal(firecrawlErrorMessage({ message: 'fallback' }), 'fallback')
  assert.equal(firecrawlErrorMessage({ detail: { error: 'nested' } }), 'nested')
  assert.equal(firecrawlErrorMessage({ data: { error: 'deep' } }), 'deep')
  assert.equal(firecrawlErrorMessage({}), undefined)
})

test('available() is a local check: credentials plus config shape', () => {
  assert.equal(tavily({ apiKeys: [KEY.ok] }).available(), true)
  assert.equal(tavily({ apiKeys: [] }).available(), false)
  assert.equal(tavily({ apiKeys: ['   '] }).available(), false)
  assert.equal(tavily({ apiKeys: [KEY.ok], baseURL: 'not a url' }).available(), false)
  assert.equal(firecrawl({ apiKey: KEY.fcOk }).available(), true)
  assert.equal(firecrawl({ apiKeys: [] }).available(), false)
  assert.equal(firecrawl({ apiKey: KEY.fcOk, maxBodyChars: 0 }).available(), false)
})
