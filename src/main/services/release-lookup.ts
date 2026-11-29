/**
 * The latest release without GitHub's API. The API allows 60 requests an hour per IP to anyone not
 * signed in, and a connection shared with others (an ISP's CGNAT, a household, other programs) can
 * use them up: the update then failed with "GitHub respondió 403". The release web pages aren't
 * limited that way: /releases/latest redirects to the newest tag, and the tag's asset list carries
 * each file's download link and SHA-256. Pure parsing here, so it can be tested offline.
 */

export interface ReleaseAsset {
  name: string
  size: number
  browser_download_url: string
  digest?: string | null
}

/** "https://github.com/o/r/releases/tag/v1.0.7" -> "v1.0.7" */
export function tagFromReleaseUrl(url: string): string | null {
  const m = /\/releases\/tag\/([^/?#]+)/.exec(url)
  return m ? decodeURIComponent(m[1]) : null
}

/** Each file in the tag's asset list (the HTML GitHub loads under a release), with its SHA-256 */
export function parseExpandedAssets(html: string, repo: string, tag: string): ReleaseAsset[] {
  const prefix = `/${repo}/releases/download/${tag}/`
  const assets: ReleaseAsset[] = []
  const seen = new Set<string>()
  const link = new RegExp(`href="${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^"]+)"`, 'g')
  let m: RegExpExecArray | null
  while ((m = link.exec(html))) {
    const name = decodeURIComponent(m[1])
    if (seen.has(name)) continue
    seen.add(name)
    // The digest shown with this file: the first one after its link, before the next file's link
    const rest = html.slice(m.index + m[0].length)
    const next = rest.search(new RegExp(`href="${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    const digest = /sha256:[0-9a-f]{64}/i.exec(next >= 0 ? rest.slice(0, next) : rest)?.[0] ?? null
    assets.push({ name, size: 0, browser_download_url: `https://github.com${prefix}${encodeURIComponent(name)}`, digest })
  }
  return assets
}
