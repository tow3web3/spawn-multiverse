// The network manifests the history function serves, read from the deploy
// it runs in (the same static files the site loads), cached for a minute
// per warm function instance.
const TTL_MS = 60_000
const cache = new Map()

export async function siteManifest(name, origin, fetchImpl = fetch) {
  const url = `${origin}/onchain/${name}.json`
  const hit = cache.get(url)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(3_000) })
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  const value = await res.json()
  cache.set(url, { at: Date.now(), value })
  return value
}
