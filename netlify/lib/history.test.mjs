// node --test netlify/lib/  — the hub history function (history-core.mjs)
// against an in-memory Blobs store and a simulated chain behind fetch.
import test from 'node:test'
import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'
import { toEventSelector } from 'viem'
import {
  HEAD_MARGIN,
  MAX_CALLS,
  NETS,
  TOPICS,
  clampSince,
  createHandler,
  firstAt,
  refresh,
  warm,
} from './history-core.mjs'
import { HISTORY_TOPICS } from '../../src/lib/history.ts'

const PAD = '0x205c13693ddf5a1b0acaa74205ec9b2eea7a56d7'
const OTHER = '0x1111111111111111111111111111111111111111'
const FROM = 1_000_000
const SITE = 'https://spawn.example'
const h32 = (n) => '0x' + n.toString(16).padStart(64, '0')
const hex = (n) => '0x' + n.toString(16)

/** A Blobs-shaped store kept in memory, with etags. */
function memStore() {
  const m = new Map()
  let n = 0
  const calls = { set: 0 }
  return {
    m,
    calls,
    async get(key, opts) {
      const v = m.get(key)
      if (!v) return null
      return opts?.type === 'json' ? JSON.parse(v.data) : v.data
    },
    async getWithMetadata(key, opts) {
      const v = m.get(key)
      if (!v) return null
      return { data: opts?.type === 'json' ? JSON.parse(v.data) : v.data, etag: v.etag, metadata: {} }
    },
    async setJSON(key, data, opts = {}) {
      const cur = m.get(key)
      if (opts.onlyIfNew && cur) return { modified: false }
      if (opts.onlyIfMatch && cur?.etag !== opts.onlyIfMatch) return { modified: false }
      calls.set++
      const etag = `e${++n}`
      m.set(key, { data: JSON.stringify(data), etag })
      return { modified: true, etag }
    },
  }
}

/**
 * A chain: logs at given blocks (topic index into TOPICS), a head, a safe
 * head; each endpoint URL can be made to fail or to cap its span.
 */
function chain({ head = FROM + 300_000, safe = head - 400, logs = [], broken = new Set(), caps = {} } = {}) {
  const st = { head, safe, calls: [], broken, caps }
  const all = logs.map(([bn, t = 1, address = PAD], i) => ({
    address,
    blockNumber: hex(bn),
    logIndex: hex(i % 3),
    transactionIndex: hex(0),
    transactionHash: h32(bn * 10 + i),
    blockHash: h32(bn),
    topics: [TOPICS[t], h32(7)],
    data: '0x' + 'ab'.repeat(32),
    removed: false,
  }))
  st.fetch = async (url, init) => {
    const { method, params } = JSON.parse(init.body)
    st.calls.push({ url, method, params })
    const reply = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
    if (st.broken.has(url)) return new Response('busy', { status: 429 })
    if (method === 'eth_blockNumber') return reply(hex(st.head))
    if (method === 'eth_getBlockByNumber') return reply({ number: hex(st.safe) })
    if (method === 'eth_getLogs') {
      const q = params[0]
      const f = Number(q.fromBlock)
      const t = Number(q.toBlock)
      const cap = st.caps[url] ?? Infinity
      if (t - f > cap) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'block range too wide' } }))
      if (t > st.head) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'beyond current head' } }))
      return reply(
        all.filter((l) => {
          const b = Number(l.blockNumber)
          return b >= f && b <= t && l.address === q.address && q.topics[0].includes(l.topics[0])
        }),
      )
    }
    throw new Error('unexpected ' + method)
  }
  return st
}

const manifest = (over = {}) => ({ chainId: 8453, pad: PAD, fromBlock: FROM, ...over })
const ID = { chainId: 8453, pad: PAD, fromBlock: FROM }

function world({ chainOpts, man = manifest(), clock = { t: 1_800_000_000_000 } } = {}) {
  const store = memStore()
  const c = chain(chainOpts)
  const handler = createHandler({
    stores: () => ({ history: store }),
    manifest: async () => man,
    fetchImpl: c.fetch,
    now: () => clock.t,
  })
  const get = async (path = '/api/history/mainnet', headers = {}) => {
    const res = await handler(new Request(SITE + path, { headers }))
    return res
  }
  const body = async (res) => {
    const buf = Buffer.from(await res.arrayBuffer())
    return JSON.parse(res.headers.get('content-encoding') === 'gzip' ? gunzipSync(buf) : buf)
  }
  return { store, c, handler, get, body, clock }
}

test('topic list is the five tape events, and matches the browser', () => {
  const sigs = [
    'Spawned(address,bytes32,uint32,string,string,string)',
    'Trade(address,uint32,bytes32,bool,uint256,uint256,uint256,uint64)',
    'Ascended(address,uint256,uint64)',
    'SyncFailed(address,uint32)',
    'Resynced(address,uint32)',
  ]
  assert.deepEqual(TOPICS, sigs.map((s) => toEventSelector(s)))
  assert.deepEqual([...HISTORY_TOPICS], TOPICS)
})

test('builds the history over several requests, never past min(safe, head − 10)', async () => {
  const logs = [[FROM, 0], [FROM + 5, 1], [FROM + 400_000, 1], [FROM + 1_299_000, 2], [FROM + 1_299_993, 1]]
  const w = world({ chainOpts: { head: FROM + 1_300_000, safe: FROM + 1_299_995, logs } })
  let r = await w.body(await w.get())
  // 24 calls of 50,000 blocks
  assert.equal(r.cursor, FROM + MAX_CALLS * 50_000 - 1)
  assert.equal(r.caughtUp, false)
  assert.equal(r.logs.length, 3)
  w.clock.t += 10_000
  r = await w.body(await w.get())
  const target = Math.min(FROM + 1_299_995, FROM + 1_300_000 - HEAD_MARGIN)
  assert.equal(r.cursor, target)
  assert.equal(r.caughtUp, true)
  assert.deepEqual(r.logs.map((l) => l[0]), [FROM, FROM + 5, FROM + 400_000, FROM + 1_299_000])
  // the log at FROM + 1_299_993 is above head − 10: not yet
  assert.equal(r.since, FROM)
  assert.equal(r.pad, PAD)
  assert.deepEqual(r.topics, TOPICS)
  const logCalls = w.c.calls.filter((c) => c.method === 'eth_getLogs')
  assert.ok(logCalls.every((c) => c.params[0].address === PAD && c.params[0].topics[0].length === 5))
  // head moves on: the next request extends from its cursor only
  w.c.head += 1000
  w.c.safe += 1000
  w.clock.t += 10_000
  const before = w.c.calls.length
  r = await w.body(await w.get())
  assert.equal(r.logs.at(-1)[0], FROM + 1_299_993)
  const extra = w.c.calls.slice(before).filter((c) => c.method === 'eth_getLogs')
  assert.equal(extra.length, 1)
  assert.equal(Number(extra[0].params[0].fromBlock), target + 1)
})

test('a request soon after an extension serves the stored history without RPC', async () => {
  const w = world({ chainOpts: { head: FROM + 1000, logs: [[FROM + 1, 1]] } })
  await w.get()
  const n = w.c.calls.length
  w.clock.t += 1000
  const r = await w.body(await w.get())
  assert.equal(w.c.calls.length, n)
  assert.equal(r.logs.length, 1)
})

test('since is clamped to [fromBlock, cursor + 1] and filters the logs', async () => {
  const w = world({ chainOpts: { head: FROM + 10_000, safe: FROM + 9_000, logs: [[FROM + 1], [FROM + 500], [FROM + 8_000]] } })
  let r = await w.body(await w.get('/api/history/mainnet?since=' + (FROM + 500)))
  assert.equal(r.since, FROM + 500)
  assert.deepEqual(r.logs.map((l) => l[0]), [FROM + 500, FROM + 8_000])
  r = await w.body(await w.get('/api/history/mainnet?since=5'))
  assert.equal(r.since, FROM)
  r = await w.body(await w.get('/api/history/mainnet?since=999999999999'))
  assert.equal(r.since, r.cursor + 1)
  assert.equal(r.logs.length, 0)
  r = await w.body(await w.get('/api/history/mainnet?since=-3'))
  assert.equal(r.since, FROM)
  assert.equal(clampSince('0x10', 5, 100), 5)
  assert.equal(firstAt([[1], [3], [3], [9]], 3), 1)
})

test('a failing first endpoint falls back to the next for a narrow chunk; a wide one waits', async () => {
  // tail only: 1,500 blocks past the cursor → tenderly in 2 calls
  const w = world({
    chainOpts: {
      head: FROM + 1_510,
      safe: FROM + 1_500,
      logs: [[FROM + 700]],
      broken: new Set(['https://base-rpc.publicnode.com']),
      caps: { 'https://base.gateway.tenderly.co': 999 },
    },
  })
  let r = await w.body(await w.get())
  assert.equal(r.cursor, FROM + 1_500)
  assert.equal(r.logs.length, 1)
  // a far-behind history with the first endpoint down does not flood the
  // narrow one: it stays where it is (correct, just behind)
  const v = world({
    chainOpts: { head: FROM + 400_000, broken: new Set(['https://base-rpc.publicnode.com']) },
  })
  r = await v.body(await v.get())
  assert.equal(r.cursor, FROM - 1)
  assert.equal(r.caughtUp, false)
  assert.ok(v.c.calls.filter((c) => c.method === 'eth_getLogs').length <= MAX_CALLS + 4)
})

test('a chunk that fails mid-range keeps only the contiguous prefix', async () => {
  const w = world({ chainOpts: { head: FROM + 200_000, logs: [[FROM + 10], [FROM + 120_000]] } })
  const real = w.c.fetch
  // the third chunk fails on every endpoint
  w.c.fetch = async (url, init) => {
    const { method, params } = JSON.parse(init.body)
    if (method === 'eth_getLogs' && Number(params[0].fromBlock) >= FROM + 100_000 && Number(params[0].fromBlock) < FROM + 150_000)
      return new Response('down', { status: 503 })
    return real(url, init)
  }
  const handler = createHandler({ stores: () => ({ history: w.store }), manifest: async () => manifest(), fetchImpl: (u, i) => w.c.fetch(u, i), now: () => w.clock.t })
  const r = await w.body(await handler(new Request(SITE + '/api/history/mainnet')))
  assert.equal(r.cursor, FROM + 99_999)
  assert.deepEqual(r.logs.map((l) => l[0]), [FROM + 10])
})

test('no safe head, no growth; RPC errors never lose the stored history', async () => {
  const w = world({ chainOpts: { head: FROM + 1000, logs: [[FROM + 3]] } })
  await w.get()
  for (const u of NETS.mainnet.heads) w.c.broken.add(u)
  for (const s of NETS.mainnet.logs) w.c.broken.add(s.url)
  w.c.head += 5000
  w.c.safe += 5000
  w.clock.t += 10_000
  const r = await w.body(await w.get())
  assert.equal(r.logs.length, 1)
  assert.equal(r.cursor, FROM + 1000 - 400)
})

test('logs from another address or out of range are refused, not stored', async () => {
  const w = world({ chainOpts: { head: FROM + 1000, logs: [[FROM + 3]] } })
  const real = w.c.fetch
  w.c.fetch = async (url, init) => {
    const { method } = JSON.parse(init.body)
    if (method !== 'eth_getLogs') return real(url, init)
    const res = await real(url, init)
    const body = await res.json()
    body.result.push({ ...body.result[0], address: OTHER })
    return new Response(JSON.stringify(body))
  }
  const handler = createHandler({ stores: () => ({ history: w.store }), manifest: async () => manifest(), fetchImpl: (u, i) => w.c.fetch(u, i), now: () => w.clock.t })
  const r = await w.body(await handler(new Request(SITE + '/api/history/mainnet')))
  assert.equal(r.cursor, FROM - 1)
  assert.equal(r.logs.length, 0)
})

test('a new pad or first block starts a new history; a bad manifest is a 502', async () => {
  const w = world({ chainOpts: { head: FROM + 1000, logs: [[FROM + 3]] } })
  await w.get()
  const other = createHandler({
    stores: () => ({ history: w.store }),
    manifest: async () => manifest({ pad: OTHER }),
    fetchImpl: w.c.fetch,
    now: () => w.clock.t,
  })
  const r = await w.body(await other(new Request(SITE + '/api/history/mainnet')))
  assert.equal(r.pad, OTHER)
  assert.equal(r.logs.length, 0)
  for (const bad of [manifest({ chainId: 1 }), manifest({ pad: 'nope' }), manifest({ fromBlock: -1 }), null]) {
    const h = createHandler({ stores: () => ({ history: w.store }), manifest: async () => bad, fetchImpl: w.c.fetch })
    assert.equal((await h(new Request(SITE + '/api/history/mainnet'))).status, 502)
  }
  // testnet must name Base Sepolia
  assert.equal((await w.get('/api/history/testnet')).status, 502)
  assert.equal((await w.get('/api/history/devnet')).status, 404)
  assert.equal((await w.handler(new Request(SITE + '/api/history/mainnet', { method: 'POST', body: '{}' }))).status, 405)
})

test('concurrent writers: a slower request never rolls the cursor back', async () => {
  const w = world({ chainOpts: { head: FROM + 3_000_000, logs: [[FROM + 3]] } })
  const key = `mainnet/8453/${PAD}/${FROM}`
  // request A reads the empty store; meanwhile B writes a further history
  const ahead = { v: 1, ...ID, topics: TOPICS, cursor: FROM + 2_000_000, logs: [[FROM + 3, 0, 0, h32(1), h32(2), [TOPICS[1]], '0x']], extendedAt: 0, target: FROM + 2_000_000 }
  const slow = { ...w.store, getWithMetadata: async () => null }
  await w.store.setJSON(key, ahead)
  const out = await refresh({ store: slow, fetchImpl: w.c.fetch, name: 'mainnet', id: ID, now: () => w.clock.t })
  assert.equal(out.state.cursor, FROM + 2_000_000)
  assert.equal(JSON.parse(w.store.m.get(key).data).cursor, FROM + 2_000_000)
})

test('compact, cached and compressed', async () => {
  const many = Array.from({ length: 40 }, (_, i) => [FROM + i * 10])
  const w = world({ chainOpts: { head: FROM + 1000, logs: many } })
  const res = await w.get('/api/history/mainnet', { 'accept-encoding': 'gzip, br' })
  assert.equal(res.headers.get('content-encoding'), 'gzip')
  assert.match(res.headers.get('netlify-cdn-cache-control'), /s-maxage=15/)
  assert.match(res.headers.get('cache-control'), /max-age=0/)
  const r = await w.body(res)
  assert.equal(r.logs.length, 40)
  assert.equal(r.logs[0].length, 7)
})

test('the scheduled warm-up extends both networks it has a manifest for', async () => {
  const store = memStore()
  const c = chain({ head: FROM + 5000, logs: [[FROM + 9]] })
  const out = await warm({
    store,
    manifest: async (name) => (name === 'mainnet' ? manifest() : { chainId: 84532, pad: OTHER, fromBlock: FROM }),
    fetchImpl: c.fetch,
  })
  assert.equal(out.mainnet.logs, 1)
  assert.equal(out.testnet.logs, 0)
  assert.equal(store.m.size, 2)
})
