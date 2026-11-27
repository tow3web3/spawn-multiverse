/**
 * Solana ids for the site, without @solana/web3.js: base58, and the program
 * derived addresses of the SPAWN! gateway program (solana/app/src/pda.ts
 * derives the same ones with web3.js; solana.test.mjs pins this against it
 * and against accounts that exist on mainnet-beta).
 *
 * A PDA is sha256(seeds ‖ bump ‖ programId ‖ "ProgramDerivedAddress") for the
 * highest bump (255 down) whose hash is NOT a point of the ed25519 curve.
 */
import { sha256 } from 'viem'

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

export function base58Encode(bytes: Uint8Array): string {
  let n = 0n
  for (const b of bytes) n = (n << 8n) | BigInt(b)
  let out = ''
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out
    n /= 58n
  }
  for (const b of bytes) {
    if (b !== 0) break
    out = '1' + out
  }
  return out
}

export function base58Decode(s: string): Uint8Array {
  let n = 0n
  for (const ch of s) {
    const i = ALPHABET.indexOf(ch)
    if (i < 0) throw new Error(`not base58: "${s}"`)
    n = n * 58n + BigInt(i)
  }
  const body: number[] = []
  while (n > 0n) {
    body.unshift(Number(n & 0xffn))
    n >>= 8n
  }
  let zeros = 0
  while (zeros < s.length && s[zeros] === '1') zeros++
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...body])
}

/** A Solana public key (32 bytes) from base58, refused otherwise. */
export function pubkey(s: string): Uint8Array {
  const k = base58Decode(s)
  if (k.length !== 32) throw new Error(`a Solana key is 32 bytes, "${s}" is ${k.length}`)
  return k
}

/* --------------------------- ed25519 curve check --------------------------- */

const P = 2n ** 255n - 19n
const D = mod(-121665n * inv(121666n))

function mod(a: bigint): bigint {
  const r = a % P
  return r >= 0n ? r : r + P
}
function pow(b: bigint, e: bigint): bigint {
  let r = 1n
  b = mod(b)
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P
    b = (b * b) % P
    e >>= 1n
  }
  return r
}
function inv(a: bigint): bigint {
  return pow(a, P - 2n)
}

/** Is this 32-byte string the encoding of a point of the ed25519 curve? (The
 * test PublicKey.isOnCurve makes: does x exist for the encoded y.) */
export function isOnCurve(bytes: Uint8Array): boolean {
  let y = 0n
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i])
  if (y >= P) return false
  const y2 = mod(y * y)
  const u = mod(y2 - 1n)
  const v = mod(D * y2 + 1n)
  // x² = u / v; a square iff (u/v)^((p-1)/2) is 0 or 1
  const x2 = mod(u * inv(v))
  if (x2 === 0n) return (bytes[31] & 0x80) === 0 // x = 0 has no negative
  return pow(x2, (P - 1n) / 2n) === 1n
}

/* ------------------------------------ PDAs ------------------------------------ */

const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress')

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/** PublicKey.findProgramAddressSync, base58 out. */
export function findProgramAddress(seeds: Uint8Array[], programId: string): string {
  const program = pubkey(programId)
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(concat([...seeds, Uint8Array.of(bump), program, PDA_MARKER]), 'bytes')
    if (!isOnCurve(h)) return base58Encode(h)
  }
  throw new Error('no viable bump')
}

/** A hub token as the Solana program keys it: the address left-padded to 32 bytes. */
export function hubToken32(address: string): Uint8Array {
  const hex = address.replace(/^0x/, '').toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error(`not an EVM address: ${address}`)
  const out = new Uint8Array(32)
  for (let i = 0; i < 20; i++) out[12 + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

const enc = (s: string) => new TextEncoder().encode(s)

/** The SPL mint of a token's Solana replica: seeds ["Mint", hub token (32)]. */
export const replicaMint = (programId: string, hubToken: string) =>
  findProgramAddress([enc('Mint'), hubToken32(hubToken)], programId)

/** The gateway's store (its OApp account) and USDC vault — derived, so a
 * manifest that names them can be checked against its program id. */
export const gatewayStore = (programId: string) => findProgramAddress([enc('Store')], programId)
export const gatewayVault = (programId: string) => findProgramAddress([enc('Vault')], programId)

/** Solscan's page of a token; devnet needs the cluster in the query. */
export function solscanToken(mint: string, cluster: string | undefined, base = 'https://solscan.io'): string {
  const q = cluster && cluster !== 'mainnet-beta' ? `?cluster=${cluster}` : ''
  return `${base}/token/${mint}${q}`
}
