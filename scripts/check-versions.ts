import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const manifests = [
  'package.json',
  'packages/protocol/package.json',
  'apps/remote-host/package.json',
]

const versions = new Map<string, string>()
for (const relative of manifests) {
  const manifest = JSON.parse(await readFile(join(root, relative), 'utf8')) as { name?: string; version?: string }
  if (!manifest.version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    throw new Error(`${relative} has an invalid version`)
  }
  versions.set(relative, manifest.version)
  process.stdout.write(`${manifest.name ?? relative}=${manifest.version}\n`)
}

const versionSource = await readFile(join(root, 'apps/remote-host/src/version.ts'), 'utf8').catch(() => '')
const sourceVersion = /REMOTE_HOST_VERSION = '([^']+)'/.exec(versionSource)?.[1]
if (sourceVersion && sourceVersion !== versions.get('apps/remote-host/package.json')) {
  throw new Error(`Runtime version ${sourceVersion} does not match app package ${versions.get('apps/remote-host/package.json')}`)
}

if (existsSync(join(root, 'AGENTS.md'))) {
  throw new Error('AGENTS.md must not be created by this implementation plan')
}
