/**
 * Trading from Solana, the arithmetic and the words — everything the
 * Solana panel decides that does not need web3.js or a wallet, so it runs
 * (and is tested) on bare node:
 *
 *  - amounts: the replica and USDC both have 6 decimals on Solana; the hub
 *    counts 18. A minimum is stated in local units and the hub scales it
 *    ×1e12 (V7.md §2 row 15), so it is FLOORED from the hub's own figure;
 *  - arrival: a buy or a sell is answered minutes later by a DELIVER or a
 *    PAYOUT. What changed in the user's accounts says which answer came;
 *  - failures: a simulation that fails is said in plain words, from the
 *    program's own error (the Anchor log line or its custom code).
 *
 * Dependency-free on purpose (plain bigint and strings).
 */

/** 18-decimal wei per 6-decimal unit (`EVM_TO_SPL`). */
export const SPL_SCALE = 1_000_000_000_000n
export const LAMPORTS_PER_SOL = 1_000_000_000n

/** A typed decimal ("12.5") → 6-decimal units, floored; 0n when it is not
 * a positive amount. */
export function parseUnits6(s: string): bigint {
  const t = s.trim()
  if (!/^\d*\.?\d*$/.test(t) || t === '' || t === '.') return 0n
  const [w, f = ''] = t.split('.')
  return BigInt(w || '0') * 1_000_000n + BigInt((f + '000000').slice(0, 6))
}

/** 6-decimal units → a plain number (display only). */
export const units6 = (v: bigint): number => Number(v) / 1e6

/** Lamports → SOL, as a number (display only). */
export const lamportsToSol = (v: bigint): number => Number(v) / 1e9

/** `bps` off an 18-decimal amount, rounding down, then floored to 6-decimal
 * units: the minimum a Solana order names. Never above what the hub will
 * deliver for the state it was computed from. */
export function minUnitsFrom(wei18: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error(`bad bps: ${bps}`)
  return (wei18 * BigInt(10_000 - bps)) / 10_000n / SPL_SCALE
}

/** What the user holds on Solana that a hub answer can change. */
export interface SolanaSnapshot {
  /** USDC in the user's associated account (6 decimals). */
  usdc: bigint
  /** The token in the user's associated account (6 decimals). */
  tokens: bigint
  /** USDC the gateway owes the user (a payout the vault could not make). */
  claim: bigint
  /** The token delivered before its replica existed, still parked (18 decimals). */
  parkedE18: bigint
}

export type Arrival =
  | { state: 'waiting' }
  /** The order filled: tokens (a buy) or dollars (a sell) arrived. `asClaim`:
   * the dollars came as a claim (the vault was short) — redeem them later. */
  | { state: 'filled'; tokens: bigint; usdc: bigint; claim: bigint; parkedE18: bigint; asClaim: boolean }
  /** The hub refused it (under the minimum, past the deadline, paused): what
   * was sent came back whole. */
  | { state: 'returned'; tokens: bigint; usdc: bigint; claim: bigint; parkedE18: bigint }

const up = (a: bigint, b: bigint) => (b > a ? b - a : 0n)

/**
 * Which answer came, from the accounts before the send (after the send
 * itself was confirmed: the USDC or tokens it took are already gone) and
 * now. A buy is answered by tokens — or, refused, by its dollars; a sell by
 * dollars — or, refused, by its tokens.
 */
export function arrivalOf(side: 'buy' | 'sell', before: SolanaSnapshot, now: SolanaSnapshot): Arrival {
  const d = {
    tokens: up(before.tokens, now.tokens),
    usdc: up(before.usdc, now.usdc),
    claim: up(before.claim, now.claim),
    parkedE18: up(before.parkedE18, now.parkedE18),
  }
  const gotTokens = d.tokens > 0n || d.parkedE18 > 0n
  const gotDollars = d.usdc > 0n || d.claim > 0n
  if (side === 'buy') {
    if (gotTokens) return { state: 'filled', ...d, asClaim: false }
    if (gotDollars) return { state: 'returned', ...d }
    return { state: 'waiting' }
  }
  if (gotDollars) return { state: 'filled', ...d, asClaim: d.usdc === 0n && d.claim > 0n }
  if (gotTokens) return { state: 'returned', ...d }
  return { state: 'waiting' }
}

/** The gateway's errors in declaration order (programs/spawn-gateway/src/
 * error.rs): Anchor numbers them from 6000. */
export const GATEWAY_ERRORS = [
  'NotAdmin',
  'BadEndpoint',
  'BadPayload',
  'UnknownOp',
  'AmountOverflow',
  'NotPeer',
  'NoReplica',
  'AccountMismatch',
  'RecipientMismatch',
  'StringTooLong',
  'TankTooPoor',
  'NoSendOptions',
  'BadSendAccounts',
  'BadFeeMode',
  'ZeroAmount',
  'NotOperator',
  'NotGuardian',
  'NotNominee',
  'Paused',
  'UnknownToken',
  'DepositCap',
  'NoVault',
  'VaultSet',
  'BadUsdcDecimals',
  'VaultShort',
  'NothingToRedeem',
  'NothingParked',
  'NoUserAccount',
  'ParkingFull',
  'OutOfBounds',
  'NotEnoughStaked',
  'BadFeePayer',
  'ZeroMinimum',
  'AlreadyOpen',
  'BadTokenId',
  'BadDestination',
  'RouteClosed',
  'ClaimTooSmall',
  'BadLookupTable',
  'BadCctpPeer',
  'NoCctpPeer',
  'BadCctpProgram',
  'BadOrderTtl',
] as const

/** What a user is told for the gateway errors a user can meet. */
const PLAIN: Record<string, string> = {
  Paused: 'The Solana gateway is paused: buys, launches and opens are closed for now. Selling stays open.',
  UnknownToken: 'This token is not open on Solana yet: open it first.',
  NoReplica: 'This token is not open on Solana yet: open it first.',
  DepositCap: "The Solana vault is at its cap: this buy would take it over. Try a smaller amount, or buy from another chain.",
  VaultShort: 'The Solana vault holds less USDC than that right now: redeem less, or move the claim to another chain.',
  NothingToRedeem: 'There is nothing to redeem.',
  NothingParked: 'Nothing is parked for this token.',
  ParkingFull: 'Four deliveries are already parked for you: claim one of them first.',
  ZeroAmount: 'The amount is zero.',
  ZeroMinimum: 'The order names no minimum.',
  AlreadyOpen: 'This token is already open on Solana.',
  StringTooLong: 'The name, ticker or metadata is too long for Solana.',
  BadFeeMode: 'That fee mode does not exist.',
  ClaimTooSmall: 'Your claim is smaller than that.',
  RouteClosed: 'That destination has no price set: moves there are closed.',
  TankTooPoor: 'The gateway cannot cover this message right now. Try again later.',
  AmountOverflow: 'The amount is too large.',
}

const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'

/**
 * A failed simulation (or a failed send), in words a user can act on.
 * `err` is the RPC's `err` value; `logs` the program logs; `what` names the
 * asset the transaction spends ("USDC", "$PICKL") for the SPL "insufficient
 * funds" case.
 */
export function explainSolanaFailure(err: unknown, logs: readonly string[] = [], what = 'tokens'): string {
  const text = typeof err === 'string' ? err : JSON.stringify(err ?? null)
  // the account paying the fees has never received SOL on this cluster
  if (/AccountNotFound|InvalidAccountForFee/.test(text) || logs.some((l) => /no record of a prior credit/i.test(l)))
    return 'This wallet has no SOL on this network: it needs a little SOL for the fees first.'
  if (/InsufficientFundsForFee|InsufficientFundsForRent/.test(text) || logs.some((l) => /insufficient lamports/i.test(l)))
    return 'Not enough SOL: this needs the network fee shown above plus a little for the accounts it opens.'
  // the account the trade spends from does not exist: nothing to spend
  for (const l of logs) {
    const m = /caused by account: (\w+)\. Error Code: AccountNotInitialized/.exec(l)
    if (m?.[1] === 'user_usdc') return 'This wallet holds no USDC on Solana.'
    if (m?.[1] === 'user_token') return `This wallet holds no ${what} on Solana.`
  }
  // the program's own message, as Anchor logs it
  for (const l of logs) {
    const m = /Error Code: (\w+)\. Error Number: \d+\. Error Message: (.*?)\.?$/.exec(l)
    if (m) return PLAIN[m[1]] ?? m[2].replace(/^GW: /, '').replace(/^./, (c) => c.toUpperCase()) + '.'
  }
  // an SPL transfer or burn short of funds
  const splIdx = logs.findIndex((l) => l.includes(`Program ${SPL_TOKEN} invoke`))
  if (logs.some((l) => /Error: insufficient funds/i.test(l)) || (splIdx >= 0 && /"Custom":1\b/.test(text)))
    return `Not enough ${what} in this wallet.`
  // a custom code without its log line
  const custom = /"Custom":(\d+)/.exec(text)
  if (custom) {
    const n = Number(custom[1])
    const name = GATEWAY_ERRORS[n - 6000]
    if (name) return PLAIN[name] ?? `The gateway refused it (${name}).`
  }
  if (/BlockhashNotFound/.test(text)) return 'The network moved on while this was prepared: try again.'
  if (/exceeded CUs|ComputationalBudgetExceeded/i.test(text + logs.join(' '))) return 'The transaction ran out of compute: try again.'
  if (/rejected|denied|cancel/i.test(text)) return 'You declined it in the wallet: nothing was sent.'
  return `The transaction would fail: ${text.slice(0, 160)}`
}

/** A Solana order's countdown, said plainly: "57 min left". */
export function deadlineText(deadlineUnix: bigint, nowMs: number): string {
  const s = Number(deadlineUnix) - Math.floor(nowMs / 1000)
  if (s <= 0) return 'past its deadline'
  if (s < 90) return `${s} s left`
  return `${Math.round(s / 60)} min left`
}

/** A Solana explorer link for a transaction, with the cluster when not mainnet. */
export function solscanTx(signature: string, cluster: string | undefined, base = 'https://solscan.io'): string {
  const q = cluster && cluster !== 'mainnet-beta' ? `?cluster=${cluster}` : ''
  return `${base}/tx/${signature}${q}`
}

/** The Wallet Standard chain id of a cluster. */
export const standardChain = (cluster: string): 'solana:mainnet' | 'solana:devnet' =>
  cluster === 'mainnet-beta' ? 'solana:mainnet' : 'solana:devnet'
