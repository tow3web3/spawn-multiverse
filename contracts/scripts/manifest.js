/**
 * READ-ONLY: rewrite the frontend manifest (public/onchain/<profile>.json)
 * from the deployment record and the chains, as a deploy run does at its end
 * (lib-net.js → buildManifest) — without deploying, signing or sending
 * anything. For a change the record or the hub made outside a deploy run:
 * a chain the timelock wired (Solana), a cap set elsewhere.
 *
 *   SPAWN_PROFILE=mainnet npx hardhat run scripts/manifest.js
 *   SPAWN_PROFILE=testnet npx hardhat run scripts/manifest.js
 *   SPAWN_MANIFEST_FILE=/tmp/m.json …   # write elsewhere (a preview)
 */
const { getProfile } = require('../config/profiles')
const { writeManifest } = require('./lib-net')

async function main() {
  const profile = getProfile()
  const manifest = await writeManifest({
    profile,
    stateFile: profile.stateFile,
    manifestFile: profile.manifestFile,
    // no netKey, no signer: every chain is read over its profile RPC
    log: console.log,
  })
  if (!manifest) throw new Error(`no hub pad in ${profile.stateFile}: nothing to describe`)
  for (const c of manifest.chains) {
    console.log(`  ${String(c.label).padStart(2)} ${c.id.padEnd(9)} ${c.kind === 'solana' ? `${c.cluster} program ${c.programId} store ${c.store}` : c.gateway}`)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
