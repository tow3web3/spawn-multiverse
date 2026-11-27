// Unit tests for the Solana panel's arithmetic and words (run: `npm run
// test:units`, bare node).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  GATEWAY_ERRORS,
  arrivalOf,
  deadlineText,
  explainSolanaFailure,
  minUnitsFrom,
  parseUnits6,
  solscanTx,
  standardChain,
} from './solanaTrade.ts'

test('typed amounts become 6-decimal units, floored', () => {
  assert.equal(parseUnits6('12.5'), 12_500_000n)
  assert.equal(parseUnits6('0.0000019'), 1n)
  assert.equal(parseUnits6('.5'), 500_000n)
  assert.equal(parseUnits6('7'), 7_000_000n)
  for (const bad of ['', '.', 'abc', '-1', '1.2.3']) assert.equal(parseUnits6(bad), 0n)
})

test('a minimum is the hub figure less the tolerance, floored to local units', () => {
  // 1,234.5678901234 tokens (18 decimals), 2% off = 1,209.876... floored to 6 decimals
  const wei = 1_234_567_890_123_400_000_000n
  const min = minUnitsFrom(wei, 200)
  assert.equal(min, 1_209_876_532n)
  // never above what the hub delivers: min × 1e12 ≤ expected × (1 − bps)
  assert.ok(min * 10n ** 12n <= (wei * 9_800n) / 10_000n)
  assert.equal(minUnitsFrom(wei, 0), 1_234_567_890n)
  // under one local unit: zero (the caller refuses to send it)
  assert.equal(minUnitsFrom(999_999_999_999n, 0), 0n)
  assert.throws(() => minUnitsFrom(wei, 10_001), /bad bps/)
})

const snap = (o = {}) => ({ usdc: 0n, tokens: 0n, claim: 0n, parkedE18: 0n, ...o })

test('a buy is answered by tokens, or refused with its dollars', () => {
  const before = snap({ usdc: 5_000_000n })
  assert.equal(arrivalOf('buy', before, before).state, 'waiting')
  const filled = arrivalOf('buy', before, snap({ usdc: 5_000_000n, tokens: 42_000_000n }))
  assert.equal(filled.state, 'filled')
  assert.equal(filled.tokens, 42_000_000n)
  // a DELIVER before the SYNC is parked: still filled
  assert.equal(arrivalOf('buy', before, snap({ usdc: 5_000_000n, parkedE18: 10n ** 18n })).state, 'filled')
  // a FAIR GENESIS clamp refunds part with the tokens: filled, both counted
  const both = arrivalOf('buy', before, snap({ usdc: 6_000_000n, tokens: 1n }))
  assert.equal(both.state, 'filled')
  assert.equal(both.usdc, 1_000_000n)
  // refused at the hub: the dollars come home (as USDC or a claim)
  assert.equal(arrivalOf('buy', before, snap({ usdc: 15_000_000n })).state, 'returned')
  assert.equal(arrivalOf('buy', before, snap({ usdc: 5_000_000n, claim: 10_000_000n })).state, 'returned')
  // spending elsewhere is not an answer
  assert.equal(arrivalOf('buy', before, snap({ usdc: 1n })).state, 'waiting')
})

test('a sell is answered by dollars, or refused with its tokens', () => {
  const before = snap({ tokens: 0n, usdc: 1_000_000n })
  const paid = arrivalOf('sell', before, snap({ usdc: 3_000_000n }))
  assert.equal(paid.state, 'filled')
  assert.equal(paid.usdc, 2_000_000n)
  assert.equal(paid.asClaim, false)
  const claim = arrivalOf('sell', before, snap({ usdc: 1_000_000n, claim: 2_000_000n }))
  assert.equal(claim.state, 'filled')
  assert.equal(claim.asClaim, true)
  assert.equal(arrivalOf('sell', before, snap({ usdc: 1_000_000n, tokens: 9n })).state, 'returned')
  assert.equal(arrivalOf('sell', before, before).state, 'waiting')
})

test('failures are said plainly', () => {
  assert.match(explainSolanaFailure('AccountNotFound'), /no SOL/)
  assert.match(
    explainSolanaFailure({ InstructionError: [1, { Custom: 1 }] }, [
      'Program log: Transfer: insufficient lamports 100, need 2039280',
    ]),
    /Not enough SOL/,
  )
  assert.match(
    explainSolanaFailure({ InstructionError: [1, { Custom: 6018 }] }, [
      'Program log: AnchorError occurred. Error Code: Paused. Error Number: 6018. Error Message: GW: paused.',
    ]),
    /paused/,
  )
  // an unmapped Anchor error keeps its own message
  assert.equal(
    explainSolanaFailure({ InstructionError: [1, { Custom: 6007 }] }, [
      'Program log: AnchorError caused by account: x. Error Code: AccountMismatch. Error Number: 6007. Error Message: GW: account mismatch.',
    ]),
    'Account mismatch.',
  )
  // a custom code alone maps through the declaration order
  assert.equal(GATEWAY_ERRORS[6020 - 6000], 'DepositCap')
  assert.match(explainSolanaFailure({ InstructionError: [1, { Custom: 6020 }] }), /cap/)
  assert.match(
    explainSolanaFailure({ InstructionError: [1, { Custom: 1 }] }, [
      'Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]',
      'Program log: Error: insufficient funds',
    ], 'USDC'),
    /Not enough USDC/,
  )
  assert.match(explainSolanaFailure('BlockhashNotFound'), /try again/)
  // a payer that never received SOL fails before the program runs
  assert.match(explainSolanaFailure('InvalidAccountForFee'), /no SOL/)
  // seen on mainnet: a wallet with SOL and no USDC account
  const noAccount = (a) => [
    'Program log: Instruction: BuyToken',
    `Program log: AnchorError caused by account: ${a}. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: The program expected this account to be already initialized.`,
  ]
  assert.equal(explainSolanaFailure({ InstructionError: [1, { Custom: 3012 }] }, noAccount('user_usdc')), 'This wallet holds no USDC on Solana.')
  assert.equal(
    explainSolanaFailure({ InstructionError: [1, { Custom: 3012 }] }, noAccount('user_token'), '$CANARY'),
    'This wallet holds no $CANARY on Solana.',
  )
})

test('the deadline, the explorer link and the chain id', () => {
  assert.equal(deadlineText(3_600n, 0), '60 min left')
  assert.equal(deadlineText(30n, 0), '30 s left')
  assert.equal(deadlineText(10n, 20_000), 'past its deadline')
  assert.equal(solscanTx('abc', 'devnet'), 'https://solscan.io/tx/abc?cluster=devnet')
  assert.equal(solscanTx('abc', 'mainnet-beta'), 'https://solscan.io/tx/abc')
  assert.equal(standardChain('mainnet-beta'), 'solana:mainnet')
  assert.equal(standardChain('devnet'), 'solana:devnet')
})
