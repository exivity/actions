// The platform images and attestations of a multi-platform image have no tag of
// their own: the index a tag points at refers to them by digest. An untagged
// version is therefore only a leftover when no remaining tag refers to it.

const INDEX_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]
const MANIFEST_TYPES = [
  ...INDEX_TYPES,
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
]

// A push uploads the manifests of an image before the index that refers to
// them, so a new untagged version can belong to a tag that is about to appear.
const GRACE_PERIOD = 60 * 60 * 1000

export function manifestReader({ org, name, token, fetch = globalThis.fetch }) {
  const repository = `${org}/${name}`.toLowerCase()
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
  const request = async (url, headers) => {
    const response = await fetch(url, { headers })
    // A refusal must not pass for an image that refers to nothing
    if (!response.ok)
      throw new Error(`ghcr.io answered ${response.status} for ${url}`)
    return response.json()
  }
  let pullToken
  return async (digest) => {
    pullToken ??= request(
      `https://ghcr.io/token?service=ghcr.io&scope=repository:${repository}:pull`,
      { authorization: `Basic ${basic}` },
    )
    return request(`https://ghcr.io/v2/${repository}/manifests/${digest}`, {
      authorization: `Bearer ${(await pullToken).token}`,
      accept: MANIFEST_TYPES.join(', '),
    })
  }
}

async function referencedDigests(digests, readManifest) {
  const referenced = new Set()
  const pending = [...digests]
  const seen = new Set(pending)
  while (pending.length) {
    const manifest = await readManifest(pending.pop())
    for (const child of manifest.manifests ?? []) {
      referenced.add(child.digest)
      if (INDEX_TYPES.includes(child.mediaType) && !seen.has(child.digest)) {
        seen.add(child.digest)
        pending.push(child.digest)
      }
    }
  }
  return referenced
}

function pushedRecently(version, now) {
  const pushed = Math.max(
    Date.parse(version.created_at),
    Date.parse(version.updated_at),
  )
  // A date that cannot be read counts as recent
  return !(now - pushed >= GRACE_PERIOD)
}

// Versions carrying the tag come first in `remove`: a run that stops halfway
// then leaves only untagged versions behind, which a later run picks up.
export async function planPurge({
  versions,
  tag,
  readManifest,
  now = Date.now(),
}) {
  const remove = []
  const keep = []
  const remaining = []
  const untagged = []
  for (const version of versions) {
    const tags = version.metadata?.container?.tags || []
    const tagged = `tagged with "${tags.join('","')}"`
    if (tags.includes(tag)) {
      remove.push({ version, reason: `${tagged} matches` })
    } else if (tags.length) {
      remaining.push(version.name)
      keep.push({
        version,
        reason: `${tagged} doesn't match any of the tags to delete`,
      })
    } else if (pushedRecently(version, now)) {
      keep.push({
        version,
        reason: 'is untagged, but was pushed less than an hour ago',
      })
    } else {
      untagged.push(version)
    }
  }

  let referenced
  let unreadable
  if (untagged.length) {
    try {
      referenced = await referencedDigests(remaining, readManifest)
    } catch (error) {
      unreadable = error
    }
  }
  for (const version of untagged) {
    if (unreadable) {
      keep.push({
        version,
        reason: 'is untagged, but the remaining tags could not be read',
      })
    } else if (referenced.has(version.name)) {
      keep.push({
        version,
        reason: 'is untagged, but a remaining tag refers to it',
      })
    } else {
      remove.push({ version, reason: 'is an untagged leftover' })
    }
  }
  return { remove, keep, unreadable }
}
