/**
 * Proma Remote Host — Release Builder
 *
 * 构建可分发的 Host release artifact。
 * 输出: dist/release/<version>/
 *
 * 用法: bun run scripts/build-release.ts
 */

import { createHash } from 'node:crypto'
import { mkdir, cp, writeFile, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { glob } from 'bun'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const APPS_DIR = join(ROOT, 'apps', 'remote-host')
const PACKAGE_JSON = JSON.parse(await readFile(join(APPS_DIR, 'package.json'), 'utf-8'))
const VERSION = PACKAGE_JSON.version as string
const RELEASE_DIR = join(APPS_DIR, 'dist', 'release', VERSION)

interface ManifestFile {
  path: string
  sha256: string
  size: number
}

interface ReleaseManifest {
  version: string
  protocolVersion: number
  minReaderVersion: string
  platform: { os: 'linux'; arch: 'x64' | 'arm64' }
  node: string
  files: Record<string, ManifestFile>
}

async function sha256File(filePath: string): Promise<string> {
  const content = await readFile(filePath)
  return createHash('sha256').update(content).digest('hex')
}

async function collectFiles(): Promise<ManifestFile[]> {
  const files: ManifestFile[] = []

  // dist/index.mjs
  const distIndex = join(APPS_DIR, 'dist', 'index.mjs')
  files.push({
    path: 'dist/index.mjs',
    sha256: await sha256File(distIndex),
    size: (await stat(distIndex)).size,
  })

  // node_modules (production only - skip dev deps)
  const nmDir = join(APPS_DIR, 'node_modules')
  const nmGlob = new glob('node_modules/**/*')
  for await (const entry of nmGlob.scan({ cwd: APPS_DIR, absolute: true, onlyFiles: true })) {
    const rel = relative(APPS_DIR, entry).replace(/\\/g, '/')
    // Skip dev-only packages
    if (rel.includes('node_modules/@types/')) continue
    if (rel.includes('node_modules/typescript/')) continue
    if (rel.includes('node_modules/esbuild/')) continue
    if (rel.includes('node_modules/bun/')) continue
    if (rel.includes('node_modules/bun-types/')) continue
    files.push({
      path: rel,
      sha256: await sha256File(entry),
      size: (await stat(entry)).size,
    })
  }

  // Resources
  for (const name of [
    'proma-remote-host.service',
    'proma-runtime@.service',
    'tmpfiles.d/proma-remote-host.conf',
    'install-debian.sh',
  ]) {
    const resPath = join(APPS_DIR, 'resources', name)
    try {
      await stat(resPath)
      files.push({
        path: `resources/${name}`,
        sha256: await sha256File(resPath),
        size: (await stat(resPath)).size,
      })
    } catch {
      // File doesn't exist yet, skip
    }
  }

  // packages/protocol
  const protoDir = join(ROOT, 'packages', 'protocol')
  const protoGlob = new glob('**/*')
  for await (const entry of protoGlob.scan({ cwd: protoDir, absolute: true, onlyFiles: true })) {
    const rel = relative(ROOT, entry).replace(/\\/g, '/')
    files.push({
      path: rel,
      sha256: await sha256File(entry),
      size: (await stat(entry)).size,
    })
  }

  return files
}

async function main(): Promise<void> {
  console.log(`=== Proma Remote Host Release Builder v${VERSION} ===\n`)

  // Clean and recreate release dir
  await mkdir(RELEASE_DIR, { recursive: true })

  // Collect files
  console.log('Collecting files...')
  const fileList = await collectFiles()
  const files: Record<string, ManifestFile> = {}
  for (const f of fileList) {
    files[f.path] = f
  }

  // Build manifest
  const manifest: ReleaseManifest = {
    version: VERSION,
    protocolVersion: 1,
    minReaderVersion: '0.1.0',
    platform: { os: 'linux' as const, arch: process.arch === 'arm64' ? 'arm64' : 'x64' },
    node: process.version,
    files,
  }

  // Write manifest
  const manifestPath = join(RELEASE_DIR, 'manifest.json')
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8')
  console.log(`Manifest: ${manifestPath}`)

  // Copy files to release dir
  console.log('Copying files...')
  for (const [path] of Object.entries(files)) {
    const src = join(ROOT, path)
    const dst = join(RELEASE_DIR, path)
    await mkdir(join(dst, '..'), { recursive: true })
    await cp(src, dst)
  }
  console.log(`Copied ${Object.keys(files).length} files`)

  // Copy scripts
  const scriptsDir = join(APPS_DIR, 'scripts')
  const installScript = join(scriptsDir, 'install-debian.sh')
  try {
    const dst = join(RELEASE_DIR, 'install-debian.sh')
    await cp(installScript, dst)
    console.log(`Copied install-debian.sh`)
  } catch {
    // Not yet created
  }

  console.log(`\nRelease ${VERSION} built at ${RELEASE_DIR}`)
}

main().catch((err) => {
  console.error('Build failed:', err)
  process.exit(1)
})
