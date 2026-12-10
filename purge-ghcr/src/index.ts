import { info, setFailed, warning } from '@actions/core'
import { getOctokit } from '@actions/github'
import { getBooleanInput, table } from '../../lib/core'
import {
  getEventData,
  getEventName,
  getOwnerInput,
  getRepoInput,
  getToken,
  isEvent,
} from '../../lib/github'
import { branchToTag, validTag } from '../../lib/image'
import { manifestReader, planPurge } from './plan.js'

const delay = (ms: number) => new Promise((res) => setTimeout(res, ms))

async function run() {
  // Inputs
  const org = getOwnerInput('org')
  const name = getRepoInput('name')
  const ghToken = getToken()
  const dryRun = getBooleanInput('dry-run', false)

  const eventName = getEventName(['delete', 'workflow_dispatch'])
  const eventData = getEventData<typeof eventName>()

  let tag: string

  if (isEvent(eventName, 'workflow_dispatch', eventData)) {
    tag = eventData.inputs?.tag as string
  } else if (
    isEvent(eventName, 'delete', eventData) &&
    eventData.ref_type === 'branch'
  ) {
    tag = validTag(eventData.ref)
  } else {
    tag = branchToTag()
  }

  table('Package name', name)
  table('Tag to delete', tag)

  const octokit = getOctokit(ghToken)

  const versions = await octokit.paginate(
    octokit.rest.packages.getAllPackageVersionsForPackageOwnedByOrg,
    {
      org,
      package_type: 'container',
      package_name: name,
      per_page: 1000,
    },
  )

  info(`Got ${versions.length} package versions, matching with tags...`)

  // Respecting github secondary rate limits
  const rateLimitPerMinute = 80
  const delayBetweenRequests = 60000 / rateLimitPerMinute
  let requestCount = 0
  const startTime = Date.now()

  if (tag === 'main') {
    info('🚫 Skipping deletion of the "main" tag')
    return
  }

  // Look for versions with matching tags, and for untagged leftovers
  const { remove, keep, unreadable } = await planPurge({
    versions,
    tag,
    readManifest: manifestReader({ org, name, token: ghToken }),
  })

  for (const { version, reason } of keep) {
    info(`ℹ️ Package version ${version.id} ${reason}`)
  }

  if (unreadable) {
    warning(
      `Untagged package versions are kept, because it is unknown which of them the remaining tags refer to: ${unreadable.message}`,
    )
  }

  for (const { version, reason } of remove) {
    info(
      `🗑️ Package version ${version.id} ${reason} and ${dryRun ? 'would' : 'will'} be deleted`,
    )

    if (dryRun) {
      continue
    }

    try {
      await octokit.rest.packages.deletePackageVersionForOrg({
        org,
        package_type: 'container',
        package_name: name,
        package_version_id: version.id,
      })
    } catch (error) {
      // A run for another branch deleted at the same time can get there first
      if ((error as { status?: number }).status !== 404) {
        throw error
      }
    }

    requestCount++
    if (requestCount % rateLimitPerMinute === 0) {
      const elapsedTime = Date.now() - startTime
      const timeToWait = Math.max(60000 - elapsedTime, 0) // Ensure at least 1 minute has passed
      await delay(timeToWait) // Wait for the remainder of the minute
    } else {
      await delay(delayBetweenRequests)
    }
  }
}

run().catch(setFailed)
