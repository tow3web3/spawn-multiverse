import { useCallback, useEffect, useState } from 'react'
import { useStore, type OpenCheck, type Side, type SolanaExpectation } from '../store'
import { fmtTokens, fmtUsd } from '../lib/format'
import {
  SPL_SCALE,
  arrivalOf,
  deadlineText,
  lamportsToSol,
  minUnitsFrom,
  parseUnits6,
  solscanTx,
  standardChain,
  units6,
  type SolanaSnapshot,
} from '../lib/solanaTrade'
import { connectSolana, disconnectSolana, discoverWallets, restoreSolana, useSolanaWallet, walletId32 } from '../solana/wallet'
import type { Prepared, SolanaBalances, SolanaGateway } from '../solana/gateway'
import { CoinLogo } from './ChainLogos'

const QUICK_USD = [10, 50, 100]
const QUICK_PCT = [25, 50, 75, 100]
const QUICK_BPS = [50, 100, 200, 500]
/** The user account a first send opens, and an associated token account:
 * rent on Solana's current schedule (~0.0026 + ~0.002 SOL). */
const FIRST_RENT_SOL = 0.0047

const shortKey = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`
const sol = (lamports: bigint, dp = 4) => `${lamportsToSol(lamports).toFixed(dp)} SOL`

/** An order on its way to the hub and back: what to compare against. */
interface Pending {
  side: Side
  before: SolanaSnapshot
  signature: string
  deadline: bigint
  /** What was sent, for the words. */
  usd: number
  tokens: number
}

type Msg = { tone: 'ok' | 'bad' | 'neutral'; text: string; link?: string }

/**
 * Trading FROM SOLANA, on the token page: a Solana wallet (Phantom or any
 * Wallet Standard wallet) signs; the order crosses LayerZero to the hub and
 * its answer comes back in a minute or two — tokens minted to the wallet, or
 * USDC paid to it (a claim when the vault is short). Every transaction is
 * simulated first; a failing one is explained and never offered to sign.
 *
 * The gateway client (web3.js + solana/app/src) loads only when this panel
 * mounts — the rest of the site never downloads it.
 */
export function SolanaTrade({
  num,
  ticker,
  side,
  unavailable,
}: {
  num: number
  ticker: string
  side: Side
  /** Not tradable here yet: still arriving, or never sent (open it). */
  unavailable?: 'arriving' | 'closed' | 'failed'
}) {
  const { onchain, creatures } = useStore()
  const solInfo = onchain?.solana
  const hubToken = onchain?.contracts?.[num]?.hub
  const { wallet, wallets } = useSolanaWallet()
  const c = creatures.find((x) => x.num === num)

  const [gw, setGw] = useState<SolanaGateway | null>(null)
  const [gwErr, setGwErr] = useState<string | null>(null)
  const [bal, setBal] = useState<SolanaBalances | null>(null)
  const [fee, setFee] = useState<{ trade: bigint; open: bigint } | null>(null)
  const [usdStr, setUsdStr] = useState('50')
  const [pct, setPct] = useState(50)
  const [customBps, setCustomBps] = useState('')
  const [exp, setExp] = useState<SolanaExpectation | null>(null)
  const [step, setStep] = useState<string | null>(null)
  const [msg, setMsg] = useState<Msg | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const [openCheck, setOpenCheck] = useState<OpenCheck | null>(null)
  const [opening, setOpening] = useState<{ signature: string } | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const slippageBps = onchain?.slippage?.bps ?? 200
  const cluster = solInfo?.cluster ?? 'devnet'
  const chain = standardChain(cluster)
  const explorer = solInfo?.explorer ?? 'https://solscan.io'
  const risk = onchain?.risk

  /* ------------------------------- loading ------------------------------- */

  useEffect(() => {
    discoverWallets()
    void restoreSolana()
  }, [])

  useEffect(() => {
    if (!solInfo) return
    let stale = false
    setGwErr(null)
    import('../solana/gateway')
      .then((m) => m.loadGateway({ rpc: solInfo.rpc, programId: solInfo.programId, cluster: solInfo.cluster }))
      .then((g) => !stale && setGw(g))
      .catch((e) => !stale && setGwErr(e instanceof Error ? e.message : String(e)))
    return () => {
      stale = true
    }
  }, [solInfo?.rpc, solInfo?.programId, solInfo?.cluster])

  const refresh = useCallback(async () => {
    if (!gw || !wallet || !hubToken) return null
    try {
      const b = await gw.balances(wallet.address, hubToken)
      setBal(b)
      return b
    } catch {
      return null
    }
  }, [gw, wallet, hubToken])

  // balances: now, and every 20 s while the panel is up
  useEffect(() => {
    setBal(null)
    if (!gw || !wallet || !hubToken) return
    void refresh()
    const t = setInterval(() => void refresh(), 20_000)
    return () => clearInterval(t)
  }, [gw, wallet, hubToken, refresh])

  // the LayerZero fee of a trade and of an open, once per load
  useEffect(() => {
    if (!gw) return
    let stale = false
    void Promise.all([gw.quoteBuy(wallet?.address ?? null), gw.quoteOpen(wallet?.address ?? null)])
      .then(([trade, open]) => !stale && setFee({ trade, open }))
      .catch(() => undefined)
    return () => {
      stale = true
    }
  }, [gw, wallet?.address])

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    setMsg(null)
    setPending(null)
    setOpening(null)
  }, [num])

  /* ------------------------------ the amounts ----------------------------- */

  const usdcUnits = parseUnits6(usdStr)
  const sellUnits = bal ? (pct >= 100 ? bal.tokens : (bal.tokens * BigInt(pct)) / 100n) : 0n
  const amountUnits = side === 'buy' ? usdcUnits : sellUnits
  const actor = wallet ? walletId32(wallet.address) : (`0x${'00'.repeat(32)}` as `0x${string}`)

  // what the hub does with it — read fresh from the hub, a moment after typing
  useEffect(() => {
    setExp(null)
    if (!onchain?.solanaHub || amountUnits <= 0n) return
    let stale = false
    const t = setTimeout(() => {
      void onchain.solanaHub!
        .expect(num, side, amountUnits * SPL_SCALE, actor)
        .then((e) => !stale && setExp(e))
        .catch(() => undefined)
    }, 350)
    return () => {
      stale = true
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [num, side, amountUnits, actor, c?.price])

  const minUnits = exp ? minUnitsFrom(exp.expected, slippageBps) : 0n
  const genesisOn = !!exp && exp.genesis.endsAt > now
  const capUsedUp = side === 'buy' && !!exp && exp.spendWei === 0n && amountUnits > 0n

  /* -------------------------------- watching ------------------------------ */

  // an order crossing: compare the wallet with what it was right after the
  // send, every 6 s, until the answer is there (or well past the deadline)
  useEffect(() => {
    if (!pending || !gw || !wallet || !hubToken) return
    let stopped = false
    const tick = async () => {
      if (stopped) return
      const b = await refresh()
      if (!b || stopped) return
      const a = arrivalOf(pending.side, pending.before, b)
      if (a.state === 'waiting') {
        if (Date.now() / 1000 > Number(pending.deadline) + 1_800) {
          setMsg({
            tone: 'bad',
            text: 'NO ANSWER FROM THE HUB YET, HALF AN HOUR PAST THE ORDER’S DEADLINE. FOLLOW IT ON LAYERZERO SCAN — A LATE ORDER COMES BACK WHOLE.',
            link: `https://${cluster === 'mainnet-beta' ? '' : 'testnet.'}layerzeroscan.com/tx/${pending.signature}`,
          })
          setPending(null)
        }
        return
      }
      const extra = (a.parkedE18 > 0n ? ' (PARKED: CLAIM IT BELOW)' : '') + (a.claim > 0n ? ` · ${fmtUsd(units6(a.claim))} AS A CLAIM (REDEEM BELOW)` : '')
      if (a.state === 'filled') {
        setMsg({
          tone: 'ok',
          text:
            pending.side === 'buy'
              ? `✓ ARRIVED: ${fmtTokens(units6(a.tokens) + Number(a.parkedE18) / 1e18)} $${ticker} IN YOUR SOLANA WALLET${a.usdc > 0n ? ` + ${fmtUsd(units6(a.usdc))} USDC REFUNDED` : ''}${extra}`
              : `✓ ARRIVED: ${fmtUsd(units6(a.usdc + a.claim))} USDC FOR YOUR ${fmtTokens(pending.tokens)} $${ticker}${extra}`,
        })
      } else {
        setMsg({
          tone: 'neutral',
          text:
            pending.side === 'buy'
              ? `THE HUB REFUSED IT (THE PRICE MOVED PAST YOUR MINIMUM, OR THE ORDER WAS LATE): YOUR ${fmtUsd(units6(a.usdc + a.claim))} USDC CAME BACK${a.claim > 0n ? ' AS A CLAIM' : ''}. ONLY THE NETWORK FEE WAS SPENT.`
              : `THE HUB REFUSED IT (UNDER YOUR MINIMUM, OR LATE): YOUR ${fmtTokens(units6(a.tokens) + Number(a.parkedE18) / 1e18)} $${ticker} CAME BACK. ONLY THE NETWORK FEE WAS SPENT.`,
        })
      }
      setPending(null)
    }
    const t = setInterval(() => void tick(), 6_000)
    return () => {
      stopped = true
      clearInterval(t)
    }
  }, [pending, gw, wallet, hubToken, refresh, ticker, cluster])

  // an open crossing: the replica's mint appears when the hub's SYNC lands
  useEffect(() => {
    if (!opening || !gw || !hubToken) return
    const t = setInterval(async () => {
      const b = wallet ? await refresh() : await gw.balances(gw.client.pdas.gasTank.toBase58(), hubToken).catch(() => null)
      if (b?.replicaOpen) {
        setMsg({ tone: 'ok', text: `✓ $${ticker} IS OPEN ON SOLANA — TRADE IT HERE NOW.` })
        setOpening(null)
      }
    }, 8_000)
    return () => clearInterval(t)
  }, [opening, gw, wallet, hubToken, refresh, ticker])

  // closed here: would the hub open it right now?
  // (the wallet's own read is fresher than the page's 30 s poll)
  const closed = bal ? !bal.replicaOpen && unavailable !== 'arriving' : unavailable === 'closed'
  useEffect(() => {
    setOpenCheck(null)
    if (!closed || !onchain?.solanaHub) return
    let stale = false
    void onchain.solanaHub.checkOpen(num).then((v) => !stale && setOpenCheck(v))
    return () => {
      stale = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closed, num])

  /* -------------------------------- actions ------------------------------- */

  const cleared = () => {
    if (risk && !risk.accepted) {
      risk.show()
      return false
    }
    return true
  }

  const connect = async (name?: string) => {
    setMsg(null)
    try {
      await connectSolana(name)
    } catch (e) {
      setMsg({ tone: 'bad', text: (e instanceof Error ? e.message : 'The wallet did not connect.').toUpperCase() })
    }
  }

  /** Simulate, then sign, then confirm. Returns the confirmed send, or
   * null after saying why it stopped. */
  const run = async (what: string, prepare: () => Promise<Prepared>) => {
    if (!gw || !wallet) return null
    setMsg(null)
    try {
      setStep('✳ SIMULATING…')
      const p = await prepare()
      if (!p.sim.ok) {
        setMsg({ tone: 'bad', text: `SIMULATION FAILED — NOTHING WAS SIGNED. ${(p.sim.reason ?? '').toUpperCase()}` })
        return null
      }
      setStep(`✳ APPROVE IN ${wallet.name.toUpperCase()}…`)
      const sent = await gw.send(wallet, p, chain)
      return { p, sent }
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e)
      const declined = /reject|denied|cancel|declin/i.test(why)
      setMsg({ tone: declined ? 'neutral' : 'bad', text: declined ? `${what} DECLINED IN THE WALLET — NOTHING WAS SENT.` : `${what} FAILED — ${why.toUpperCase().slice(0, 220)}` })
      return null
    } finally {
      setStep(null)
    }
  }

  const doTrade = async () => {
    if (!gw || !wallet || !hubToken || !onchain?.solanaHub || step || pending) return
    if (!cleared()) return
    setMsg(null)
    // the hub's figures, read again right before signing
    setStep('✳ READING THE HUB…')
    let e: SolanaExpectation | null = null
    try {
      e = await onchain.solanaHub.expect(num, side, amountUnits * SPL_SCALE, actor)
    } catch {
      e = null
    }
    setStep(null)
    if (!e) return setMsg({ tone: 'bad', text: 'THE HUB DID NOT ANSWER — TRY AGAIN IN A MOMENT.' })
    let usdcIn = amountUnits
    if (side === 'buy') {
      // FAIR GENESIS: a buy the window cap would cut is sized down to what
      // the hub takes, so nothing rides out only to come back
      const spend = e.spendWei / SPL_SCALE
      if (spend <= 0n) return setMsg({ tone: 'bad', text: 'FAIR GENESIS: THIS WALLET HAS USED ITS CAP FOR THE OPENING WINDOW. BUY AGAIN WHEN IT CLOSES.' })
      if (spend < usdcIn) {
        usdcIn = spend
        e = (await onchain.solanaHub.expect(num, side, usdcIn * SPL_SCALE, actor)) ?? e
      }
    }
    const min = minUnitsFrom(e.expected, slippageBps)
    if (min <= 0n) return setMsg({ tone: 'bad', text: 'TOO SMALL: THE MINIMUM WOULD ROUND TO NOTHING ON SOLANA. TRADE A LITTLE MORE.' })
    const r = await run(side === 'buy' ? 'BUY' : 'SELL', () =>
      side === 'buy' ? gw.prepareBuy(wallet.address, hubToken, usdcIn, min) : gw.prepareSell(wallet.address, hubToken, amountUnits, min, ticker),
    )
    if (!r) return
    const after = (await refresh()) ?? bal
    setPending({
      side,
      before: after ?? { usdc: 0n, tokens: 0n, claim: 0n, parkedE18: 0n },
      signature: r.sent.signature,
      deadline: r.sent.deadline ?? r.p.deadline,
      usd: units6(usdcIn),
      tokens: units6(amountUnits),
    })
    setMsg({
      tone: 'ok',
      text:
        side === 'buy'
          ? `${fmtUsd(units6(usdcIn))} USDC SENT FROM SOLANA FOR ≥ ${fmtTokens(units6(min))} $${ticker} — CROSSING TO THE HUB AND BACK, ARRIVES IN ~1–2 MIN.`
          : `${fmtTokens(units6(amountUnits))} $${ticker} SENT FROM SOLANA FOR ≥ ${fmtUsd(units6(min))} USDC — CROSSING TO THE HUB AND BACK, ARRIVES IN ~1–2 MIN.`,
      link: solscanTx(r.sent.signature, cluster, explorer),
    })
  }

  const doOpen = async () => {
    if (!gw || !wallet || !hubToken || step) return
    if (!cleared()) return
    const r = await run('OPEN', () => gw.prepareOpen(wallet.address, hubToken))
    if (!r) return
    setOpening({ signature: r.sent.signature })
    setMsg({
      tone: 'ok',
      text: `OPEN REQUEST SENT FROM SOLANA — $${ticker} ARRIVES WITH THE HUB'S REPLY IN ~1–2 MIN. THIS PAGE WATCHES FOR IT.`,
      link: solscanTx(r.sent.signature, cluster, explorer),
    })
  }

  const doRedeem = async () => {
    if (!gw || !wallet || !bal || step) return
    const units = bal.claim < bal.vault ? bal.claim : bal.vault
    if (units <= 0n) return
    const r = await run('REDEEM', () => gw.prepareRedeem(wallet.address, units))
    if (!r) return
    await refresh()
    setMsg({ tone: 'ok', text: `✓ REDEEMED ${fmtUsd(units6(units))} USDC INTO YOUR SOLANA WALLET.`, link: solscanTx(r.sent.signature, cluster, explorer) })
  }

  const doClaimParked = async () => {
    if (!gw || !wallet || !hubToken || step) return
    const r = await run('CLAIM', () => gw.prepareClaimParked(wallet.address, hubToken))
    if (!r) return
    await refresh()
    setMsg({ tone: 'ok', text: `✓ YOUR PARKED $${ticker} IS IN YOUR SOLANA WALLET.`, link: solscanTx(r.sent.signature, cluster, explorer) })
  }

  /* --------------------------------- view --------------------------------- */

  if (!solInfo) return null
  const paused = !!gw?.store.paused
  const hubPaused = !!onchain?.hubPaused
  const buyClosed = side === 'buy' && (paused || hubPaused)
  const noSol = !!bal && bal.lamports === 0n
  const short =
    !!bal &&
    amountUnits > 0n &&
    (side === 'buy' ? bal.usdc < amountUnits : bal.tokens <= 0n)
  const tradeFee = fee?.trade ?? null
  const ttlMin = gw ? Math.round(gw.store.orderTtl / 60) : 60

  return (
    <div data-testid="solana-trade" className="mt-3">
      {/* the wallet */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-ink bg-[#f3ecff] px-3 py-2">
        {wallet ? (
          <>
            <span className="font-mono text-[10px] font-bold" data-testid="sol-wallet">
              ◎ {wallet.name.toUpperCase()} · {shortKey(wallet.address)}
              {cluster !== 'mainnet-beta' && <span className="ml-1.5 rounded bg-ink px-1 text-[8px] text-lime">{cluster.toUpperCase()}</span>}
            </span>
            <button
              type="button"
              onClick={() => void disconnectSolana()}
              className="rounded-md border-2 border-ink bg-white px-2 py-0.5 font-mono text-[9px] font-bold hover:bg-candy"
            >
              DISCONNECT
            </button>
          </>
        ) : wallets.length ? (
          <>
            <span className="font-mono text-[10px] font-bold opacity-70">TRADE FROM SOLANA WITH</span>
            <span className="flex flex-wrap gap-1.5">
              {wallets.map((w) => (
                <button
                  key={w.name}
                  type="button"
                  onClick={() => void connect(w.name)}
                  data-testid="sol-connect"
                  className="inline-flex items-center gap-1.5 rounded-lg border-2 border-ink bg-white px-2.5 py-1 font-mono text-[10px] font-bold shadow-brutal-sm transition hover:-translate-y-0.5 hover:bg-lime"
                >
                  {w.icon && <img src={w.icon} alt="" className="h-4 w-4 rounded" />}
                  {w.name.toUpperCase()}
                </button>
              ))}
            </span>
          </>
        ) : (
          <span className="font-mono text-[10px] font-bold leading-relaxed">
            NO SOLANA WALLET IN THIS BROWSER.{' '}
            <a href="https://phantom.com/download" target="_blank" rel="noopener noreferrer" className="underline">
              INSTALL PHANTOM ↗
            </a>{' '}
            (OR SOLFLARE, BACKPACK — ANY SOLANA WALLET), THEN RELOAD.
          </span>
        )}
      </div>

      {gwErr && (
        <p className="mt-1.5 font-mono text-[9px] font-bold tracking-wide text-down">
          SOLANA'S RPC DID NOT ANSWER ({gwErr.slice(0, 80).toUpperCase()}). RELOAD IN A MOMENT.
        </p>
      )}

      {/* what the wallet holds on Solana */}
      {wallet && (
        <div className="mt-2 grid grid-cols-3 gap-1.5" data-testid="sol-balances">
          {[
            ['SOL', bal ? lamportsToSol(bal.lamports).toFixed(4) : '…', 'sol'],
            ['USDC', bal ? fmtUsd(units6(bal.usdc)) : '…', 'usdc'],
            [`$${ticker}`, bal ? fmtTokens(units6(bal.tokens)) : '…', null],
          ].map(([l, v, coin]) => (
            <div key={l} className="rounded-lg border-2 border-ink/20 bg-cream/60 px-2 py-1">
              <p className="flex items-center gap-1 font-mono text-[8px] font-bold tracking-wide opacity-50">
                {coin && <CoinLogo id={coin as 'usdc' | 'sol'} size={10} />}
                {l}
              </p>
              <p className="font-mono text-[11px] font-bold">{v}</p>
            </div>
          ))}
        </div>
      )}

      {/* a claim (a payout the vault could not make) and a parked delivery */}
      {wallet && bal && bal.claim > 0n && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-ink bg-lime/40 px-3 py-2" data-testid="sol-claim">
          <div>
            <p className="font-mono text-[8.5px] font-bold tracking-wide opacity-55">YOUR USDC CLAIM ON SOLANA</p>
            <p className="font-mono text-[13px] font-bold">{fmtUsd(units6(bal.claim))}</p>
            <p className="font-mono text-[8px] font-bold tracking-wide opacity-50">
              {bal.vault >= bal.claim
                ? 'THE VAULT HOLDS IT: REDEEM IT INTO YOUR WALLET'
                : `THE VAULT HOLDS ${fmtUsd(units6(bal.vault))} RIGHT NOW: REDEEM THAT, OR MOVE THE CLAIM TO ANOTHER CHAIN`}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void doRedeem()}
            disabled={!!step || bal.vault === 0n}
            data-testid="sol-redeem"
            className="rounded-xl border-3 border-ink bg-white px-4 py-2 font-mono text-[10px] font-bold shadow-brutal-sm transition hover:-translate-y-0.5 hover:bg-lime disabled:opacity-40"
          >
            REDEEM {fmtUsd(units6(bal.claim < bal.vault ? bal.claim : bal.vault))} ↓
          </button>
        </div>
      )}
      {wallet && bal && bal.parkedE18 > 0n && bal.replicaOpen && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-ink bg-tang px-3 py-2">
          <div>
            <p className="font-mono text-[8.5px] font-bold tracking-wide opacity-60">PARKED ON SOLANA — YOURS TO CLAIM</p>
            <p className="font-mono text-[13px] font-bold">
              {fmtTokens(Number(bal.parkedE18) / 1e18)} ${ticker}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void doClaimParked()}
            disabled={!!step}
            className="rounded-xl border-3 border-ink bg-white px-4 py-2 font-mono text-[10px] font-bold shadow-brutal-sm transition hover:-translate-y-0.5 hover:bg-lime disabled:opacity-40"
          >
            CLAIM ↓
          </button>
        </div>
      )}

      {/* not open on Solana: the open is the whole offer */}
      {closed && !opening ? (
        <div className="mt-3 rounded-xl border-3 border-ink bg-candy/60 p-3" data-testid="sol-open">
          <p className="font-mono text-[11px] font-bold tracking-wide">🚪 ${ticker} IS NOT OPEN ON SOLANA YET</p>
          <p className="mt-1 font-mono text-[9px] font-bold leading-relaxed tracking-wide opacity-75">
            ITS LAUNCH DID NOT REACH SOLANA, SO THERE IS NOTHING TO TRADE HERE YET. OPEN IT: YOU PAY THE LAYERZERO ROUND
            TRIP IN SOL, THE HUB SENDS ${ticker} BACK IN ~1–2 MIN (ITS REPLY BRINGS THE RENT OF THE NEW TOKEN), AND IT IS
            TRADABLE ON SOLANA FOR EVERYONE.
          </p>
          {openCheck === null ? (
            <p className="mt-2 font-mono text-[9px] font-bold opacity-50">✳ ASKING THE HUB…</p>
          ) : !openCheck.ok ? (
            <p className="mt-2 font-mono text-[9px] font-bold tracking-wide text-down">{openCheck.reason.toUpperCase()}</p>
          ) : (
            <>
              <p className="mt-2 font-mono text-[9px] font-bold tracking-wide">
                <CoinLogo id="sol" size={12} className="-mt-0.5 mr-1" />
                NETWORK FEE {fee ? `≈ ${sol(fee.open)}` : '…'} + A FRACTION OF A CENT OF GAS
              </p>
              <button
                type="button"
                onClick={() => (wallet ? void doOpen() : void connect())}
                disabled={!!step || paused || hubPaused}
                data-testid="sol-open-button"
                className="mt-2 w-full rounded-xl border-3 border-ink bg-white px-4 py-2.5 font-mono text-[11px] font-bold shadow-brutal-sm transition hover:-translate-y-0.5 hover:bg-lime disabled:opacity-40"
              >
                {step ?? (wallet ? `OPEN $${ticker} ON SOLANA ↗` : '◎ CONNECT A SOLANA WALLET')}
              </button>
              {(paused || hubPaused) && (
                <p className="mt-1 font-mono text-[9px] font-bold text-down">⏸ {hubPaused ? 'THE HUB' : 'THE SOLANA GATEWAY'} IS PAUSED — OPENS ARE CLOSED.</p>
              )}
            </>
          )}
        </div>
      ) : opening ? (
        <p className="mt-3 rounded-xl border-2 border-dashed border-ink/50 bg-cream px-3 py-2 font-mono text-[10px] font-bold">
          ⏱ ${ticker} IS ON ITS WAY TO SOLANA — THE HUB'S REPLY LANDS IN ~1–2 MIN.
        </p>
      ) : unavailable === 'arriving' ? (
        <p className="mt-3 font-mono text-[9px] font-bold tracking-wide text-down">
          ${ticker} HAS NOT REACHED SOLANA YET — ITS CREATION MESSAGE IS STILL CROSSING. GIVE IT A MINUTE.
        </p>
      ) : (
        <>
          {side === 'buy' ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 rounded-xl border-3 border-ink bg-cream/60 px-3 py-2">
                <CoinLogo id="usdc" size={15} />
                <span className="font-mono text-[13px] font-bold opacity-50">$</span>
                <input
                  value={usdStr}
                  onChange={(e) => setUsdStr(e.target.value.replace(/[^0-9.]/g, ''))}
                  inputMode="decimal"
                  className="w-24 bg-transparent font-mono text-[13px] font-bold outline-none"
                  aria-label="Amount in USDC on Solana"
                  data-testid="sol-usd"
                />
              </div>
              {QUICK_USD.map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setUsdStr(String(v))}
                  className="rounded-lg border-2 border-ink bg-white px-2.5 py-1.5 font-mono text-[10px] font-bold transition hover:bg-lime"
                >
                  ${v}
                </button>
              ))}
              <button
                type="button"
                onClick={() => bal && setUsdStr((Math.floor(units6(bal.usdc) * 100) / 100).toFixed(2))}
                className="rounded-lg border-2 border-ink bg-white px-2.5 py-1.5 font-mono text-[10px] font-bold transition hover:bg-lime"
              >
                MAX
              </button>
            </div>
          ) : (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {QUICK_PCT.map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setPct(v)}
                  className={`rounded-lg border-2 border-ink px-3 py-1.5 font-mono text-[10px] font-bold transition ${
                    pct === v ? 'bg-candy shadow-brutal-sm' : 'bg-white hover:bg-candy/50'
                  }`}
                >
                  {v}%
                </button>
              ))}
              <span className="font-mono text-[10px] font-bold opacity-55">
                = {fmtTokens(units6(sellUnits))} ${ticker}
                {bal && bal.tokens > 0n ? ` OF YOUR ${fmtTokens(units6(bal.tokens))} ON SOLANA` : ''}
              </span>
              {wallet && bal && bal.tokens <= 0n && (
                <span className="basis-full font-mono text-[9px] font-bold tracking-wide text-down">
                  THIS SOLANA WALLET HOLDS NO ${ticker}.
                </span>
              )}
            </div>
          )}

          {/* the hub's arithmetic, and the minimum the order insists on */}
          <p className="mt-2.5 font-mono text-[10px] font-bold tracking-wide opacity-70" data-testid="sol-quote">
            {exp && amountUnits > 0n
              ? side === 'buy'
                ? `≈ ${fmtTokens(Number(exp.expected) / 1e18)} $${ticker}${exp.feeBps > 100 ? ` · FEE ${(exp.feeBps / 100).toFixed(1)}%` : ''}${
                    exp.clampedWei > 0n && exp.spendWei > 0n ? ` · ONLY ${fmtUsd(Number(exp.spendWei) / 1e18)} GOES IN (FAIR GENESIS CAP)` : ''
                  }`
                : `≈ ${fmtUsd(Number(exp.expected) / 1e18)} USDC BACK, NET OF THE 1% FEE`
              : amountUnits > 0n
                ? '✳ ASKING THE HUB…'
                : '—'}
          </p>
          {amountUnits > 0n && (
            <div className="mt-1.5 rounded-lg border-2 border-ink/20 bg-cream/60 px-2.5 py-1.5" data-testid="sol-protection">
              {capUsedUp ? (
                <p className="font-mono text-[9px] font-bold tracking-wide text-down">
                  🛡 FAIR GENESIS: THIS WALLET HAS USED ITS ${exp?.genesis.capUsd.toFixed(0)} CAP FOR THE OPENING WINDOW — NOTHING WOULD BE BOUGHT.
                </p>
              ) : (
                <>
                  <p className="font-mono text-[9px] font-bold tracking-wide">
                    🛡 YOU RECEIVE AT LEAST{' '}
                    <span data-testid="sol-min">
                      {exp ? (side === 'buy' ? `${fmtTokens(units6(minUnits))} $${ticker}` : `${fmtUsd(units6(minUnits))} USDC`) : '…'}
                    </span>{' '}
                    — OR THE HUB REFUSES IT AND {side === 'buy' ? 'YOUR USDC COMES' : `YOUR $${ticker} COMES`} BACK WHOLE: ALL OR
                    NOTHING, ONLY THE NETWORK FEE IS SPENT. THE ORDER IS GOOD FOR {ttlMin >= 60 && ttlMin % 60 === 0 ? `${ttlMin / 60} H` : `${ttlMin} MIN`}.
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[9px] font-bold opacity-55">TOLERANCE</span>
                    {QUICK_BPS.map((b) => (
                      <button
                        key={b}
                        type="button"
                        onClick={() => {
                          setCustomBps('')
                          onchain?.slippage?.set(b)
                        }}
                        aria-pressed={slippageBps === b}
                        className={`rounded-md border-2 border-ink px-2 py-0.5 font-mono text-[9px] font-bold transition ${
                          slippageBps === b ? 'bg-ink text-lime' : 'bg-white hover:bg-lime'
                        }`}
                      >
                        {b / 100}%
                      </button>
                    ))}
                    <span className="inline-flex items-center gap-0.5 rounded-md border-2 border-ink bg-white px-1.5 py-0.5 font-mono text-[9px] font-bold">
                      <input
                        value={customBps}
                        onChange={(e) => {
                          const v = e.target.value.replace(/[^0-9.]/g, '')
                          setCustomBps(v)
                          const p = Number.parseFloat(v)
                          if (p >= 0.1 && p <= 50) onchain?.slippage?.set(Math.round(p * 100))
                        }}
                        placeholder={String(slippageBps / 100)}
                        inputMode="decimal"
                        aria-label="Custom tolerance in percent"
                        className="w-8 bg-transparent text-right outline-none placeholder:opacity-40"
                      />
                      %
                    </span>
                  </div>
                </>
              )}
            </div>
          )}
          {genesisOn && side === 'buy' && exp && (
            <p className="mt-1 font-mono text-[9px] font-bold tracking-wide text-down">
              🛡 FAIR GENESIS: {(exp.feeBps / 100).toFixed(1)}% FEE RIGHT NOW · ${exp.genesis.capUsd.toFixed(0)} MAX PER WALLET IN THE WINDOW
              {exp.genesis.spentUsd > 0 ? ` (${fmtUsd(exp.genesis.spentUsd)} USED)` : ''}
            </p>
          )}

          <ul className="mt-1.5 space-y-0.5 font-mono text-[9px] font-bold leading-relaxed tracking-wide" data-testid="sol-notes">
            <li>
              ⏱ FROM SOLANA THE ORDER CROSSES TO THE HUB AND BACK: IT ARRIVES IN ~1–2 MIN —{' '}
              {side === 'buy' ? `$${ticker} MINTED TO YOUR WALLET` : 'USDC PAID TO YOUR WALLET (A CLAIM TO REDEEM IF THE SOLANA VAULT IS SHORT)'}.
            </li>
            <li>
              <CoinLogo id="sol" size={11} className="-mt-0.5 mr-1" />
              NETWORK FEE {tradeFee !== null ? `≈ ${sol(tradeFee)}` : '…'} + GAS · PAYS THE LAYERZERO ROUND TRIP, NOT REFUNDABLE
              {bal && !bal.userAccount ? ` · YOUR FIRST TRADE ALSO OPENS YOUR SOLANA ACCOUNTS (≈ ${FIRST_RENT_SOL} SOL OF RENT)` : ''}
            </li>
          </ul>

          {buyClosed && (
            <p className="mt-1 font-mono text-[9px] font-bold tracking-wide text-down">
              ⏸ {hubPaused ? 'THE HUB IS PAUSED' : 'THE SOLANA GATEWAY IS PAUSED'} — NEW BUYS ARE CLOSED. SELLING STAYS OPEN.
            </p>
          )}
          {wallet && noSol && (
            <p className="mt-1 font-mono text-[9px] font-bold tracking-wide text-down" data-testid="sol-no-sol">
              THIS WALLET HAS NO SOL{cluster !== 'mainnet-beta' ? ` ON ${cluster.toUpperCase()}` : ''}: THE FEES ARE PAID IN SOL.
            </p>
          )}
          {wallet && short && !noSol && side === 'buy' && (
            <p className="mt-1 font-mono text-[9px] font-bold tracking-wide text-down">
              THIS WALLET HOLDS {fmtUsd(units6(bal!.usdc))} USDC ON SOLANA — LESS THAN THAT.
            </p>
          )}

          <button
            type="button"
            onClick={() => (wallet ? void doTrade() : void connect())}
            disabled={
              !!step ||
              !!pending ||
              (!!wallet && (amountUnits <= 0n || buyClosed || capUsedUp || !gw || (side === 'sell' && !!bal && bal.tokens <= 0n)))
            }
            data-testid="sol-trade-button"
            className={`mt-3 w-full rounded-xl border-3 border-ink px-6 py-3 font-mono text-[13px] font-bold tracking-wide shadow-brutal transition hover:-translate-y-0.5 hover:shadow-brutal-lg active:translate-y-0 active:shadow-brutal disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-brutal ${
              side === 'buy' ? 'bg-lime' : 'bg-candy'
            }`}
          >
            {step ??
              (pending
                ? `⏱ ON ITS WAY — ${deadlineText(pending.deadline, now).toUpperCase()} ON THE ORDER`
                : !wallet
                  ? '◎ CONNECT A SOLANA WALLET'
                  : side === 'buy'
                    ? `BUY $${ticker} ON SOLANA ↗`
                    : `SELL $${ticker} ON SOLANA ↘`)}
          </button>
        </>
      )}

      {msg && (
        <p
          className={`mt-2 text-center font-mono text-[10px] font-bold tracking-wide ${
            msg.tone === 'ok' ? 'text-up' : msg.tone === 'neutral' ? 'rounded-lg border-2 border-ink bg-cream px-2 py-1.5' : 'text-down'
          }`}
          data-testid="sol-msg"
        >
          {msg.text}
          {msg.link && (
            <>
              {' '}
              <a href={msg.link} target="_blank" rel="noopener noreferrer" className="underline">
                VIEW ↗
              </a>
            </>
          )}
        </p>
      )}
    </div>
  )
}
