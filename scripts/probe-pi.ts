import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { baseFixture, readJsonIfPresent, writeProbeFixture } from './probe-common'

const EXPECTED_VERSION = '0.82.1'
const PACKAGES = ['pi-ai', 'pi-agent-core', 'pi-coding-agent'] as const
const MARKERS = ['abortRetry', 'abortCompaction', 'abortBash', 'message_end', 'tool_execution_start', 'tool_execution_end']

async function sha256(path: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await readFile(path)).digest('hex')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function findMarkers(packagePath: string): Promise<Record<string, boolean>> {
  const found = Object.fromEntries(MARKERS.map((marker) => [marker, false])) as Record<string, boolean>
  const glob = new Bun.Glob('**/*.{d.ts,js,mjs}')
  let files = 0
  for await (const relative of glob.scan({ cwd: packagePath, onlyFiles: true })) {
    if (files++ > 600 || Object.values(found).every(Boolean)) break
    const text = await Bun.file(join(packagePath, relative)).text()
    for (const marker of MARKERS) {
      if (!found[marker] && text.includes(marker)) found[marker] = true
    }
  }
  return found
}

const packageRoot = resolve(process.env.PROMA_PI_PACKAGE_ROOT || process.cwd())
const packageEvidence: Record<string, unknown> = {}
let available = true

for (const name of PACKAGES) {
  const path = join(packageRoot, 'node_modules', '@earendil-works', name)
  const manifest = await readJsonIfPresent(join(path, 'package.json'))
  if (!manifest) {
    packageEvidence[name] = { available: false }
    available = false
    continue
  }
  const version = typeof manifest.version === 'string' ? manifest.version : undefined
  packageEvidence[name] = {
    available: true,
    version,
    expected: EXPECTED_VERSION,
    exactMatch: version === EXPECTED_VERSION,
    markers: await findMarkers(path),
  }
  if (version !== EXPECTED_VERSION) available = false
}

const repositoryRoot = resolve(import.meta.dir, '..')
const patches = {
  'pi-ai': await sha256(join(repositoryRoot, 'patches', '@earendil-works%2Fpi-ai@0.82.1.patch')),
  'pi-coding-agent': await sha256(join(repositoryRoot, 'patches', '@earendil-works%2Fpi-coding-agent@0.82.1.patch')),
}

await writeProbeFixture({
  ...baseFixture('pi'),
  available,
  version: available ? EXPECTED_VERSION : undefined,
  evidence: {
    packages: packageEvidence,
    patches,
    runtimeFlow: {
      eventOrdering: 'requires_target_fixture',
      nativeSessionIdentity: 'requires_target_fixture',
      abortAndRetry: 'surface_markers_only_until_target_fixture',
      approvals: false,
      approvalsReason: 'permission_broker_not_implemented',
    },
  },
  unavailableReason: available ? undefined : 'exact_pi_packages_not_found_or_mismatched',
})
