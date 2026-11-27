// Keeps the hub event history (history.mjs) near the chain's head when the
// site is quiet, so the first visitor after a lull does not find it hours
// behind. Bounded like a request: one extension per network per run.
import { getStore } from '@netlify/blobs'
import { warm } from '../lib/history-core.mjs'
import { siteManifest } from '../lib/history-manifest.mjs'

export default async () => {
  const origin = process.env.URL
  if (!origin) return
  const out = await warm({
    store: getStore({ name: 'hub-history', consistency: 'strong' }),
    manifest: (name) => siteManifest(name, origin),
  })
  console.log('history warm', JSON.stringify(out))
}

export const config = { schedule: '*/10 * * * *' }
