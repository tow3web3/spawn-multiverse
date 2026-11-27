/**
 * The Solana side of a deployment, as the site reads it: plain JSON-RPC to
 * the manifest's browser RPC, no web3.js. Read-only — the site does not
 * sign on Solana (trading from Solana takes a Solana wallet; this site signs
 * with EVM wallets).
 */
import type { SolanaManifestChain } from './abi'
import { replicaMint } from '../lib/solana'

/** A mint as the chain has it, or null when the account does not exist. */
export interface MintState {
  supply: bigint
  decimals: number
}

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`)
  const j = (await res.json()) as { result?: T; error?: { message?: string } }
  if (j.error) throw new Error(`${method}: ${j.error.message ?? 'error'}`)
  return j.result as T
}

interface ParsedAccount {
  data?: { parsed?: { type?: string; info?: Record<string, unknown> } }
}

/**
 * Every account in `keys`, parsed (getMultipleAccounts, 100 per call): a
 * mint's supply and decimals, a token account's amount. `null` for an
 * account that does not exist.
 */
export async function readAccounts(
  url: string,
  keys: string[],
): Promise<Map<string, { mint?: MintState; amount?: bigint } | null>> {
  const out = new Map<string, { mint?: MintState; amount?: bigint } | null>()
  for (let i = 0; i < keys.length; i += 100) {
    const part = keys.slice(i, i + 100)
    const r = await rpc<{ value: (ParsedAccount | null)[] }>(url, 'getMultipleAccounts', [
      part,
      { encoding: 'jsonParsed', commitment: 'confirmed' },
    ])
    part.forEach((k, j) => {
      const a = r.value[j]
      if (!a) return out.set(k, null)
      const p = a.data?.parsed
      if (p?.type === 'mint') {
        out.set(k, { mint: { supply: BigInt(String(p.info?.supply ?? '0')), decimals: Number(p.info?.decimals ?? 0) } })
      } else if (p?.type === 'account') {
        const amt = (p.info?.tokenAmount as { amount?: string } | undefined)?.amount
        out.set(k, { amount: BigInt(amt ?? '0') })
      } else out.set(k, {})
    })
  }
  return out
}

/** Each token's replica mint, derived once per (program, hub token). */
const mintCache = new Map<string, string>()
export function mintOf(sol: SolanaManifestChain, hubToken: string): string {
  const key = `${sol.programId}:${hubToken.toLowerCase()}`
  let m = mintCache.get(key)
  if (!m) {
    m = replicaMint(sol.programId, hubToken)
    mintCache.set(key, m)
  }
  return m
}
