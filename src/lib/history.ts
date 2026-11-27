/**
 * The hub event history served by netlify/functions/history.mjs, as the
 * browser takes it: checked, merged with what this browser kept from an
 * earlier visit, turned back into the logs the provider's tape reads.
 *
 * The tape (holders, volume, the per-chain split, trades) is summed from
 * every pad event since the manifest's `fromBlock`, so a cached history is
 * used only when every check passes; otherwise the provider reads the chain
 * in full, as it did before the cache existed. Pure and dependency-free:
 * unit-tested on bare node (src/lib/history.test.mjs).
 */

/** The pad events the tape reads (OnchainProvider, poll step 2): Spawned,
 * Trade, Ascended, SyncFailed, Resynced. An answer that does not cover all
 * of them is not used — the tape would miss events. */
export const HISTORY_TOPICS: readonly string[] = [
  '0x5d9e0fff3c2436b920557fdd7b7c95af7d677e5c5df5c7c9ab4649ea6c55415e',
  '0x3bd05cfd1ff4d1cb923f310e976237c26a1adf887972e406271f7f9556243286',
  '0xdb54dbec3a4b467bb718d6c1b4e99d5c781e0335e0f474d648f0131a439b4176',
  '0x1952222d0ce21ec1aa7947bac618be7a284751311e14c6c08b85406ae5b9a2e4',
  '0x9f75c2c3e9675de7be5ffbb8ffbcb64a66d9818b8ea4cb5b8153d4f4f970ceff',
]

/** [block, logIndex, txIndex, txHash, blockHash, topics, data] */
export type CompactLog = [number, number, number, string, string, string[], string]

/** A checked run of history: every tape log in [since, cursor]. */
export interface HistoryPiece {
  since: number
  cursor: number
  logs: CompactLog[]
}

export interface HistoryWant {
  chainId: number
  pad: string
  fromBlock: number
  /** The first block the answer must cover (it may start earlier). */
  since: number
  /** The hub's head as this browser reads it: a cursor past it is wrong. */
  head: number
}

/** The viem `Log` fields the tape's `parseEventLogs` reads. */
export interface TapeLog {
  address: `0x${string}`
  blockNumber: bigint
  logIndex: number
  transactionIndex: number
  transactionHash: `0x${string}`
  blockHash: `0x${string}`
  topics: [`0x${string}`, ...`0x${string}`[]]
  data: `0x${string}`
  removed: false
}

const HASH_RE = /^0x[0-9a-f]{64}$/
const DATA_RE = /^0x(?:[0-9a-f]{2})*$/
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

/** True when `row` is a well-formed tape log in [from, to]. */
function goodRow(row: unknown, from: number, to: number): row is CompactLog {
  if (!Array.isArray(row) || row.length !== 7) return false
  const [bn, li, ti, tx, bh, topics, data] = row
  if (!isInt(bn) || bn < from || bn > to || !isInt(li) || !isInt(ti)) return false
  if (typeof tx !== 'string' || !HASH_RE.test(tx) || typeof bh !== 'string' || !HASH_RE.test(bh)) return false
  if (typeof data !== 'string' || !DATA_RE.test(data)) return false
  if (!Array.isArray(topics) || topics.length < 1 || topics.length > 4) return false
  if (!topics.every((t) => typeof t === 'string' && HASH_RE.test(t))) return false
  return HISTORY_TOPICS.includes(topics[0])
}

/** Strictly increasing (block, logIndex): no duplicate, no reordering. */
function ordered(logs: CompactLog[]): boolean {
  for (let i = 1; i < logs.length; i++) {
    const [b0, l0] = logs[i - 1]
    const [b1, l1] = logs[i]
    if (b1 < b0 || (b1 === b0 && l1 <= l0)) return false
  }
  return true
}

/**
 * The function's answer, if it is one this browser can trust to be the
 * whole tape history of exactly this pad from `want.since` to its cursor;
 * else null. Checked: version, chain, pad, first block, the topic list,
 * the range (it must start at or before `want.since`, its cursor must not
 * be past the head), and every log's shape, range and order.
 */
export function readSnapshot(raw: unknown, want: HistoryWant): HistoryPiece | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.v !== 1) return null
  if (r.chainId !== want.chainId) return null
  if (typeof r.pad !== 'string' || r.pad.toLowerCase() !== want.pad.toLowerCase()) return null
  if (r.fromBlock !== want.fromBlock) return null
  if (!Array.isArray(r.topics) || !HISTORY_TOPICS.every((t) => (r.topics as unknown[]).includes(t))) return null
  const { since, cursor, logs } = r
  if (!isInt(since) || !isInt(cursor) || !Array.isArray(logs)) return null
  if (since < want.fromBlock || since > want.since) return null
  if (cursor < since - 1 || cursor > want.head) return null
  for (const row of logs) if (!goodRow(row, since, cursor)) return null
  if (!ordered(logs as CompactLog[])) return null
  return { since, cursor, logs: logs as CompactLog[] }
}

/**
 * `kept` (this browser's copy, from `fromBlock`) followed by `fresh` (the
 * function's answer from some block at or before kept's cursor + 1). The
 * result covers [fromBlock, max cursor]; null when the two do not join up
 * — then neither is used alone unless it starts at fromBlock.
 */
export function joinHistory(kept: HistoryPiece | null, fresh: HistoryPiece | null, fromBlock: number): HistoryPiece | null {
  const whole = (p: HistoryPiece | null) => (p && p.since === fromBlock ? p : null)
  if (!kept) return whole(fresh)
  if (kept.since !== fromBlock) return whole(fresh)
  if (!fresh) return kept
  if (fresh.since > kept.cursor + 1) return whole(fresh) ?? kept
  if (fresh.cursor <= kept.cursor) return kept
  const tail = fresh.logs.filter((l) => l[0] > kept.cursor)
  return { since: fromBlock, cursor: fresh.cursor, logs: kept.logs.concat(tail) }
}

/** Blocks the `since` asked of the function is rounded down to, so that
 * browsers with copies of different ages share one CDN entry (~28 h on
 * Base's 0.2 s blocks). */
export const SINCE_STEP = 500_000

/** What to ask the function for: everything after this browser's copy,
 * rounded down to SINCE_STEP (never before `fromBlock`). */
export function sinceFor(kept: HistoryPiece | null, fromBlock: number): number {
  if (!kept) return fromBlock
  const want = kept.cursor + 1
  return Math.max(fromBlock, want - (want % SINCE_STEP))
}

/** The pieces' rows as the logs `parseEventLogs` reads. */
export function toTapeLogs(piece: HistoryPiece, pad: string): TapeLog[] {
  const address = pad.toLowerCase() as `0x${string}`
  return piece.logs.map(([bn, li, ti, tx, bh, topics, data]) => ({
    address,
    blockNumber: BigInt(bn),
    logIndex: li,
    transactionIndex: ti,
    transactionHash: tx as `0x${string}`,
    blockHash: bh as `0x${string}`,
    topics: topics as TapeLog['topics'],
    data: data as `0x${string}`,
    removed: false,
  }))
}
