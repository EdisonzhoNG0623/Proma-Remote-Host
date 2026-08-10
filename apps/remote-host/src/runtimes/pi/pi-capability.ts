import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RemoteRuntimeCapability } from '@proma/remote-host-protocol'

export const PI_VERSION = '0.82.1'
export const PI_AI_PATCH_SHA256 = '1783a4a05d4a52031765ef5a06737072970211ead01e0b28f47b252df16761a5'
export const PI_CODING_AGENT_PATCH_SHA256 = '3becd3b80512f427f5a8bebc20436ef9baca3699c5ca41c290e2d8c684d0ac6a'
const ADAPTER_CONTRACT_VERSION = 1
const PATCHED_ARTIFACT_SHA256 = {
  'pi-ai/dist/utils/retry.js': 'd833f3976d51fcced6a34f16fc1fcb13c826b244414d44f3dae2c46d4cf72ec5',
  'pi-coding-agent/dist/core/agent-session.js': 'e2d9455c0148bd728f06965322ac505073533d804ada51a77919da5d92ac3e18',
  'pi-coding-agent/dist/core/agent-session.d.ts': '9eb75fc4b39f276efb3310fe3cac0e9d30aea1b35a9f57e8d05fde136a5a927a',
  'pi-coding-agent/dist/core/settings-manager.js': '323c6cacb474afc01b2eb63f6ebb62b6f7322cafc404326dda1350b0387cac96',
  'pi-coding-agent/dist/core/settings-manager.d.ts': '79943abe8a5f91ef37d9e2787f337120b6c2606658e46c0f804ec9eefb68d99b',
} as const

const PACKAGE_NAMES = [
  '@earendil-works/pi-ai',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-coding-agent',
] as const

export interface PiCapabilityProbeOptions {
  packageRoots?: Partial<Record<(typeof PACKAGE_NAMES)[number], string>>
  patchFiles?: { piAi: string; piCodingAgent: string }
  permissionBrokerEnabled: boolean
  modelProxyConfigured: boolean
  imageInput?: boolean
  fileInput?: boolean
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export function canonicalPatchDigest(bytes: Buffer | string): string {
  return sha256(Buffer.from(bytes).toString('utf8').replace(/\r\n?/g, '\n'))
}

async function discoverPackageRoot(name: (typeof PACKAGE_NAMES)[number]): Promise<string> {
  const entry = fileURLToPath(import.meta.resolve(name))
  return resolve(dirname(entry), '..')
}

async function readPackageVersion(root: string): Promise<string> {
  const parsed = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as { version?: unknown }
  if (typeof parsed.version !== 'string') throw new Error('Pi package version is missing')
  return parsed.version
}

async function verifyAppliedPatchArtifacts(roots: Record<(typeof PACKAGE_NAMES)[number], string>): Promise<Record<string, string>> {
  const locations: Record<keyof typeof PATCHED_ARTIFACT_SHA256, string> = {
    'pi-ai/dist/utils/retry.js': resolve(roots['@earendil-works/pi-ai'], 'dist', 'utils', 'retry.js'),
    'pi-coding-agent/dist/core/agent-session.js': resolve(roots['@earendil-works/pi-coding-agent'], 'dist', 'core', 'agent-session.js'),
    'pi-coding-agent/dist/core/agent-session.d.ts': resolve(roots['@earendil-works/pi-coding-agent'], 'dist', 'core', 'agent-session.d.ts'),
    'pi-coding-agent/dist/core/settings-manager.js': resolve(roots['@earendil-works/pi-coding-agent'], 'dist', 'core', 'settings-manager.js'),
    'pi-coding-agent/dist/core/settings-manager.d.ts': resolve(roots['@earendil-works/pi-coding-agent'], 'dist', 'core', 'settings-manager.d.ts'),
  }
  const actual: Record<string, string> = {}
  for (const [name, path] of Object.entries(locations)) {
    actual[name] = sha256(await readFile(path))
    if (actual[name] !== PATCHED_ARTIFACT_SHA256[name as keyof typeof PATCHED_ARTIFACT_SHA256]) throw new Error(`Pi patched artifact digest mismatch: ${name}`)
  }
  return actual
}

function baseCapability(): RemoteRuntimeCapability {
  const digest = sha256(JSON.stringify({
    adapterContractVersion: ADAPTER_CONTRACT_VERSION,
    packages: Object.fromEntries(PACKAGE_NAMES.map((name) => [name, PI_VERSION])),
    patches: { piAi: PI_AI_PATCH_SHA256, piCodingAgent: PI_CODING_AGENT_PATCH_SHA256 },
    patchedArtifacts: PATCHED_ARTIFACT_SHA256,
  }))
  return {
    runtimeKind: 'pi', adapterMode: 'pi-sdk', version: PI_VERSION, digest, available: false,
    features: { history: true, streaming: true, approvals: false, questions: false, interrupt: true, imageInput: false, fileInput: false },
  }
}

export async function probePiCapability(options: PiCapabilityProbeOptions): Promise<RemoteRuntimeCapability> {
  const capability = baseCapability()
  try {
    const roots = {} as Record<(typeof PACKAGE_NAMES)[number], string>
    for (const name of PACKAGE_NAMES) roots[name] = options.packageRoots?.[name] ?? await discoverPackageRoot(name)
    for (const name of PACKAGE_NAMES) {
      if (await readPackageVersion(roots[name]) !== PI_VERSION) throw new Error(`${name} exact version mismatch`)
    }
    const patchedArtifacts = await verifyAppliedPatchArtifacts(roots)
    capability.digest = sha256(JSON.stringify({ adapterContractVersion: ADAPTER_CONTRACT_VERSION, packages: Object.fromEntries(PACKAGE_NAMES.map((name) => [name, PI_VERSION])), patchedArtifacts }))
    if (options.patchFiles) {
      const [piAi, coding] = await Promise.all([readFile(options.patchFiles.piAi), readFile(options.patchFiles.piCodingAgent)])
      if (canonicalPatchDigest(piAi) !== PI_AI_PATCH_SHA256 || canonicalPatchDigest(coding) !== PI_CODING_AGENT_PATCH_SHA256) throw new Error('Pi patch digest mismatch')
    }
    if (!options.modelProxyConfigured) throw new Error('Pi model proxy is not configured')
    capability.available = true
    capability.features.approvals = options.permissionBrokerEnabled
    capability.features.imageInput = options.imageInput ?? false
    capability.features.fileInput = options.fileInput ?? true
    return capability
  } catch (error) {
    capability.unavailableReason = error instanceof Error ? error.message : 'Pi runtime probe failed'
    return capability
  }
}
