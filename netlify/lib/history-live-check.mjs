// Live check of the history function (read-only, public RPCs):
//   node netlify/lib/history-live-check.mjs [mainnet|testnet]
// Builds the history with the real handler (in-memory store, requests
// repeated until it has caught up), reads the same range directly with the
// site's own log reader (src/onchain/rpc.ts), and compares the two: every
// Spawned / Trade / Ascended / SyncFailed / Resynced log, by
// (block, logIndex, txHash, topics, data). Exits 1 on any difference.
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { defineChain } from 'viem'
import { createHandler, TOPICS } from './history-core.mjs'
import { logReader, logSources } from '../../src/onchain/rpc.ts'

const name = process.argv[2] ?? 'mainnet'
const man = JSON.parse(readFileSync(new URL(`../../public/onchain/${name}.json`, import.meta.url)))

const mem = new Map()
let n = 0
const store = {
  async getWithMetadata(k) {
    const v = mem.get(k)
    return v ? { data: JSON.parse(v.data), etag: v.etag } : null
  },
  async get(k) {
    const v = mem.get(k)
    return v ? JSON.parse(v.data) : null
  },
  async setJSON(k, d) {
    mem.set(k, { data: JSON.stringify(d), etag: `e${++n}` })
    return { modified: true }
  },
}
let rpcCalls = 0
const counting = (u, i) => {
  if (JSON.parse(i.body).method === 'eth_getLogs') rpcCalls++
  return fetch(u, i)
}
let clock = Date.now()
const handler = createHandler({ stores: () => ({ history: store }), manifest: async () => man, fetchImpl: counting, now: () => clock })

let snap
let requests = 0
const t0 = Date.now()
for (;;) {
  const started = Date.now()
  const res = await handler(new Request(`http://local/api/history/${name}`, { headers: { 'accept-encoding': 'gzip' } }))
  requests++
  const buf = Buffer.from(await res.arrayBuffer())
  snap = JSON.parse(res.headers.get('content-encoding') === 'gzip' ? gunzipSync(buf) : buf)
  console.log(`request ${requests}: ${res.status} cursor ${snap.cursor} logs ${snap.logs.length} caughtUp ${snap.caughtUp} (${Date.now() - started} ms, ${buf.length} bytes on the wire)`)
  if (snap.caughtUp) break
  if (requests > 60) throw new Error('not caught up after 60 requests')
  clock += 10_000
}
console.log(`function: ${requests} requests, ${rpcCalls} eth_getLogs, ${Date.now() - t0} ms`)

const chain = defineChain({ id: man.chainId, name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [man.rpc] } } })
const reader = logReader(chain, logSources(man.chainId, man.rpc, false))
const t1 = Date.now()
const direct = await reader.getLogs(man.pad, BigInt(man.fromBlock), BigInt(snap.cursor))
console.log(`direct full read: ${direct.length} pad logs (all events) in ${Date.now() - t1} ms`)

const key = (l) => [l.blockNumber, l.logIndex, l.transactionHash, l.topics.join(','), l.data].join('|').toLowerCase()
const want = direct
  .filter((l) => TOPICS.includes(l.topics[0]?.toLowerCase()))
  .map((l) => key({ ...l, blockNumber: Number(l.blockNumber) }))
const got = snap.logs.map(([bn, li, , tx, , topics, data]) => key({ blockNumber: bn, logIndex: li, transactionHash: tx, topics, data }))
const digest = (xs) => createHash('sha256').update(xs.join('\n')).digest('hex').slice(0, 16)
const count = (rows, t) => rows.filter((r) => r.split('|')[3].startsWith(t)).length
const names = ['Spawned', 'Trade', 'Ascended', 'SyncFailed', 'Resynced']
for (let i = 0; i < TOPICS.length; i++)
  console.log(`${names[i].padEnd(10)} function ${count(got, TOPICS[i])}  direct ${count(want, TOPICS[i])}`)
console.log(`digest     function ${digest(got)}  direct ${digest(want)}`)
const same = got.length === want.length && got.every((g, i) => g === want[i])
console.log(same ? 'IDENTICAL' : 'DIFFERENT')
process.exit(same ? 0 : 1)
