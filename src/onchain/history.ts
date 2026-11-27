import {
  HISTORY_TOPICS,
  joinHistory,
  readSnapshot,
  sinceFor,
  toTapeLogs,
  type HistoryPiece,
  type TapeLog,
} from '../lib/history'

/**
 * The hub's tape history up to some recent block, without reading it from
 * the chain: this browser's copy from an earlier visit, extended by the
 * site's history function (netlify/functions/history.mjs). The provider
 * then reads only (cursor, head] from the chain itself.
 *
 * Null — and the provider reads the whole history from the chain, as it
 * always did — when neither source gives a history that passes every check
 * in `readSnapshot` (wrong pad / chain / first block, a cursor past the
 * head, a malformed or unordered log, a missing event type), or when the
 * function is down, slow or not deployed (`vite dev` answers its path with
 * the page itself).
 */
export async function loadHistory(opts: {
  net: 'mainnet' | 'testnet'
  chainId: number
  pad: string
  fromBlock: bigint
  head: bigint
  timeoutMs?: number
}): Promise<{ cursor: bigint; logs: TapeLog[]; from: 'function' | 'browser' } | null> {
  const fromBlock = Number(opts.fromBlock)
  const head = Number(opts.head)
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(head)) return null
  const base = { chainId: opts.chainId, pad: opts.pad, fromBlock, head }
  const key = `${PREFIX}${opts.chainId}.${opts.pad.toLowerCase()}.${fromBlock}`

  let kept: HistoryPiece | null = null
  try {
    const raw = localStorage.getItem(key)
    if (raw) kept = readSnapshot(JSON.parse(raw), { ...base, since: fromBlock })
  } catch {
    kept = null
  }

  let fresh: HistoryPiece | null = null
  try {
    const since = sinceFor(kept, fromBlock)
    const url = `/api/history/${opts.net}${since > fromBlock ? `?since=${since}` : ''}`
    const res = await fetch(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 6_000) })
    if (res.ok && (res.headers.get('content-type') ?? '').includes('application/json'))
      fresh = readSnapshot(await res.json(), { ...base, since: kept ? kept.cursor + 1 : fromBlock })
  } catch {
    fresh = null
  }

  const joined = joinHistory(kept, fresh, fromBlock)
  if (!joined) return null
  if (joined !== kept) save(key, opts, joined)
  return {
    cursor: BigInt(joined.cursor),
    logs: toTapeLogs(joined, opts.pad),
    from: fresh && joined.cursor === fresh.cursor ? 'function' : 'browser',
  }
}

const PREFIX = 'spawn.history.v1.'
/** A copy larger than this is not kept (localStorage holds ~5 MB a site). */
const MAX_KEPT_CHARS = 2_000_000

function save(key: string, opts: { chainId: number; pad: string }, piece: HistoryPiece) {
  try {
    const body = JSON.stringify({
      v: 1,
      chainId: opts.chainId,
      pad: opts.pad.toLowerCase(),
      fromBlock: piece.since,
      since: piece.since,
      cursor: piece.cursor,
      topics: HISTORY_TOPICS,
      logs: piece.logs,
    })
    // copies for an older pad on this chain are dead weight
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i)
      if (k && k !== key && k.startsWith(`${PREFIX}${opts.chainId}.`)) localStorage.removeItem(k)
    }
    if (body.length > MAX_KEPT_CHARS) localStorage.removeItem(key)
    else localStorage.setItem(key, body)
  } catch {
    /* no storage, or full: the function still serves it next time */
  }
}
