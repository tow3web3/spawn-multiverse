// Hub event history: every SpawnPad event the site's tape reads, kept in
// Netlify Blobs and extended on each request, so a first page load reads
// only the last minutes of the chain itself instead of the whole history.
//
//   GET /api/history/mainnet | /api/history/testnet  [?since=<block>]
//
// Which pad, chain and first block come from this deploy's own manifest
// (/onchain/<net>.json), never from the request. The rules are in
// ../lib/history-core.mjs; the browser side is src/onchain/history.ts, which
// checks every answer and reads the chain in full when one looks wrong.
import { getStore } from '@netlify/blobs'
import { createHandler } from '../lib/history-core.mjs'
import { siteManifest } from '../lib/history-manifest.mjs'

export default createHandler({
  // strong consistency: each request reads the cursor the last one wrote
  stores: () => ({ history: getStore({ name: 'hub-history', consistency: 'strong' }) }),
  manifest: (name, req) => siteManifest(name, new URL(req.url).origin),
})

export const config = { path: '/api/history/:net' }
