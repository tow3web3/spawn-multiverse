// Hub event history — the logic behind netlify/functions/history.mjs and
// history-warm.mjs, kept free of the Netlify runtime so it is unit-tested
// with an in-memory store and a scripted RPC (history.test.mjs).
//
// The site sums holders, volume, the per-chain split and the trades tape
// from EVERY hub (SpawnPad) event since the manifest's `fromBlock`. Read
// from the chain by each browser, that is one eth_getLogs per 50,000 blocks
// (~9 a day of history on Base's 0.2 s blocks). This keeps that history once,
// in Netlify Blobs, and serves it: a browser then reads only the last
// minutes (cursor → head) itself.
//
//   GET /api/history/<net>[?since=<block>]
//     net:   mainnet | testnet — the site's own manifest /onchain/<net>.json
//            says which pad, chain and first block (nothing else is taken
//            from the request)
//     since: optional; only logs at or after it are returned. Clamped to
//            [fromBlock, cursor + 1]; anything unparsable means fromBlock.
//   → { v, net, chainId, pad, fromBlock, since, cursor, caughtUp, topics,
//       logs: [[block, logIndex, txIndex, txHash, blockHash, topics, data]] }
//     Every pad log in [since, cursor] whose topic0 is in `topics`, in
//     block order. `cursor` only ever covers blocks the chain calls `safe`
//     (posted to L1) and at least 10 below the head, so a stored log is
//     never one a reorg takes back.
//
// Each request extends the stored history from its cursor towards the safe
// head with bounded work (MAX_CALLS calls, TIME_BUDGET_MS), so it never runs
// into the function timeout: a history that is far behind is served as far
// as it goes, and the next request (or the scheduled warm-up) continues.
import { gzipSync } from 'node:zlib'

export const VERSION = 1

/** The pad events the site's tape reads (OnchainProvider, poll step 2) —
 * Spawned, Trade, Ascended, SyncFailed, Resynced. The browser checks this
 * list against its own and reads the chain itself if one is missing. */
export const TOPICS = [
  '0x5d9e0fff3c2436b920557fdd7b7c95af7d677e5c5df5c7c9ab4649ea6c55415e', // Spawned(address,bytes32,uint32,string,string,string)
  '0x3bd05cfd1ff4d1cb923f310e976237c26a1adf887972e406271f7f9556243286', // Trade(address,uint32,bytes32,bool,uint256,uint256,uint256,uint64)
  '0xdb54dbec3a4b467bb718d6c1b4e99d5c781e0335e0f474d648f0131a439b4176', // Ascended(address,uint256,uint64)
  '0x1952222d0ce21ec1aa7947bac618be7a284751311e14c6c08b85406ae5b9a2e4', // SyncFailed(address,uint32)
  '0x9f75c2c3e9675de7be5ffbb8ffbcb64a66d9818b8ea4cb5b8153d4f4f970ceff', // Resynced(address,uint32)
]

/** Which hub chain each network's manifest may name, and where its logs and
 * head are read. Same endpoints and limits as src/onchain/rpc.ts
 * (LOG_SOURCES), probed 2026-11-27: publicnode serves 50,000-block ranges on
 * Base and Base Sepolia; the others are narrower fallbacks. mainnet.base.org
 * refuses eth_getLogs (429) but answers block reads. */
export const NETS = {
  mainnet: {
    chainId: 8453,
    logs: [
      { url: 'https://base-rpc.publicnode.com', span: 49_999 },
      { url: 'https://base.gateway.tenderly.co', span: 999 },
      { url: 'https://base.drpc.org', span: 99 },
    ],
    heads: ['https://base-rpc.publicnode.com', 'https://base.gateway.tenderly.co', 'https://mainnet.base.org'],
  },
  testnet: {
    chainId: 84532,
    logs: [
      { url: 'https://base-sepolia-rpc.publicnode.com', span: 49_999 },
      { url: 'https://sepolia.base.org', span: 199 },
    ],
    heads: ['https://base-sepolia-rpc.publicnode.com', 'https://sepolia.base.org'],
  },
}

/** Blocks kept below the head even when `safe` is closer (it never is on
 * Base: `safe` trails by ~1 minute). */
export const HEAD_MARGIN = 10
/** eth_getLogs calls one request may make, and parallel calls per wave. */
export const MAX_CALLS = 24
export const WAVE = 4
/** No new wave starts after TIME_BUDGET_MS into a request, and no call
 * runs past HARD_STOP_MS (a call is cut short to fit; a fallback is not
 * started). Both stay well under Netlify's 10 s function limit. */
export const TIME_BUDGET_MS = 4_000
export const HARD_STOP_MS = 7_000
export const CALL_TIMEOUT_MS = 5_000
/** Head reads are quick; a node that is slow at them is skipped. */
export const HEAD_TIMEOUT_MS = 2_500
/** A history extended this recently is served as is (a burst of requests
 * that miss the CDN does not each pay the RPC). */
export const MIN_EXTEND_MS = 3_000

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/
const HASH_RE = /^0x[0-9a-fA-F]{64}$/
const DATA_RE = /^0x(?:[0-9a-fA-F]{2})*$/

const hex = (n) => '0x' + n.toString(16)
const num = (h) => {
  if (typeof h !== 'string' || !/^0x[0-9a-fA-F]+$/.test(h)) throw new Error(`bad quantity ${h}`)
  const n = Number.parseInt(h, 16)
  if (!Number.isSafeInteger(n)) throw new Error(`quantity out of range ${h}`)
  return n
}

/** One JSON-RPC call over fetch; throws on a transport or RPC error. */
export async function rpcCall(fetchImpl, url, method, params, timeoutMs = CALL_TIMEOUT_MS) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`${url} ${method}: HTTP ${res.status}`)
  const body = await res.json()
  if (body?.error) throw new Error(`${url} ${method}: ${body.error.message ?? JSON.stringify(body.error)}`)
  if (!('result' in (body ?? {}))) throw new Error(`${url} ${method}: no result`)
  return body.result
}

/** The highest block the history may cover: min(safe, head − HEAD_MARGIN),
 * from the first endpoint that answers both. Null when none does — the
 * history then does not grow this time (it never guesses). */
export async function safeTarget(fetchImpl, net) {
  for (const url of net.heads) {
    try {
      const [head, safe] = await Promise.all([
        rpcCall(fetchImpl, url, 'eth_blockNumber', [], HEAD_TIMEOUT_MS),
        rpcCall(fetchImpl, url, 'eth_getBlockByNumber', ['safe', false], HEAD_TIMEOUT_MS),
      ])
      const h = num(head)
      const s = num(safe?.number)
      return Math.min(s, h - HEAD_MARGIN)
    } catch {
      /* next endpoint */
    }
  }
  return null
}

/** A log as the RPC returned it → the compact row, after checking it is
 * really one of the pad's logs in the range asked for. */
export function compact(log, pad, from, to) {
  if (!log || typeof log !== 'object') throw new Error('bad log')
  if (typeof log.address !== 'string' || log.address.toLowerCase() !== pad) throw new Error('log from another address')
  if (log.removed === true) throw new Error('removed log')
  const bn = num(log.blockNumber)
  if (bn < from || bn > to) throw new Error(`log at ${bn} outside ${from}–${to}`)
  const topics = log.topics
  if (!Array.isArray(topics) || topics.length < 1 || topics.length > 4 || !topics.every((t) => HASH_RE.test(t)))
    throw new Error('bad topics')
  if (!TOPICS.includes(topics[0].toLowerCase())) throw new Error('unasked topic')
  if (!HASH_RE.test(log.transactionHash) || !HASH_RE.test(log.blockHash) || !DATA_RE.test(log.data))
    throw new Error('bad log fields')
  return [
    bn,
    num(log.logIndex),
    num(log.transactionIndex),
    log.transactionHash.toLowerCase(),
    log.blockHash.toLowerCase(),
    topics.map((t) => t.toLowerCase()),
    log.data.toLowerCase(),
  ]
}

const order = (a, b) => a[0] - b[0] || a[1] - b[1]

/**
 * Reads the pad's logs in [from, to] chunk by chunk from `net.logs`, at most
 * `budget.calls` calls, no new wave after `budget.deadline` and no call
 * past `budget.hard`. A chunk the
 * first endpoint refuses is read from the next one, cut to its span.
 * Returns the logs of the longest prefix of the range read completely, and
 * the last block of that prefix (from − 1 when nothing was read).
 */
export async function readPrefix({ fetchImpl, net, pad, from, to, budget, now }) {
  const first = net.logs[0]
  const chunks = []
  for (let b = from; b <= to; b += first.span + 1) chunks.push([b, Math.min(to, b + first.span)])

  const readChunk = async (f, t, i) => {
    const node = net.logs[i]
    const parts = []
    for (let b = f; b <= t; b += node.span + 1) parts.push([b, Math.min(t, b + node.span)])
    if (parts.length > budget.calls) throw new Error('out of calls')
    budget.calls -= parts.length
    const out = []
    try {
      for (const [pf, pt] of parts) {
        const left = budget.hard - now()
        if (left < 300) throw new Error('out of calls (time)')
        const logs = await rpcCall(
          fetchImpl,
          node.url,
          'eth_getLogs',
          [{ address: pad, fromBlock: hex(pf), toBlock: hex(pt), topics: [TOPICS] }],
          Math.min(CALL_TIMEOUT_MS, left),
        )
        if (!Array.isArray(logs)) throw new Error('logs not an array')
        for (const l of logs) out.push(compact(l, pad, pf, pt))
      }
    } catch (e) {
      if (i + 1 >= net.logs.length || /out of calls/.test(String(e?.message))) throw e
      return readChunk(f, t, i + 1)
    }
    return out
  }

  const logs = []
  let cursor = from - 1
  for (let w = 0; w < chunks.length; w += WAVE) {
    if (now() > budget.deadline || budget.calls <= 0) break
    const wave = chunks.slice(w, w + WAVE)
    const got = await Promise.allSettled(wave.map(([f, t]) => readChunk(f, t, 0)))
    let broken = false
    for (let k = 0; k < wave.length; k++) {
      if (got[k].status !== 'fulfilled') {
        broken = true
        break
      }
      logs.push(...got[k].value)
      cursor = wave[k][1]
    }
    if (broken) break
  }
  logs.sort(order)
  return { logs, cursor }
}

/** The network's manifest, checked: its hub must be the chain this
 * network's endpoints serve, its pad an address, its first block a number. */
export function checkManifest(name, m) {
  const net = NETS[name]
  if (!net || !m || typeof m !== 'object') return null
  if (m.chainId !== net.chainId) return null
  if (typeof m.pad !== 'string' || !ADDR_RE.test(m.pad)) return null
  const fromBlock = m.fromBlock ?? 0
  if (!Number.isSafeInteger(fromBlock) || fromBlock < 0) return null
  return { chainId: m.chainId, pad: m.pad.toLowerCase(), fromBlock }
}

const stateKey = (name, id) => `${name}/${id.chainId}/${id.pad}/${id.fromBlock}`

/** A stored history is used only if it is for exactly this pad, chain and
 * first block, with this topic list, and is internally ordered. */
function usable(state, id) {
  if (!state || state.v !== VERSION) return false
  if (state.chainId !== id.chainId || state.pad !== id.pad || state.fromBlock !== id.fromBlock) return false
  if (!Array.isArray(state.topics) || state.topics.join() !== TOPICS.join()) return false
  if (!Number.isSafeInteger(state.cursor) || state.cursor < id.fromBlock - 1) return false
  return Array.isArray(state.logs)
}

/**
 * Loads the network's history, extends it (bounded) and saves it when it
 * grew. Never throws on an RPC failure: the history then stays where it was.
 * `force` skips the MIN_EXTEND_MS pause (the scheduled warm-up).
 */
export async function refresh({ store, fetchImpl, name, id, now = Date.now, force = false }) {
  const t0 = now()
  const key = stateKey(name, id)
  const got = await store.getWithMetadata(key, { type: 'json' })
  const etag = got?.etag
  let state = usable(got?.data, id)
    ? got.data
    : { v: VERSION, chainId: id.chainId, pad: id.pad, fromBlock: id.fromBlock, topics: TOPICS, cursor: id.fromBlock - 1, logs: [], extendedAt: 0, target: null }

  if (!force && now() - (state.extendedAt ?? 0) < MIN_EXTEND_MS) return { state, caughtUp: state.cursor >= (state.target ?? Infinity) }

  const net = NETS[name]
  const target = await safeTarget(fetchImpl, net)
  if (target === null || target <= state.cursor) {
    return { state, caughtUp: target !== null }
  }
  const budget = { calls: MAX_CALLS, deadline: t0 + TIME_BUDGET_MS, hard: t0 + HARD_STOP_MS }
  let read
  try {
    read = await readPrefix({ fetchImpl, net, pad: id.pad, from: state.cursor + 1, to: target, budget, now })
  } catch {
    return { state, caughtUp: false }
  }
  if (read.cursor <= state.cursor) return { state, caughtUp: false }

  const next = {
    ...state,
    cursor: read.cursor,
    logs: state.logs.concat(read.logs),
    extendedAt: now(),
    target,
  }
  // only over the version this request started from: a concurrent request
  // that got further first is not rolled back
  const write = await store
    .setJSON(key, next, etag ? { onlyIfMatch: etag } : { onlyIfNew: true })
    .catch(() => ({ modified: false }))
  if (write?.modified === false) {
    const theirs = await store.get(key, { type: 'json' }).catch(() => null)
    if (usable(theirs, id) && theirs.cursor >= next.cursor) state = theirs
    else state = next
  } else state = next
  return { state, caughtUp: state.cursor >= target }
}

/** The first index of `logs` (block-ordered) at or after block `since`. */
export function firstAt(logs, since) {
  let lo = 0
  let hi = logs.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (logs[mid][0] < since) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** `since` as asked, clamped to [fromBlock, cursor + 1]. */
export function clampSince(raw, fromBlock, cursor) {
  const s = typeof raw === 'string' && /^\d{1,16}$/.test(raw) ? Number(raw) : fromBlock
  return Math.max(fromBlock, Math.min(s, cursor + 1))
}

const json = (body, status, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/**
 * The request handler. `deps`:
 *  - stores(): { history } — a Blobs-shaped store (strong consistency)
 *  - manifest(name, req): the site's /onchain/<name>.json, parsed
 *  - fetchImpl: fetch, for the RPC
 *  - now: clock
 */
export function createHandler({ stores, manifest, fetchImpl = fetch, now = Date.now }) {
  return async (req) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json({ error: 'GET only' }, 405, { allow: 'GET, HEAD' })
    const url = new URL(req.url)
    const name = url.pathname.split('/').filter(Boolean).pop()
    if (!Object.hasOwn(NETS, name)) return json({ error: 'unknown network' }, 404)

    let id
    try {
      id = checkManifest(name, await manifest(name, req))
    } catch {
      id = null
    }
    if (!id) return json({ error: 'manifest unavailable' }, 502, { 'cache-control': 'no-store' })

    let out
    try {
      out = await refresh({ store: stores().history, fetchImpl, name, id, now })
    } catch {
      return json({ error: 'history unavailable' }, 503, { 'cache-control': 'no-store' })
    }
    const { state, caughtUp } = out
    const since = clampSince(url.searchParams.get('since'), id.fromBlock, state.cursor)
    const body = JSON.stringify({
      v: VERSION,
      net: name,
      chainId: state.chainId,
      pad: state.pad,
      fromBlock: state.fromBlock,
      since,
      cursor: state.cursor,
      caughtUp,
      topics: state.topics,
      logs: state.logs.slice(firstAt(state.logs, since)),
    })
    const headers = {
      'content-type': 'application/json',
      // browsers always revalidate; the CDN keeps a copy 15 s and serves it
      // stale while one request extends the history in the background. A
      // history still catching up is cached briefly, so it keeps growing.
      'cache-control': 'public, max-age=0, must-revalidate',
      'netlify-cdn-cache-control': caughtUp
        ? 'public, s-maxage=15, stale-while-revalidate=60'
        : 'public, s-maxage=2',
      vary: 'Accept-Encoding',
    }
    const gz = /\bgzip\b/.test(req.headers.get('accept-encoding') ?? '') && body.length > 1024
    if (req.method === 'HEAD') return new Response(null, { status: 200, headers })
    if (!gz) return new Response(body, { status: 200, headers })
    return new Response(gzipSync(body), { status: 200, headers: { ...headers, 'content-encoding': 'gzip' } })
  }
}

/** The scheduled warm-up: extends every network's history once. */
export async function warm({ store, manifest, fetchImpl = fetch, now = Date.now }) {
  const out = {}
  for (const name of Object.keys(NETS)) {
    try {
      const id = checkManifest(name, await manifest(name))
      if (!id) {
        out[name] = 'no manifest'
        continue
      }
      const { state, caughtUp } = await refresh({ store, fetchImpl, name, id, now, force: true })
      out[name] = { cursor: state.cursor, logs: state.logs.length, caughtUp }
    } catch (e) {
      out[name] = 'failed: ' + String(e?.message ?? e).slice(0, 80)
    }
  }
  return out
}
