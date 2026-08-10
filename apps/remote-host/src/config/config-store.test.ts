import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AtomicStoreCorruptionError } from './atomic-json-store.js'
import { isProductionReady, loadOrCreateHostRuntimeConfig, saveHostConfig } from './config-store.js'
import { createRemoteHostPaths, DEFAULT_LISTEN_HOST, DEFAULT_LISTEN_PORT } from './paths.js'

const directories: string[] = []
afterEach(async () => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))))

async function temporaryPaths() {
  const directory = await mkdtemp(join(tmpdir(), 'proma-remote-host-config-'))
  directories.push(directory)
  return createRemoteHostPaths({ stateDirectory: directory, runtimeSocketDirectory: join(directory, 'run') })
}

describe('Remote Host config store', () => {
  test('persists instanceId while generating a new bootId on every load', async () => {
    const paths = await temporaryPaths()
    const first = await loadOrCreateHostRuntimeConfig(paths)
    const second = await loadOrCreateHostRuntimeConfig(paths)
    expect(first.config.instanceId).toBe(second.config.instanceId)
    expect(first.bootId).not.toBe(second.bootId)
    expect(first.config.listen).toEqual({ host: DEFAULT_LISTEN_HOST, port: DEFAULT_LISTEN_PORT })
    expect(first.config.projectRoot).toBe('/opt/ai/projects')
  })

  test('reports production readiness only with complete isolation evidence and distinct UIDs', async () => {
    const paths = await temporaryPaths()
    const runtime = await loadOrCreateHostRuntimeConfig(paths)
    const config = { ...runtime.config, executorUids: { pi: 2001, 'claude-code': 2002, codex: 2003 } }
    expect(isProductionReady(config)).toBe(false)
    expect(isProductionReady(config, { controlUid: 1001, peerCredentialHelperAvailable: true, stateDirectoryOwnershipVerified: true, runtimeSocketsOwnershipVerified: true })).toBe(true)
    expect(isProductionReady({ ...config, executorUids: { pi: 2001, 'claude-code': 2001, codex: 2003 } }, { controlUid: 1001, peerCredentialHelperAvailable: true, stateDirectoryOwnershipVerified: true, runtimeSocketsOwnershipVerified: true })).toBe(false)
    expect(isProductionReady(config, { controlUid: 2001, peerCredentialHelperAvailable: true, stateDirectoryOwnershipVerified: true, runtimeSocketsOwnershipVerified: true })).toBe(false)
  })

  test('requires explicit unsafe mode and refuses an implicit mode change', async () => {
    const paths = await temporaryPaths()
    const runtime = await loadOrCreateHostRuntimeConfig(paths, { deploymentMode: 'unsafe-dev-same-uid' })
    expect(runtime.config.deploymentMode).toBe('unsafe-dev-same-uid')
    expect(runtime.productionReady).toBe(false)
    await expect(loadOrCreateHostRuntimeConfig(paths, { deploymentMode: 'production' })).rejects.toThrow('refusing implicit change')
  })

  test('falls back to a valid backup and fails closed when both copies are corrupt', async () => {
    const paths = await temporaryPaths()
    const first = await loadOrCreateHostRuntimeConfig(paths)
    await saveHostConfig(paths, { ...first.config, listen: { ...first.config.listen, port: 9755 } })
    await writeFile(paths.configPath, '{broken', 'utf8')
    const recovered = await loadOrCreateHostRuntimeConfig(paths)
    expect(recovered.config.listen.port).toBe(9754)
    await saveHostConfig(paths, { ...recovered.config, listen: { ...recovered.config.listen, port: 9756 } })
    expect(JSON.parse(await readFile(paths.configBackupPath, 'utf8')).listen.port).toBe(9754)
    await writeFile(paths.configPath, '{broken-again', 'utf8')
    await writeFile(paths.configBackupPath, '{also-broken', 'utf8')
    await expect(loadOrCreateHostRuntimeConfig(paths)).rejects.toBeInstanceOf(AtomicStoreCorruptionError)
  })

  test('rejects a symlinked state directory instead of following it', async () => {
    if (process.platform === 'win32') return
    const outer = await mkdtemp(join(tmpdir(), 'proma-remote-host-link-'))
    const target = await mkdtemp(join(tmpdir(), 'proma-remote-host-target-'))
    directories.push(outer, target)
    const linked = join(outer, 'state')
    await symlink(target, linked, 'dir')
    const paths = createRemoteHostPaths({ stateDirectory: linked, runtimeSocketDirectory: join(outer, 'run') })
    await expect(loadOrCreateHostRuntimeConfig(paths)).rejects.toThrow('unsafe')
  })

  test('never writes a credential field and uses private POSIX modes', async () => {
    const paths = await temporaryPaths()
    await loadOrCreateHostRuntimeConfig(paths)
    const text = await readFile(paths.configPath, 'utf8')
    expect(text).not.toMatch(/credential|password|bearer|token/i)
    if (process.platform !== 'win32') {
      expect((await stat(paths.stateDirectory)).mode & 0o777).toBe(0o700)
      expect((await stat(paths.configPath)).mode & 0o777).toBe(0o600)
    }
  })
})
