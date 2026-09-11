/**
 * Unit tests for the credential rotation primitive. No network, no DSH.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  KEY_FAILURE,
  KeyPool,
  TRANSIENT_FAILURE,
  classifyHttpStatus,
  formatWait,
  maskKey,
  parseKeyList,
  rotationMessage,
} from '../lib/key-pool.js'

test('parseKeyList splits on commas, semicolons, and whitespace', () => {
  assert.deepEqual(parseKeyList('a,b;c\nd  e'), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(parseKeyList('  '), [])
  assert.deepEqual(parseKeyList(''), [])
  assert.deepEqual(parseKeyList(undefined), [])
  assert.deepEqual(parseKeyList(['a']), [])
})

test('maskKey keeps a short key opaque and shows a masked tail otherwise', () => {
  assert.equal(maskKey('short', 0), '#1')
  assert.equal(maskKey('tvly-dev-abcdefghijklmnop', 1), '#2 (tvly-d…mnop)')
})

test('formatWait renders seconds, minutes, hours, days, and never', () => {
  assert.equal(formatWait(42000), '42s')
  assert.equal(formatWait(300000), '5m')
  assert.equal(formatWait(9000000), '2.5h')
  assert.equal(formatWait(103680000), '29h')
  assert.equal(formatWait(207360000), '2.4d')
  assert.equal(formatWait(Number.POSITIVE_INFINITY), 'never')
})

test('classifyHttpStatus separates credentials, quota, throttle, and transient', () => {
  assert.equal(classifyHttpStatus(401), KEY_FAILURE.INVALID)
  assert.equal(classifyHttpStatus(429), KEY_FAILURE.RATE)
  assert.equal(classifyHttpStatus(432), KEY_FAILURE.QUOTA)
  assert.equal(classifyHttpStatus(433), KEY_FAILURE.QUOTA)
  assert.equal(classifyHttpStatus(402), KEY_FAILURE.QUOTA)
  assert.equal(classifyHttpStatus(403), KEY_FAILURE.QUOTA)
  assert.equal(classifyHttpStatus(503), TRANSIENT_FAILURE)
  assert.equal(classifyHttpStatus(400), undefined)
  assert.equal(classifyHttpStatus(404), undefined)
})

test('KeyPool collapses duplicates and blanks', () => {
  const pool = new KeyPool(['a', ' a ', 'b', '', '   ', null, undefined])
  assert.equal(pool.size, 2)
  assert.deepEqual(pool.ready().map((entry) => entry.key), ['a', 'b'])
})

test('KeyPool hands out credentials round-robin without repeats until wrapped', () => {
  const pool = new KeyPool(['a', 'b', 'c'])
  assert.equal(pool.next().key, 'a')
  assert.equal(pool.next().key, 'b')
  assert.equal(pool.next().key, 'c')
  assert.equal(pool.next().key, 'a')
})

test('a rate-limit refusal cools the key down and rotation skips it', () => {
  const pool = new KeyPool(['a', 'b'], { rateLimitCooldownMs: 5000 })
  const first = pool.next()
  pool.reportFailure(first, KEY_FAILURE.RATE, 'HTTP 429: slow down')
  assert.equal(pool.ready().length, 1)
  assert.equal(pool.next().key, 'b')
  assert.equal(pool.next().key, 'b')
  assert.ok(pool.entries.find((candidate) => candidate.key === 'a').coolingUntil > Date.now())
  assert.match(pool.describe(), /1\/2 keys ready, 1 cooling/)
  // While one key is still ready there is nothing to wait for; once every key
  // is cooling, the wait names the soonest recovery.
  assert.equal(pool.retryAfterMs(), 0)
  pool.reportFailure(pool.entries.find((candidate) => candidate.key === 'b'), KEY_FAILURE.RATE, 'HTTP 429: slow down')
  assert.ok(pool.retryAfterMs() > 0)
})

test('a cooled-down key returns to rotation once its cooldown expires', async () => {
  const pool = new KeyPool(['a', 'b'], { rateLimitCooldownMs: 30 })
  pool.reportFailure(pool.next(), KEY_FAILURE.RATE, 'HTTP 429: slow down')
  assert.equal(pool.ready().length, 1)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(pool.ready().length, 2)
})

test('an invalid credential is dropped for the rest of the process', () => {
  const pool = new KeyPool(['a'])
  const entry = pool.next()
  pool.reportFailure(entry, KEY_FAILURE.INVALID, 'HTTP 401: nope')
  assert.equal(entry.dead, true)
  assert.equal(pool.next(), undefined)
  assert.equal(pool.retryAfterMs(), Number.POSITIVE_INFINITY)
  assert.match(pool.describe(), /0\/1 key ready, 1 rejected/)
})

test('a successful call clears the cooldown a key had accumulated', () => {
  const pool = new KeyPool(['a'])
  const entry = pool.next()
  pool.reportFailure(entry, KEY_FAILURE.QUOTA, 'HTTP 432: plan limit')
  assert.equal(entry.quotaStrikes, 1)
  pool.reportSuccess(entry)
  assert.equal(entry.quotaStrikes, 0)
  assert.equal(entry.coolingUntil, 0)
  assert.equal(entry.lastError, undefined)
  assert.equal(pool.ready().length, 1)
})

test('quota cooldowns escalate and stop at the configured ceiling', () => {
  const pool = new KeyPool(['a'], { quotaCooldownMs: 1000, quotaCooldownMaxMs: 2500 })
  const entry = pool.next()
  const cooldownAfterFailure = () => {
    pool.reportFailure(entry, KEY_FAILURE.QUOTA, 'HTTP 432: plan limit')
    return entry.coolingUntil - Date.now()
  }
  const first = cooldownAfterFailure()
  const second = cooldownAfterFailure()
  const third = cooldownAfterFailure()
  const fourth = cooldownAfterFailure()
  assert.ok(first >= 900 && first <= 1100, `first cooldown was ${first}`)
  assert.ok(second >= 1900 && second <= 2100, `second cooldown was ${second}`)
  assert.ok(third >= 2400 && third <= 2600, `third cooldown was ${third}`)
  assert.ok(fourth >= 2400 && fourth <= 2600, `fourth cooldown was ${fourth}`)
  assert.equal(entry.quotaStrikes, 4)
})

test('reasons() lists struck keys, caps the list, and hides untouched keys', () => {
  const pool = new KeyPool([
    'tvly-aaaaaaaaaaaa',
    'tvly-bbbbbbbbbbbb',
    'tvly-cccccccccccc',
    'tvly-dddddddddddd',
    'tvly-eeeeeeeeeeee',
  ])
  pool.reportFailure(pool.next(), KEY_FAILURE.QUOTA, 'HTTP 432: plan limit')
  pool.reportFailure(pool.next(), KEY_FAILURE.INVALID, 'HTTP 401: nope')
  pool.reportFailure(pool.next(), KEY_FAILURE.RATE, 'HTTP 429: slow down')
  const reasons = pool.reasons(2)
  assert.match(reasons, /#1 \(tvly-a…aaaa\)/)
  assert.match(reasons, /rejected \(invalid key\)/)
  assert.match(reasons, /\+1 more/)
  assert.ok(!reasons.includes('#3'))
  assert.ok(!reasons.includes('#5'))
})

test('rotationMessage keeps the single-key shape and adds the API reason', () => {
  const pool = new KeyPool(['tvly-singlekey-0123456789'])
  const entry = pool.next()
  const error = Object.assign(new Error('This request exceeds your plan\'s set usage limit.'), { status: 432, kind: KEY_FAILURE.QUOTA })
  pool.reportFailure(entry, KEY_FAILURE.QUOTA, 'HTTP 432: plan limit')
  const message = rotationMessage({ failure: 'Tavily API error', empty: 'Tavily search' }, pool, [{ entry, error }], { hint: ' HINT' })
  assert.equal(message, 'Tavily API error (HTTP 432): This request exceeds your plan\'s set usage limit. HINT')
})

test('rotationMessage names the pool state when several keys were tried', () => {
  const pool = new KeyPool(['tvly-aaaaaaaaaaaa', 'tvly-bbbbbbbbbbbb'], { quotaCooldownMs: 600000 })
  const first = pool.next()
  const second = pool.next()
  pool.reportFailure(first, KEY_FAILURE.QUOTA, 'HTTP 432: plan limit')
  pool.reportFailure(second, KEY_FAILURE.RATE, 'HTTP 429: slow down')
  const message = rotationMessage(
    { failure: 'Tavily API error', empty: 'Tavily search' },
    pool,
    [
      { entry: first, error: Object.assign(new Error('plan limit'), { status: 432, kind: KEY_FAILURE.QUOTA }) },
      { entry: second, error: Object.assign(new Error('slow down'), { status: 429, kind: KEY_FAILURE.RATE }) },
    ],
  )
  assert.match(message, /Tavily API error \(HTTP 429\) on #2 \(tvly-b…bbbb\): slow down \(tried 2 keys\)/)
  assert.match(message, /0\/2 keys ready/)
  assert.match(message, /next key in/)
})

test('rotationMessage explains a pool with nothing usable before any attempt', () => {
  const pool = new KeyPool(['tvly-aaaaaaaaaaaa', 'tvly-bbbbbbbbbbbb'])
  pool.reportFailure(pool.next(), KEY_FAILURE.INVALID, 'HTTP 401: nope')
  pool.reportFailure(pool.next(), KEY_FAILURE.QUOTA, 'HTTP 432: plan limit')
  const message = rotationMessage({ failure: 'Tavily API error', empty: 'Tavily search' }, pool, [], { hint: '' })
  assert.match(message, /Tavily search has no usable API key \(0\/2 keys ready, 1 cooling, 1 rejected\)/)
  assert.match(message, /next key available in/)
  assert.match(message, /#1 \(tvly-a…aaaa\) rejected \(invalid key\)/)
})
