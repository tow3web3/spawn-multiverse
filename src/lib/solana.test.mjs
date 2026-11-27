// Unit tests for the browser's Solana ids (run: `npm run test:units`, bare
// node). Vectors come from @solana/web3.js (solana/app's own PDA helpers)
// and from accounts that exist on mainnet-beta: CANARY's replica mint, the
// gateway's store and USDC vault.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  base58Decode,
  base58Encode,
  findProgramAddress,
  gatewayStore,
  gatewayVault,
  hubToken32,
  isOnCurve,
  pubkey,
  replicaMint,
  solscanToken,
} from './solana.ts'

const PROGRAM = '3mypQvfiLtRHQhWStYyQ6cUu6YC4hqUFBXcNNme3H95g'

test('base58 round-trips, leading zeros included', () => {
  for (const s of [PROGRAM, '11111111111111111111111111111111', 'GF11J7y5MhHFVDKJhcMFBYwVD2QirCDF2bJi9U2dUzKB']) {
    assert.equal(base58Encode(base58Decode(s)), s)
  }
  assert.deepEqual(pubkey('11111111111111111111111111111111'), new Uint8Array(32))
  assert.throws(() => pubkey('0OIl'), /base58/)
  assert.throws(() => pubkey('abc'), /32 bytes/)
})

test('the hub token rides left-padded to 32 bytes', () => {
  const k = hubToken32('0x1E71886ef145cC5DCe20f959a05A6D104e799131')
  assert.equal(k.length, 32)
  assert.deepEqual([...k.slice(0, 12)], new Array(12).fill(0))
  assert.equal(k[12], 0x1e)
  assert.equal(k[31], 0x31)
  assert.throws(() => hubToken32('0x1234'), /EVM address/)
})

test('PDAs match web3.js and mainnet-beta', () => {
  // live on mainnet-beta: the gateway's store, its USDC vault, CANARY's mint
  assert.equal(gatewayStore(PROGRAM), 'GF11J7y5MhHFVDKJhcMFBYwVD2QirCDF2bJi9U2dUzKB')
  assert.equal(gatewayVault(PROGRAM), 'Bgf7rsFXzp6vDD8zZKwsDViKW3FT8LDdhB63My5a5nZB')
  assert.equal(replicaMint(PROGRAM, '0x1E71886ef145cC5DCe20f959a05A6D104e799131'), '4hrgbzLkDspp8iNHzQmY7gQ6wA94nksC5QNcwPx2XN35')
  // PublicKey.findProgramAddressSync, same seeds
  assert.equal(replicaMint(PROGRAM, '0x4Ce0BAf0D316f753Bd11Aa4C44AD28c4dA72e55c'), 'ASXofmRo4ChHndkByMotpBt5ozQFh1ZTyzSEHuaLntAg')
  assert.equal(replicaMint(PROGRAM, '0x0000000000000000000000000000000000000001'), 'HUTJScVHXnfzX1tdgo1gsf4FYffGbnKMvNJ86edMZTkw')
  assert.equal(replicaMint(PROGRAM, '0xffffffffffffffffffffffffffffffffffffffff'), 'FkKX3WAvm7LDLEexVsZQzzo9z4RwxbZtMWUNjQskPFbV')
})

test('a PDA is never on the curve; a real wallet key is', () => {
  assert.equal(isOnCurve(pubkey(findProgramAddress([new TextEncoder().encode('Store')], PROGRAM))), false)
  // the program id is an ed25519 public key (it has a keypair)
  assert.equal(isOnCurve(pubkey(PROGRAM)), true)
})

test('solscan links: mainnet bare, devnet with its cluster', () => {
  assert.equal(solscanToken('M1nt', 'mainnet-beta'), 'https://solscan.io/token/M1nt')
  assert.equal(solscanToken('M1nt', 'devnet'), 'https://solscan.io/token/M1nt?cluster=devnet')
})
