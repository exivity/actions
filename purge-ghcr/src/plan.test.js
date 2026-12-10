import assert from 'node:assert/strict'
import { test } from 'node:test'
import { manifestReader, planPurge } from './plan.js'

const IMAGE = 'application/vnd.oci.image.manifest.v1+json'
const INDEX = 'application/vnd.oci.image.index.v1+json'
const now = Date.parse('2026-06-01T12:00:00Z')
const minutesAgo = (minutes) => new Date(now - minutes * 60000).toISOString()
const version = (id, tags = [], pushed = minutesAgo(24 * 60)) => ({
  id,
  name: `sha256:${id}`,
  created_at: pushed,
  updated_at: pushed,
  metadata: { container: { tags } },
})
const index = (...ids) => ({
  manifests: ids.map((id) => ({ mediaType: IMAGE, digest: `sha256:${id}` })),
})
const registry = (manifests) => async (digest) => {
  if (!(digest in manifests)) throw new Error(`no manifest for ${digest}`)
  return manifests[digest]
}
const ids = (entries) => entries.map(({ version }) => version.id)

test('untagged versions are deleted unless a remaining tag refers to them', async () => {
  const { remove, keep, unreadable } = await planPurge({
    tag: 'my-branch',
    now,
    versions: [
      version(7),
      version(1, ['main']),
      version(2),
      version(3),
      version(4, ['my-branch']),
      version(5),
      version(6),
    ],
    // The image to delete is not read: what only it refers to goes with it
    readManifest: registry({ 'sha256:1': index(2, 3) }),
  })
  assert.equal(unreadable, undefined)
  assert.deepEqual(ids(remove), [4, 7, 5, 6])
  assert.deepEqual(ids(keep), [1, 2, 3])
})
test('an index inside an index is followed', async () => {
  const { remove, keep } = await planPurge({
    tag: 'my-branch',
    now,
    versions: [version(1, ['main']), version(2), version(3), version(4)],
    readManifest: registry({
      'sha256:1': { manifests: [{ mediaType: INDEX, digest: 'sha256:2' }] },
      'sha256:2': index(3),
    }),
  })
  assert.deepEqual(ids(remove), [4])
  assert.deepEqual(ids(keep), [1, 2, 3])
})
test('no untagged version is deleted when a remaining tag cannot be read', async () => {
  const { remove, keep, unreadable } = await planPurge({
    tag: 'my-branch',
    now,
    versions: [
      version(1, ['main']),
      version(2),
      version(3, ['my-branch']),
      version(4),
    ],
    readManifest: registry({}),
  })
  assert.match(unreadable.message, /no manifest for sha256:1/)
  assert.deepEqual(ids(remove), [3])
  assert.deepEqual(ids(keep), [1, 2, 4])
})
test('an untagged version pushed less than an hour ago is kept', async () => {
  const { remove, keep } = await planPurge({
    tag: 'my-branch',
    now,
    versions: [
      version(1, [], minutesAgo(61)),
      version(2, [], minutesAgo(59)),
      { ...version(3), updated_at: minutesAgo(59) },
      { ...version(4), created_at: undefined },
    ],
    readManifest: registry({}),
  })
  assert.deepEqual(ids(remove), [1])
  assert.deepEqual(ids(keep), [2, 3, 4])
})
test('the registry is not read when there is no untagged version to decide on', async () => {
  const { remove, keep, unreadable } = await planPurge({
    tag: 'my-branch',
    now,
    versions: [
      version(1, ['main']),
      version(2, ['my-branch', 'pr-12']),
      version(3, [], minutesAgo(5)),
    ],
    readManifest: async () => {
      throw new Error('must not read the registry')
    },
  })
  assert.equal(unreadable, undefined)
  assert.deepEqual(ids(keep), [1, 3])
  assert.deepEqual(
    remove.map(({ reason }) => reason),
    ['tagged with "my-branch","pr-12" matches'],
  )
})
test('manifests are read from ghcr.io with a pull token for the package', async () => {
  const calls = []
  const readManifest = manifestReader({
    org: 'Exivity',
    name: 'My-Image',
    token: 'secret',
    fetch: async (url, { headers }) => {
      calls.push({ url, ...headers })
      const body = url.includes('/token?') ? { token: 'pull-token' } : index(2)
      return { ok: true, status: 200, json: async () => body }
    },
  })
  assert.deepEqual(await readManifest('sha256:1'), index(2))
  await readManifest('sha256:3')
  assert.deepEqual(
    calls.map(({ url }) => url),
    [
      'https://ghcr.io/token?service=ghcr.io&scope=repository:exivity/my-image:pull',
      'https://ghcr.io/v2/exivity/my-image/manifests/sha256:1',
      'https://ghcr.io/v2/exivity/my-image/manifests/sha256:3',
    ],
  )
  assert.equal(calls[0].authorization, `Basic ${btoa('x-access-token:secret')}`)
  assert.equal(calls[1].authorization, 'Bearer pull-token')
  assert.ok(calls[1].accept.includes(INDEX))
})
test('a refused request is an error, not an image that refers to nothing', async () => {
  for (const refused of ['/token?', '/manifests/']) {
    const readManifest = manifestReader({
      org: 'exivity',
      name: 'my-image',
      token: 'secret',
      fetch: async (url) =>
        url.includes(refused)
          ? { ok: false, status: 404, json: async () => ({ errors: [] }) }
          : { ok: true, status: 200, json: async () => ({ token: 'pull' }) },
    })
    await assert.rejects(readManifest('sha256:1'), /ghcr\.io answered 404/)
  }
})
