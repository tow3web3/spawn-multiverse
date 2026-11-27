/**
 * Solana wallets, without a wallet-adapter dependency: the Wallet Standard
 * handshake (Phantom, Solflare, Backpack… all register this way) and, for a
 * wallet that only injects itself, Phantom's `window.phantom.solana`.
 *
 * Transactions cross this boundary as bytes (a serialized v0 transaction):
 * nothing here needs web3.js. The one exception is a legacy injected
 * provider, which wants a transaction OBJECT — the caller hands a decoder.
 *
 * The connection is a tiny external store (`useSolanaWallet`) so the token
 * page and the Launch Lab share it.
 */
import { useSyncExternalStore } from 'react'
import { base58Decode, base58Encode } from '../lib/solana'

/* ----------------------------- Wallet Standard ---------------------------- */

interface StdAccount {
  readonly address: string
  readonly publicKey: Uint8Array
  readonly chains: readonly string[]
  readonly features: readonly string[]
}
interface StdWallet {
  readonly name: string
  readonly icon: string
  readonly chains: readonly string[]
  readonly accounts: readonly StdAccount[]
  readonly features: Readonly<Record<string, unknown>>
}
type ConnectFeature = { connect(input?: { silent?: boolean }): Promise<{ accounts: readonly StdAccount[] }> }
type DisconnectFeature = { disconnect(): Promise<void> }
type SignAndSendFeature = {
  signAndSendTransaction(
    ...inputs: { account: StdAccount; transaction: Uint8Array; chain: string; options?: Record<string, unknown> }[]
  ): Promise<readonly { signature: Uint8Array }[]>
}
type SignFeature = {
  signTransaction(
    ...inputs: { account: StdAccount; transaction: Uint8Array; chain?: string }[]
  ): Promise<readonly { signedTransaction: Uint8Array }[]>
}

/** A legacy injected provider (Phantom before / beside the standard). */
interface InjectedProvider {
  isPhantom?: boolean
  publicKey?: { toBase58(): string } | null
  connect(): Promise<{ publicKey: { toBase58(): string } }>
  disconnect?(): Promise<void>
  signTransaction?<T>(tx: T): Promise<T>
  signAndSendTransaction?<T>(tx: T): Promise<{ signature: string }>
}

const registered: StdWallet[] = []
const listeners = new Set<() => void>()
let discovered = false
let snapshot: Discovered[] = []

/** A wallet the page can offer. */
export interface Discovered {
  name: string
  icon?: string
  /** Wallet Standard (preferred) or a bare injected provider. */
  via: 'standard' | 'injected'
}

const isSolanaWallet = (w: StdWallet) =>
  w.chains.some((c) => c.startsWith('solana:')) &&
  'standard:connect' in w.features &&
  ('solana:signAndSendTransaction' in w.features || 'solana:signTransaction' in w.features)

function injected(): InjectedProvider | null {
  const w = window as unknown as { phantom?: { solana?: InjectedProvider }; solana?: InjectedProvider }
  const p = w.phantom?.solana ?? w.solana
  return p && typeof p.connect === 'function' ? p : null
}

function rebuild() {
  const std = registered.filter(isSolanaWallet)
  const out: Discovered[] = std.map((w) => ({ name: w.name, icon: w.icon, via: 'standard' }))
  // an injected Phantom that did not register itself (old builds)
  const inj = injected()
  if (inj && !std.some((w) => /phantom/i.test(w.name))) out.push({ name: inj.isPhantom ? 'Phantom' : 'Solana wallet', via: 'injected' })
  snapshot = out
  for (const l of listeners) l()
}

/** Starts listening for wallets (idempotent). The Wallet Standard handshake
 * goes both ways: the app announces itself (wallets loaded earlier answer)
 * and listens for wallets that load later. */
export function discoverWallets(): void {
  if (discovered || typeof window === 'undefined') return
  discovered = true
  const api = {
    register(...ws: StdWallet[]) {
      for (const w of ws) if (!registered.includes(w)) registered.push(w)
      rebuild()
      return () => {
        for (const w of ws) {
          const i = registered.indexOf(w)
          if (i >= 0) registered.splice(i, 1)
        }
        rebuild()
      }
    },
  }
  window.addEventListener('wallet-standard:register-wallet', (e: Event) => {
    const cb = (e as CustomEvent<(a: typeof api) => void>).detail
    if (typeof cb === 'function') cb(api)
  })
  try {
    window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }))
  } catch {
    /* an old browser without CustomEvent detail */
  }
  rebuild()
  // an injected provider can appear a moment after load
  setTimeout(rebuild, 600)
}

/* -------------------------------- connection ------------------------------- */

/** A connected Solana wallet. */
export interface SolanaWallet {
  name: string
  icon?: string
  /** base58 */
  address: string
  /**
   * Has the wallet sign `tx` (a serialized, unsigned v0 transaction) and
   * get it on chain; returns the signature (base58). The wallet sends it
   * itself when it can (`signAndSendTransaction`, what Phantom asks dapps
   * to use); otherwise it signs and `sendRaw` sends it.
   */
  signAndSend(
    tx: Uint8Array,
    chain: string,
    sendRaw: (signed: Uint8Array) => Promise<string>,
    decode?: (bytes: Uint8Array) => unknown,
    encode?: (tx: unknown) => Uint8Array,
  ): Promise<string>
  disconnect(): Promise<void>
}

let current: SolanaWallet | null = null
const LS_KEY = 'spawn.solana.wallet'

function setCurrent(w: SolanaWallet | null) {
  current = w
  try {
    if (w) localStorage.setItem(LS_KEY, w.name)
    else localStorage.removeItem(LS_KEY)
  } catch {
    /* no storage */
  }
  for (const l of listeners) l()
}

function fromStandard(w: StdWallet, account: StdAccount): SolanaWallet {
  const f = w.features as Record<string, unknown>
  const sas = f['solana:signAndSendTransaction'] as SignAndSendFeature | undefined
  const sign = f['solana:signTransaction'] as SignFeature | undefined
  return {
    name: w.name,
    icon: w.icon,
    address: account.address,
    async signAndSend(tx, chain, sendRaw) {
      if (sas) {
        const [r] = await sas.signAndSendTransaction({ account, transaction: tx, chain, options: { preflightCommitment: 'confirmed' } })
        return base58Encode(r.signature)
      }
      if (!sign) throw new Error(`${w.name} cannot sign Solana transactions`)
      const [r] = await sign.signTransaction({ account, transaction: tx, chain })
      return sendRaw(r.signedTransaction)
    },
    async disconnect() {
      const d = f['standard:disconnect'] as DisconnectFeature | undefined
      await d?.disconnect().catch(() => undefined)
    },
  }
}

function fromInjected(p: InjectedProvider, address: string): SolanaWallet {
  return {
    name: p.isPhantom ? 'Phantom' : 'Solana wallet',
    address,
    async signAndSend(tx, _chain, sendRaw, decode, encode) {
      if (!decode || !encode) throw new Error('this wallet needs a transaction object')
      const obj = decode(tx)
      if (p.signAndSendTransaction) return (await p.signAndSendTransaction(obj)).signature
      if (!p.signTransaction) throw new Error('this wallet cannot sign transactions')
      return sendRaw(encode(await p.signTransaction(obj)))
    },
    async disconnect() {
      await p.disconnect?.().catch(() => undefined)
    },
  }
}

/** Connects `name` (one of `listWallets()`), or the first wallet found. */
export async function connectSolana(name?: string): Promise<SolanaWallet> {
  discoverWallets()
  const pick = snapshot.find((w) => w.name === name) ?? snapshot[0]
  if (!pick) throw new Error('No Solana wallet found in this browser. Install Phantom (or any Solana wallet) and reload.')
  if (pick.via === 'standard') {
    const w = registered.filter(isSolanaWallet).find((x) => x.name === pick.name)!
    const { accounts } = await (w.features['standard:connect'] as ConnectFeature).connect()
    const acc = accounts.find((a) => a.chains.some((c) => c.startsWith('solana:'))) ?? accounts[0] ?? w.accounts[0]
    if (!acc) throw new Error(`${w.name} shared no account`)
    const wallet = fromStandard(w, acc)
    setCurrent(wallet)
    return wallet
  }
  const p = injected()
  if (!p) throw new Error('The wallet went away: reload the page.')
  const { publicKey } = await p.connect()
  const wallet = fromInjected(p, publicKey.toBase58())
  setCurrent(wallet)
  return wallet
}

export async function disconnectSolana(): Promise<void> {
  const w = current
  setCurrent(null)
  await w?.disconnect()
}

/** Reconnects silently a wallet this browser used before (a wallet that
 * asks again is left alone). */
export async function restoreSolana(): Promise<void> {
  let name: string | null = null
  try {
    name = localStorage.getItem(LS_KEY)
  } catch {
    return
  }
  if (!name || current) return
  discoverWallets()
  const w = registered.filter(isSolanaWallet).find((x) => x.name === name)
  if (!w) return
  try {
    const { accounts } = await (w.features['standard:connect'] as ConnectFeature).connect({ silent: true })
    if (accounts[0]) setCurrent(fromStandard(w, accounts[0]))
  } catch {
    /* it wants a click: fine */
  }
}

/** The 32-byte identity the hub knows this wallet by, as hex (its pubkey). */
export function walletId32(address: string): `0x${string}` {
  const b = base58Decode(address)
  if (b.length !== 32) throw new Error('not a Solana key')
  return `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => listeners.delete(l)
}

/** The connected wallet and the wallets on offer, for React. */
export function useSolanaWallet(): { wallet: SolanaWallet | null; wallets: Discovered[] } {
  const wallet = useSyncExternalStore(subscribe, () => current, () => null)
  const wallets = useSyncExternalStore(subscribe, () => snapshot, () => snapshot)
  return { wallet, wallets }
}
