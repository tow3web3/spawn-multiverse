/**
 * The Solana gateway as the site's Solana panel uses it — loaded LAZILY
 * (`import('./gateway')`), the first time someone picks Solana: it brings
 * @solana/web3.js and the gateway's own client (solana/app/src), which the
 * rest of the site never needs.
 *
 * Every user action follows solana/scripts/cli.ts: build the transaction
 * with the gateway client (a v0 transaction against the store's lookup
 * table, the LayerZero fee quoted by simulating `quote_send`), SIMULATE it,
 * and only then hand it to the wallet. A simulation that fails is returned
 * in words and nothing is signed.
 */
import { Connection, PublicKey, VersionedTransaction } from '@solana/web3.js'
import { GatewayClient } from '../../solana/app/src/client'
import { connectionRpc } from '../../solana/app/src/rpc'
import { ata } from '../../solana/app/src/pda'
import { decodeReplica, decodeTokenAccount, decodeUserAccount } from '../../solana/app/src/accounts'
import { SENDS, type SendSpec, type SpawnParams } from '../../solana/app/src/instructions'
import { toBytes32 } from '../../solana/app/src/wire'
import { bytesToHex } from '../../solana/app/src/bytes'
import { findSentToHub } from '../../solana/app/src/events'
import { explainSolanaFailure, type SolanaSnapshot } from '../lib/solanaTrade'
import type { SolanaWallet } from './wallet'

export interface SolanaConfig {
  rpc: string
  programId: string
  cluster: string
}

/** What the panel shows, read in one round trip. */
export interface SolanaBalances extends SolanaSnapshot {
  /** SOL of the wallet (fees are paid in it). */
  lamports: bigint
  /** The gateway knows this wallet (its user account exists). */
  userAccount: boolean
  /** The token's replica exists on Solana (it can be traded there). */
  replicaOpen: boolean
  /** USDC the vault holds — what a claim can be redeemed against now. */
  vault: bigint
}

/** A transaction built, quoted and simulated — ready for the wallet only
 * when `sim.ok`. */
export interface Prepared {
  kind: 'buy' | 'sell' | 'open' | 'spawn' | 'redeem' | 'claim-parked'
  tx: Uint8Array
  /** LayerZero's fee right now (lamports), 0 for a local instruction. */
  fee: bigint
  /** The ceiling written into the instruction (quote + 10%). */
  maxFee: bigint
  /** A trade's deadline as expected (unix s; the program stamps the real one). */
  deadline: bigint
  size: number
  sim: { ok: boolean; reason?: string; logs: string[]; units?: number }
}

export interface SentResult {
  signature: string
  /** What LayerZero charged, read back from the send's own event. */
  charged?: bigint
  deadline?: bigint
}

const clients = new Map<string, Promise<SolanaGateway>>()

/** One client per (RPC, program): it reads the store, the LayerZero path
 * and the lookup table once. */
export function loadGateway(cfg: SolanaConfig): Promise<SolanaGateway> {
  const key = `${cfg.rpc}|${cfg.programId}`
  let p = clients.get(key)
  if (!p) {
    p = SolanaGateway.load(cfg)
    p.catch(() => clients.delete(key))
    clients.set(key, p)
  }
  return p
}

export class SolanaGateway {
  private constructor(
    readonly cfg: SolanaConfig,
    readonly conn: Connection,
    readonly client: GatewayClient,
  ) {}

  static async load(cfg: SolanaConfig): Promise<SolanaGateway> {
    const conn = new Connection(cfg.rpc, 'confirmed')
    const client = await GatewayClient.load(connectionRpc(conn), { programId: new PublicKey(cfg.programId) })
    return new SolanaGateway(cfg, conn, client)
  }

  get store() {
    return this.client.store
  }

  /** The wallet's SOL, USDC, token, claim and parked delivery, the replica
   * and the vault — one getMultipleAccounts. */
  async balances(owner: string, hubToken: string): Promise<SolanaBalances> {
    const me = new PublicKey(owner)
    const id = toBytes32(hubToken)
    const pdas = this.client.pdas
    const mint = pdas.mint(id)
    const keys = [me, ata(me, this.store.usdcMint), ata(me, mint), pdas.user(me), pdas.replica(id), this.store.vault]
    const [acc, usdcAcc, tokAcc, userAcc, repAcc, vaultAcc] = await this.client.rpc.getAccounts(keys)
    const program = pdas.programId
    const own = (a: typeof acc) => (a && a.owner.equals(program) && a.data.length > 0 ? a : null)
    const amount = (a: typeof acc) => {
      try {
        return a ? decodeTokenAccount(a.data).amount : 0n
      } catch {
        return 0n
      }
    }
    const ua = own(userAcc) ? decodeUserAccount(userAcc!.data) : null
    const want = bytesToHex(id)
    const parked = ua?.parked.find((p) => bytesToHex(p.hubToken) === want)
    let replicaOpen = false
    if (own(repAcc)) {
      try {
        decodeReplica(repAcc!.data)
        replicaOpen = true
      } catch {
        /* an address that only holds the rent an open sent ahead */
      }
    }
    return {
      lamports: BigInt(acc?.lamports ?? 0),
      usdc: amount(usdcAcc),
      tokens: amount(tokAcc),
      claim: ua?.usdClaim ?? 0n,
      parkedE18: parked?.amountE18 ?? 0n,
      userAccount: !!ua,
      replicaOpen,
      vault: amount(vaultAcc),
    }
  }

  /** LayerZero's fee for a send right now. Quoted with the wallet as payer
   * when it has SOL, else with the gateway's tank (a simulation charges
   * nothing; the price does not depend on who pays). */
  async quote<P>(spec: SendSpec<P>, params: P, owner: string | null): Promise<bigint> {
    let payer = this.client.pdas.gasTank
    if (owner) {
      const [a] = await this.client.rpc.getAccounts([new PublicKey(owner)])
      if (a && a.lamports > 0) payer = new PublicKey(owner)
    }
    return this.client.quote(spec, params, payer)
  }

  quoteBuy(owner: string | null) {
    return this.quote(SENDS.buy_token, { hubToken: new Uint8Array(32), usdcIn: 1n, minTokensOut: 1n }, owner)
  }
  quoteOpen(owner: string | null) {
    return this.quote(SENDS.open_token, { hubToken: new Uint8Array(32) }, owner)
  }
  /** A launch's fee follows its strings and whether it carries a dev buy. */
  quoteSpawn(p: SpawnParams, owner: string | null) {
    return this.quote(SENDS.spawn_token, p, owner)
  }

  /** Simulates exactly the bytes the wallet will be asked to sign. */
  async simulate(tx: VersionedTransaction, what: string): Promise<Prepared['sim']> {
    const r = await this.client.rpc.simulate(tx)
    if (r.err) return { ok: false, reason: explainSolanaFailure(r.err, r.logs, what), logs: r.logs, units: r.unitsConsumed }
    return { ok: true, logs: r.logs, units: r.unitsConsumed }
  }

  private async prepareSend<P>(kind: Prepared['kind'], spec: SendSpec<P>, owner: string, params: P, what: string): Promise<Prepared> {
    const fee = await this.quote(spec, params, owner)
    // the CLI's ceiling: the quote plus 10% (a sponsored store quotes 0 and
    // takes no ceiling: the tank pays)
    const maxFee = (fee * 11_000n) / 10_000n
    const built = await this.client.buildSend(spec, new PublicKey(owner), params, { maxNativeFee: maxFee })
    if (built.size > 1232)
      throw new Error(`The transaction is ${built.size} bytes, over Solana's 1,232: shorten the name, the ticker or the links.`)
    const deadline = spec.trade ? (await this.client.clusterTime()) + BigInt(this.store.orderTtl) : 0n
    return {
      kind,
      tx: built.tx.serialize(),
      fee,
      maxFee,
      deadline,
      size: built.size,
      sim: await this.simulate(built.tx, what),
    }
  }

  prepareBuy(owner: string, hubToken: string, usdcIn: bigint, minTokensOut: bigint) {
    return this.prepareSend('buy', SENDS.buy_token, owner, { hubToken: toBytes32(hubToken), usdcIn, minTokensOut }, 'USDC')
  }
  prepareSell(owner: string, hubToken: string, amount: bigint, minUsdcOut: bigint, ticker: string) {
    return this.prepareSend('sell', SENDS.sell_token, owner, { hubToken: toBytes32(hubToken), amount, minUsdcOut }, `$${ticker}`)
  }
  prepareOpen(owner: string, hubToken: string) {
    return this.prepareSend('open', SENDS.open_token, owner, { hubToken: toBytes32(hubToken) }, 'SOL')
  }
  prepareSpawn(owner: string, p: SpawnParams) {
    return this.prepareSend('spawn', SENDS.spawn_token, owner, p, 'USDC')
  }

  private async prepareLocal(kind: Prepared['kind'], tx: VersionedTransaction, what: string): Promise<Prepared> {
    return { kind, tx: tx.serialize(), fee: 0n, maxFee: 0n, deadline: 0n, size: tx.serialize().length, sim: await this.simulate(tx, what) }
  }
  async prepareRedeem(owner: string, units: bigint) {
    return this.prepareLocal('redeem', await this.client.redeemClaim(new PublicKey(owner), units), 'USDC')
  }
  async prepareClaimParked(owner: string, hubToken: string) {
    return this.prepareLocal('claim-parked', await this.client.claimParked(new PublicKey(owner), toBytes32(hubToken)), 'tokens')
  }

  /** Hands a simulated transaction to the wallet and waits for it to be
   * confirmed. Throws, in words, when it does not land. */
  async send(wallet: SolanaWallet, p: Prepared, chain: string): Promise<SentResult> {
    if (!p.sim.ok) throw new Error(p.sim.reason ?? 'the simulation failed')
    const sendRaw = async (signed: Uint8Array) =>
      this.conn.sendRawTransaction(signed, { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 })
    const signature = await wallet.signAndSend(
      p.tx,
      chain,
      sendRaw,
      (b) => VersionedTransaction.deserialize(b),
      (t) => (t as VersionedTransaction).serialize(),
    )
    // confirmed, or failed, or gone: poll the status (a minute and a half
    // covers a blockhash's whole life)
    const until = Date.now() + 90_000
    while (Date.now() < until) {
      const { value } = await this.conn.getSignatureStatuses([signature])
      const s = value[0]
      if (s?.err) throw new Error(explainSolanaFailure(s.err, [], p.kind === 'sell' ? 'tokens' : 'USDC'))
      if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) break
      await new Promise((r) => setTimeout(r, 1_500))
    }
    if (Date.now() >= until) throw new Error(`Not confirmed after 90 s — look it up: ${signature}`)
    let charged: bigint | undefined
    let deadline: bigint | undefined
    try {
      const t = await this.conn.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })
      const ev = findSentToHub(t?.meta?.logMessages ?? [])
      if (ev) {
        charged = ev.nativeFee
        deadline = ev.deadline > 0n ? ev.deadline : undefined
      }
    } catch {
      /* the receipt is a nicety */
    }
    return { signature, charged, deadline }
  }
}
