// Unit tests for how the browser takes the hub history the site's function
// serves (run: `npm run test:units`). The tape is summed from it, so every
// way an answer can be wrong must make the provider read the chain instead.
import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeAbiParameters, encodeEventTopics, parseAbi, parseEventLogs } from 'viem'
import { HISTORY_TOPICS, SINCE_STEP, joinHistory, readSnapshot, sinceFor, toTapeLogs } from './history.ts'

const PAD = '0x205c13693DDf5A1b0acAa74205EC9B2Eea7A56D7'
const pad = PAD.toLowerCase()
const FROM = 57_941_365
const h32 = (n) => '0x' + n.toString(16).padStart(64, '0')
const row = (bn, li = 0, t = 1) => [bn, li, 0, h32(bn + li), h32(bn), [HISTORY_TOPICS[t], h32(9)], '0x']
const snap = (over = {}) => ({
  v: 1,
  net: 'mainnet',
  chainId: 8453,
  pad,
  fromBlock: FROM,
  since: FROM,
  cursor: FROM + 1000,
  caughtUp: true,
  topics: HISTORY_TOPICS,
  logs: [row(FROM + 1), row(FROM + 1, 2), row(FROM + 900)],
  ...over,
})
const want = (over = {}) => ({ chainId: 8453, pad: PAD, fromBlock: FROM, since: FROM, head: FROM + 2000, ...over })

test('a good answer is taken whole (pad compared case-insensitively)', () => {
  const p = readSnapshot(snap(), want())
  assert.equal(p.cursor, FROM + 1000)
  assert.equal(p.logs.length, 3)
  // cursor exactly at the head is fine; an empty history is fine
  assert.ok(readSnapshot(snap({ cursor: FROM + 2000 }), want()))
  assert.ok(readSnapshot(snap({ cursor: FROM - 1, logs: [] }), want()))
})

test('every inconsistency means: read the chain instead', () => {
  const bad = {
    'wrong pad': snap({ pad: '0x' + '1'.repeat(40) }),
    'wrong chain': snap({ chainId: 84532 }),
    'wrong first block': snap({ fromBlock: FROM + 1 }),
    'wrong version': snap({ v: 2 }),
    'cursor past the head': snap({ cursor: FROM + 2001 }),
    'cursor before since': snap({ cursor: FROM - 2, logs: [] }),
    'starts after what is needed': snap({ since: FROM + 5, logs: [] }),
    'starts before the first block': snap({ since: FROM - 1 }),
    'a topic missing': snap({ topics: HISTORY_TOPICS.slice(1) }),
    'log after the cursor': snap({ logs: [row(FROM + 1001)] }),
    'log before since': snap({ since: FROM, logs: [row(FROM - 1)] }),
    'unordered': snap({ logs: [row(FROM + 900), row(FROM + 1)] }),
    'duplicate': snap({ logs: [row(FROM + 1), row(FROM + 1)] }),
    'unknown event': snap({ logs: [[FROM + 1, 0, 0, h32(1), h32(1), [h32(77)], '0x']] }),
    'malformed data': snap({ logs: [[FROM + 1, 0, 0, h32(1), h32(1), [HISTORY_TOPICS[1]], '0xz']] }),
    'short row': snap({ logs: [[FROM + 1, 0, 0, h32(1)]] }),
    'float block': snap({ logs: [[FROM + 0.5, 0, 0, h32(1), h32(1), [HISTORY_TOPICS[1]], '0x']] }),
    'html page': '<!doctype html>',
    'nothing': null,
    'logs not a list': snap({ logs: {} }),
  }
  for (const [why, raw] of Object.entries(bad)) assert.equal(readSnapshot(raw, want()), null, why)
})

test('this browser\'s copy joins the function\'s newer answer', () => {
  const kept = readSnapshot(snap(), want())
  // function answered from a rounded-down since, so it repeats some of kept
  const fresh = readSnapshot(
    snap({ since: FROM, cursor: FROM + 1500, logs: [row(FROM + 900), row(FROM + 1200), row(FROM + 1500, 1)] }),
    want({ since: FROM + 1001 }),
  )
  const j = joinHistory(kept, fresh, FROM)
  assert.equal(j.since, FROM)
  assert.equal(j.cursor, FROM + 1500)
  assert.deepEqual(j.logs.map((l) => l[0]), [FROM + 1, FROM + 1, FROM + 900, FROM + 1200, FROM + 1500])
  // function behind the copy (its store was reset): keep the copy
  const behind = readSnapshot(snap({ cursor: FROM + 400, logs: [row(FROM + 1)] }), want())
  assert.equal(joinHistory(kept, behind, FROM), kept)
  // function down: the copy alone; no copy: the function alone
  assert.equal(joinHistory(kept, null, FROM), kept)
  assert.equal(joinHistory(null, fresh, FROM), fresh)
  assert.equal(joinHistory(null, null, FROM), null)
  // a gap between the copy and the answer: not joined; the answer alone
  // only if it starts at the first block
  const gap = { since: FROM + 1100, cursor: FROM + 1500, logs: [] }
  assert.equal(joinHistory(kept, gap, FROM), kept)
  // an answer that does not start at the first block is never used alone
  assert.equal(joinHistory(null, gap, FROM), null)
})

test('since asked of the function: rounded down for the CDN, never before the first block', () => {
  assert.equal(sinceFor(null, FROM), FROM)
  const kept = { since: FROM, cursor: 58_700_123, logs: [] }
  assert.equal(sinceFor(kept, FROM), 58_500_000)
  assert.equal(58_500_000 % SINCE_STEP, 0)
  assert.equal(sinceFor({ since: FROM, cursor: FROM + 10, logs: [] }, FROM), FROM)
})

test('the rows decode as the tape\'s own events', () => {
  const abi = parseAbi([
    'event Trade(address indexed token, uint32 indexed chain, bytes32 indexed trader, bool isBuy, uint256 usd, uint256 tokens, uint256 priceAfter, uint64 ts)',
  ])
  const token = '0x00000000000000000000000000000000000000aa'
  const topics = encodeEventTopics({ abi, eventName: 'Trade', args: { token, chain: 1, trader: h32(5) } })
  const data = encodeAbiParameters(
    [{ type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint64' }],
    [true, 20n * 10n ** 18n, 5n, 6n, 1_795_000_000n],
  )
  const p = readSnapshot(snap({ logs: [[FROM + 7, 3, 1, h32(70), h32(7), topics, data]] }), want())
  const logs = toTapeLogs(p, PAD)
  assert.equal(logs[0].blockNumber, BigInt(FROM + 7))
  assert.equal(logs[0].address, pad)
  const [ev] = parseEventLogs({ abi, logs })
  assert.equal(ev.eventName, 'Trade')
  assert.equal(ev.args.usd, 20n * 10n ** 18n)
  assert.equal(ev.logIndex, 3)
})
