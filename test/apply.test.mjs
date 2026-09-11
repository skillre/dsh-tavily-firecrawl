/**
 * Integration tests for the plugin entry: config schema, credential
 * precedence, and what actually reaches the web seam's registries.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Config, apply, inject, name, resolveCredentialKeys } from '../lib/index.js'
import {
  TAVILY_DEFAULT_BASE_URL,
  TAVILY_DEFAULT_SEARCH_DEPTH,
} from '../lib/search.js'
import {
  FIRECRAWL_DEFAULT_BASE_URL,
  FIRECRAWL_DEFAULT_MAX_BODY_CHARS,
  FIRECRAWL_DEFAULT_TIMEOUT_MS,
} from '../lib/fetch.js'

/**
 * A minimal stand-in for the context the loader hands `apply`: the web seam's
 * two registration points and the launch-environment snapshot.
 * @param {Record<string, string>} environment - the variables this launch provides.
 */
function fakeContext(environment = {}) {
  const registered = { search: [], fetch: [] }
  return {
    registered,
    ctx: {
      web: {
        registerSearchProvider(provider) {
          registered.search.push(provider)
          return () => {}
        },
        registerFetchProvider(provider) {
          registered.fetch.push(provider)
          return () => {}
        },
      },
      get(serviceName) {
        if (serviceName !== 'launchEnvironment') return undefined
        return { get: (variableName) => (environment[variableName] === undefined ? undefined : { value: environment[variableName] }) }
      },
    },
  }
}

/** Parse config the way the loader does before `apply` sees it. */
const configure = (config) => Config(config)

test('the plugin is a web-seam row named for loader diagnostics', () => {
  assert.equal(name, 'web-tavily-firecrawl')
  assert.deepEqual(inject, ['web'])
})

test('defaults register both providers with the documented endpoints', () => {
  const { ctx, registered } = fakeContext()
  apply(ctx, configure({}))
  assert.equal(registered.search.length, 1)
  assert.equal(registered.fetch.length, 1)
  const search = registered.search[0]
  const fetch = registered.fetch[0]
  assert.equal(search.id, 'tavily')
  assert.equal(fetch.id, 'firecrawl')
  assert.equal(search.options.baseURL, TAVILY_DEFAULT_BASE_URL)
  assert.equal(search.options.searchDepth, TAVILY_DEFAULT_SEARCH_DEPTH)
  assert.equal(fetch.options.baseURL, FIRECRAWL_DEFAULT_BASE_URL)
  assert.equal(fetch.options.maxBodyChars, FIRECRAWL_DEFAULT_MAX_BODY_CHARS)
  assert.equal(fetch.options.timeoutMs, FIRECRAWL_DEFAULT_TIMEOUT_MS)
  // No credential anywhere: registered, but the seam will not select it.
  assert.equal(search.available(), false)
  assert.equal(fetch.available(), false)
})

test('a single environment key still configures each provider', () => {
  const { ctx, registered } = fakeContext({
    TAVILY_API_KEY: 'tvly-single',
    FIRECRAWL_API_KEY: 'fc-single',
  })
  apply(ctx, configure({}))
  assert.deepEqual(registered.search[0].pool.entries.map((entry) => entry.key), ['tvly-single'])
  assert.deepEqual(registered.fetch[0].pool.entries.map((entry) => entry.key), ['fc-single'])
  assert.equal(registered.search[0].available(), true)
})

test('the plural environment variable supplies the whole rotation pool', () => {
  const { ctx, registered } = fakeContext({ TAVILY_API_KEYS: 'tvly-a, tvly-b\ntvly-c', FIRECRAWL_API_KEYS: 'fc-a;fc-b' })
  apply(ctx, configure({}))
  assert.deepEqual(registered.search[0].pool.entries.map((entry) => entry.key), ['tvly-a', 'tvly-b', 'tvly-c'])
  assert.deepEqual(registered.fetch[0].pool.entries.map((entry) => entry.key), ['fc-a', 'fc-b'])
})

test('the plural environment variable wins over the singular one', () => {
  const { ctx, registered } = fakeContext({ TAVILY_API_KEYS: 'tvly-list-1,tvly-list-2', TAVILY_API_KEY: 'tvly-single' })
  apply(ctx, configure({}))
  assert.deepEqual(registered.search[0].pool.entries.map((entry) => entry.key), ['tvly-list-1', 'tvly-list-2'])
})

test('explicit config wins over the environment, plural over singular', () => {
  const { ctx, registered } = fakeContext({ TAVILY_API_KEYS: 'env-1,env-2', FIRECRAWL_API_KEY: 'env-fc' })
  apply(ctx, configure({
    search: { apiKeys: ['cfg-1', 'cfg-2', 'cfg-3'] },
    fetch: { apiKey: 'cfg-fc' },
  }))
  assert.deepEqual(registered.search[0].pool.entries.map((entry) => entry.key), ['cfg-1', 'cfg-2', 'cfg-3'])
  assert.deepEqual(registered.fetch[0].pool.entries.map((entry) => entry.key), ['cfg-fc'])

  const singular = fakeContext({ TAVILY_API_KEYS: 'env-1,env-2' })
  apply(singular.ctx, configure({ search: { apiKey: 'cfg-single' }, searchEnabled: true }))
  assert.deepEqual(singular.registered.search[0].pool.entries.map((entry) => entry.key), ['cfg-single'])
})

test('each side can be opted out', () => {
  const { ctx, registered } = fakeContext({ TAVILY_API_KEY: 'tvly', FIRECRAWL_API_KEY: 'fc' })
  apply(ctx, configure({ searchEnabled: false }))
  assert.equal(registered.search.length, 0)
  assert.equal(registered.fetch.length, 1)

  const fetchOff = fakeContext({ TAVILY_API_KEY: 'tvly', FIRECRAWL_API_KEY: 'fc' })
  apply(fetchOff.ctx, configure({ fetchEnabled: false }))
  assert.equal(fetchOff.registered.search.length, 1)
  assert.equal(fetchOff.registered.fetch.length, 0)
})

test('rotation tuning and limits travel from config to the providers', () => {
  const { ctx, registered } = fakeContext()
  apply(ctx, configure({
    search: {
      apiKeys: ['a', 'b'],
      searchDepth: 'advanced',
      includeAnswer: false,
      maxResults: 3,
      timeoutMs: 12000,
      maxAttempts: 2,
      quotaCooldownMs: 900000,
    },
    fetch: {
      apiKeys: ['c'],
      timeoutMs: 8000,
      maxBodyChars: 4096,
      onlyMainContent: false,
      rateLimitCooldownMs: 15000,
    },
  }))
  const search = registered.search[0]
  const fetch = registered.fetch[0]
  assert.equal(search.options.searchDepth, 'advanced')
  assert.equal(search.options.includeAnswer, false)
  assert.equal(search.options.maxResults, 3)
  assert.equal(search.options.timeoutMs, 12000)
  assert.equal(search.options.maxAttempts, 2)
  assert.equal(search.pool.quotaCooldownMs, 900000)
  assert.equal(fetch.options.maxBodyChars, 4096)
  assert.equal(fetch.options.onlyMainContent, false)
  assert.equal(fetch.pool.rateLimitCooldownMs, 15000)
})

test('the schema rejects malformed configuration instead of silently ignoring it', () => {
  assert.throws(() => Config({ search: { apiKeys: 'not-an-array' } }))
  assert.throws(() => Config({ search: { searchDepth: 'deepest' } }))
  assert.throws(() => Config({ fetch: { maxBodyChars: 0 } }))
})

test('resolveCredentialKeys follows the documented precedence', () => {
  assert.deepEqual(resolveCredentialKeys(['a', ' b ', ''], undefined, 'env', 'single'), ['a', 'b'])
  assert.deepEqual(resolveCredentialKeys([], 'single-cfg', 'env-1,env-2', 'env-single'), ['single-cfg'])
  assert.deepEqual(resolveCredentialKeys(undefined, undefined, 'env-1,env-2', 'env-single'), ['env-1', 'env-2'])
  assert.deepEqual(resolveCredentialKeys(undefined, undefined, undefined, ' env-single '), ['env-single'])
  assert.deepEqual(resolveCredentialKeys(undefined, '   ', '', ''), [])
  assert.deepEqual(resolveCredentialKeys(undefined, undefined, undefined, undefined), [])
})
