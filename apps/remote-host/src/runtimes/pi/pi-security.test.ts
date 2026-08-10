import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { canonicalPatchDigest, PI_AI_PATCH_SHA256, PI_CODING_AGENT_PATCH_SHA256, probePiCapability } from './pi-capability.js'
import { loadPiModelProxyConfig } from './pi-model-config.js'
import { PiModelProxyBroker } from './pi-model-proxy.js'
import { loadPiProjectInstructions } from './pi-project-instructions.js'
import { PiSessionFiles, type PiSessionManagerApi, type PiSessionManagerLike } from './pi-session-files.js'

const directories: string[] = []
afterEach(async () => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))))

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

async function fakePackage(root: string, name: string, version = '0.82.1'): Promise<string> {
  const directory = join(root, name)
  await mkdir(join(directory, 'dist', 'utils'), { recursive: true })
  await mkdir(join(directory, 'dist', 'core'), { recursive: true })
  await writeFile(join(directory, 'package.json'), JSON.stringify({ version }))
  await writeFile(join(directory, 'dist', 'utils', 'retry.js'), 'peer closed connection incomplete chunked read failed to fetch')
  await writeFile(join(directory, 'dist', 'core', 'agent-session.js'), 'auto_retry_attempt_start _retryRunAttempts maxTotalAttempts')
  return directory
}

describe('Pi capability and patch contract', () => {
  test('canonicalizes patch line endings and fails closed on any exact-version drift', async () => {
    expect(canonicalPatchDigest(Buffer.from('a\r\nb\r\n'))).toBe(canonicalPatchDigest(Buffer.from('a\nb\n')))
    const available = await probePiCapability({ permissionBrokerEnabled: true, modelProxyConfigured: true, imageInput: true })
    expect(available.available).toBe(true)
    expect(available.features).toMatchObject({ approvals: true, imageInput: true, fileInput: true })
    const root = await temporaryDirectory('proma-pi-packages-')
    const driftedCore = await fakePackage(root, 'core', '0.82.2')
    const drifted = await probePiCapability({ packageRoots: { '@earendil-works/pi-agent-core': driftedCore }, permissionBrokerEnabled: true, modelProxyConfigured: true })
    expect(drifted.available).toBe(false)
    expect(drifted.unavailableReason).toContain('version mismatch')
  })

  test('does not accept marker strings as proof that patched artifacts are intact', async () => {
    const root = await temporaryDirectory('proma-pi-marker-bypass-')
    const packageRoots = {
      '@earendil-works/pi-ai': await fakePackage(root, 'ai'),
      '@earendil-works/pi-agent-core': await fakePackage(root, 'core'),
      '@earendil-works/pi-coding-agent': await fakePackage(root, 'coding'),
    }
    const result = await probePiCapability({ packageRoots, permissionBrokerEnabled: true, modelProxyConfigured: true })
    expect(result.available).toBe(false)
    expect(result.unavailableReason).toContain('artifact digest mismatch')
  })

  test('uses the platform-independent canonical patch digests', () => {
    expect(PI_AI_PATCH_SHA256).toBe('1783a4a05d4a52031765ef5a06737072970211ead01e0b28f47b252df16761a5')
    expect(PI_CODING_AGENT_PATCH_SHA256).toBe('3becd3b80512f427f5a8bebc20436ef9baca3699c5ca41c290e2d8c684d0ac6a')
  })
})

class FakeManager implements PiSessionManagerLike {
  private sessionFile: string
  constructor(private readonly cwd: string, file: string, private readonly id = 'native_1') { this.sessionFile = file }
  getSessionFile(): string { return this.sessionFile }
  getSessionId(): string { return this.id }
  getCwd(): string { return this.cwd }
  setSessionFile(path: string): void { this.sessionFile = path; writeFileSync(path, '{"type":"session"}\n') }
  getEntries(): unknown[] { return [] }
}

describe('Pi exact native session files', () => {
  test('materializes an exact private file and resumes only that path', async () => {
    const root = await temporaryDirectory('proma-pi-sessions-')
    const project = resolve(root, 'project')
    await mkdir(project)
    let created: FakeManager | undefined
    const api: PiSessionManagerApi = {
      create: (cwd, directory) => created = new FakeManager(cwd, join(directory!, 'native.jsonl')),
      open: (path, _directory, cwd) => new FakeManager(cwd!, path),
    }
    const files = new PiSessionFiles(root, api)
    const manager = await files.create('host_1', project)
    expect(await readFile(manager.getSessionFile(), 'utf8')).toContain('session')
    expect((await files.resume('host_1', project, manager.getSessionFile())).getSessionFile()).toBe(manager.getSessionFile())
    const outside = join(root, 'outside.jsonl')
    await writeFile(outside, '{}')
    await expect(files.resume('host_1', project, outside)).rejects.toThrow('escaped')
    expect(created?.getSessionId()).toBe('native_1')
  })

  test('rejects symlink native session files where supported', async () => {
    const root = await temporaryDirectory('proma-pi-symlink-')
    const project = resolve(root, 'project')
    await mkdir(project)
    const target = join(root, 'target.jsonl')
    await writeFile(target, '{}')
    const linkDirectory = join(root, 'sessions', 'host_2')
    await mkdir(linkDirectory, { recursive: true })
    const link = join(linkDirectory, 'native.jsonl')
    try { await symlink(target, link, 'file') } catch { return }
    const api: PiSessionManagerApi = { create: () => { throw new Error('unused') }, open: () => { throw new Error('must not open') } }
    await expect(new PiSessionFiles(root, api).resume('host_2', project, link)).rejects.toThrow('non-symlink')
  })
})

describe('Pi project instructions and model credential boundary', () => {
  test('loads only the authorized root AGENTS path through the injected guarded reader', async () => {
    const calls: Array<[string, string]> = []
    const text = await loadPiProjectInstructions('project_1', {
      readText: async (projectId, path) => { calls.push([projectId, path]); return { text: 'safe', size: 4 } },
    })
    expect(text).toBe('safe')
    expect(calls).toEqual([['project_1', 'AGENTS.md']])
  })

  test('credential file reads are bound to the original private inode', async () => {
    const root = await temporaryDirectory('proma-pi-credential-')
    const credentialPath = join(root, 'credential')
    const originalPath = join(root, 'credential.original')
    await writeFile(credentialPath, 'first-secret', { mode: 0o600 })
    await chmod(credentialPath, 0o600)
    const config = await loadPiModelProxyConfig({
      PROMA_PI_PROVIDER_ID: 'test', PROMA_PI_MODEL_ID: 'model', PROMA_PI_MODEL_API: 'openai-completions',
      PROMA_PI_UPSTREAM_BASE_URL: 'https://models.example/v1', PROMA_PI_PROVIDER_CREDENTIAL_FILE: credentialPath,
    })
    expect(await config!.credential()).toBe('first-secret')
    await rename(credentialPath, originalPath)
    await writeFile(credentialPath, 'different-secret', { mode: 0o600 })
    await chmod(credentialPath, 0o600)
    await expect(config!.credential()).rejects.toThrow('identity changed')
  })

  test('worker profile contains only a scoped proxy token and upstream gets only the control-plane secret', async () => {
    const broker = new PiModelProxyBroker({
      providerId: 'openai-compatible', modelId: 'test-model', api: 'openai-completions', upstreamBaseUrl: 'https://models.example/v1/', auth: 'bearer', credential: async () => 'provider-secret',
      model: { name: 'Test', reasoning: false, input: ['text'], contextWindow: 32_000, maxTokens: 4_000 },
    })
    const profile = broker.mint('host_1', 'http://127.0.0.1:1234')
    expect(JSON.stringify(profile)).not.toContain('provider-secret')
    let observedAuthorization = ''
    const response = await broker.upstreamRequest('/chat/completions', { authorization: `Bearer ${profile.proxyToken}`, 'x-api-key': 'attacker', 'content-type': 'application/json' }, Buffer.from('{}'), async (_url, init) => {
      observedAuthorization = new Headers(init?.headers).get('authorization') ?? ''
      expect(new Headers(init?.headers).get('x-api-key')).toBeNull()
      return new Response('{}', { status: 200 })
    })
    expect(response.status).toBe(200)
    expect(observedAuthorization).toBe('Bearer provider-secret')
    await expect(broker.upstreamRequest('/chat/completions', { authorization: 'Bearer wrong' }, Buffer.from('{}'), async () => new Response())).rejects.toThrow('authorization')
  })
})
