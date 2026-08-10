import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPairCommand } from '../commands/pair.js'
import { createRemoteHostPaths } from '../config/paths.js'
import { redactForLog } from '../security/redaction.js'
import { constantTimeTokenHashEquals, hashBearerToken, readBearerToken, TokenStore } from './token-store.js'

const directories: string[] = []
afterEach(async () => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))))

async function temporaryPaths() {
  const directory = await mkdtemp(join(tmpdir(), 'proma-remote-host-token-'))
  directories.push(directory)
  return createRemoteHostPaths({ stateDirectory: directory, runtimeSocketDirectory: join(directory, 'run') })
}

describe('Remote Host token store', () => {
  test('returns plaintext once but persists only a hash', async () => {
    const paths = await temporaryPaths()
    const writes: string[] = []
    const pairing = await runPairCommand(paths, { json: true, write: (text) => writes.push(text) })
    expect(writes).toHaveLength(1)
    expect(JSON.parse(writes[0])).toEqual(pairing)
    const entries = await readdir(paths.tokenLedgerDirectory)
    const pairPath = join(paths.tokenLedgerDirectory, entries.find((name) => name.startsWith('pair-')) as string)
    const persisted = await readFile(pairPath, 'utf8')
    expect(persisted).not.toContain(pairing.token)
    expect(persisted).toContain(hashBearerToken(pairing.token))
    if (process.platform !== 'win32') expect((await stat(pairPath)).mode & 0o777).toBe(0o600)
  })

  test('verifies in constant-time hash form and supports revocation', async () => {
    const paths = await temporaryPaths()
    const store = new TokenStore(paths)
    const pairing = await store.pair()
    expect(constantTimeTokenHashEquals(hashBearerToken(pairing.token), pairing.token)).toBe(true)
    expect(await store.verify(pairing.token)).toBe(true)
    expect(await store.identify(pairing.token)).toBe(pairing.tokenId)
    expect(await store.verify('prh_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe(false)
    expect(await store.revoke(pairing.tokenId)).toBe(true)
    expect(await store.verify(pairing.token)).toBe(false)
  })

  test('concurrent pair and revoke cannot cache a snapshot that resurrects a revoked token', async () => {
    const paths = await temporaryPaths()
    const firstStore = new TokenStore(paths)
    const secondStore = new TokenStore(paths)
    for (let index = 0; index < 20; index += 1) {
      const original = await firstStore.pair()
      const [newPair, revoked] = await Promise.all([firstStore.pair(), secondStore.revoke(original.tokenId)])
      expect(revoked).toBe(true)
      expect(await firstStore.verify(original.token)).toBe(false)
      expect(await firstStore.verify(newPair.token)).toBe(true)
    }
    expect(await firstStore.count()).toBe(20)
  })

  test('caches the ledger snapshot and refreshes only when the directory generation changes', async () => {
    const paths = await temporaryPaths()
    let scans = 0
    const verifier = new TokenStore(paths, { onLedgerScan: () => { scans += 1 } })
    const writer = new TokenStore(paths)
    const pairing = await writer.pair()
    expect(await verifier.verify(pairing.token)).toBe(true)
    const scansAfterLoad = scans
    for (let index = 0; index < 20; index += 1) expect(await verifier.verify(`prh_${'A'.repeat(43)}`)).toBe(false)
    expect(scans).toBe(scansAfterLoad)
    await writer.revoke(pairing.tokenId)
    expect(await verifier.verify(pairing.token)).toBe(false)
    expect(scans).toBe(scansAfterLoad + 1)
  })

  test('compacts immutable operations into a crash-safe checkpoint without reviving revoked tokens', async () => {
    const paths = await temporaryPaths()
    const store = new TokenStore(paths, { compactionThreshold: 3 })
    const first = await store.pair()
    const second = await store.pair()
    await store.revoke(first.tokenId)
    const third = await store.pair()
    expect(await store.verify(first.token)).toBe(false)
    expect(await store.verify(second.token)).toBe(true)
    expect(await store.verify(third.token)).toBe(true)
    const operationFiles = (await readdir(paths.tokenLedgerDirectory)).filter((name) => name.endsWith('.json'))
    expect(operationFiles.length).toBeLessThanOrEqual(2)
    expect(operationFiles.some((name) => name.startsWith('checkpoint-'))).toBe(true)
  })

  test('ignores an incomplete crash-temporary operation without requiring stale-lock takeover', async () => {
    const paths = await temporaryPaths()
    const store = new TokenStore(paths)
    await store.pair()
    await writeFile(join(paths.tokenLedgerDirectory, '.tmp-crashed-operation'), '{incomplete', { mode: 0o600 })
    const pairing = await store.pair()
    expect(await store.verify(pairing.token)).toBe(true)
    expect(await store.count()).toBe(2)
  })

  test('accepts only strict bearer syntax and redacts tokens from logs', () => {
    const token = `prh_${'A'.repeat(43)}`
    expect(readBearerToken(`Bearer ${token}`)).toBe(token)
    expect(readBearerToken(`bearer ${token}`)).toBeNull()
    expect(readBearerToken(['Bearer bad'])).toBeNull()
    expect(redactForLog({ authorization: `Bearer ${token}`, message: token })).toEqual({ authorization: '<REDACTED>', message: '<REDACTED_TOKEN>' })
  })
})
