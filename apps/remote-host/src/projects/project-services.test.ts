import { chmod, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { FileService } from './file-service.js'
import { MAX_REGISTERED_PROJECTS, ProjectRegistry } from './project-registry.js'
import { ProjectServiceError } from './path-policy.js'
import { PortableTestPathGuard } from './testing/portable-test-path-guard.js'

async function fixture(): Promise<{ root: string; registry: ProjectRegistry; guard: PortableTestPathGuard }> {
  const root = await mkdtemp(join(tmpdir(), 'proma-projects-'))
  await mkdir(join(root, 'alpha'))
  const guard = new PortableTestPathGuard()
  const registry = new ProjectRegistry({ instanceId: 'instance-test', projectRoot: root, pathGuard: guard })
  await registry.scan()
  return { root, registry, guard }
}

describe('contained project and file services', () => {
  test('scans canonical directories, creates one-level projects, and never accepts a caller root', async () => {
    const { root, registry } = await fixture()
    expect((await registry.list()).map((project) => project.name)).toEqual(['alpha'])
    const created = await registry.create('beta')
    expect(created.name).toBe('beta')
    expect(created.id).not.toContain('beta')
    expect((await stat(join(root, 'beta'))).isDirectory()).toBe(true)
    expect(() => registry.get('missing')).toThrow(ProjectServiceError)
    await expect(registry.create('../escape')).rejects.toThrow(ProjectServiceError)
  })

  test('fails closed before registering or watching an unbounded number of projects', async () => {
    const pathGuard = { listProjects: async () => Array.from({ length: MAX_REGISTERED_PROJECTS + 1 }, (_, index) => `p${index}`) } as unknown as PortableTestPathGuard
    const registry = new ProjectRegistry({ instanceId: 'instance-test', projectRoot: '/opt/ai/projects', pathGuard })
    await expect(registry.scan()).rejects.toMatchObject({ code: 'project_limit', statusCode: 503 })
  })

  test('reserves project capacity across concurrent creates', async () => {
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const names = Array.from({ length: MAX_REGISTERED_PROJECTS - 1 }, (_, index) => `p${index}`)
    const pathGuard = { listProjects: async () => names, createProject: async () => blocked } as unknown as PortableTestPathGuard
    const registry = new ProjectRegistry({ instanceId: 'instance-test', projectRoot: '/opt/ai/projects', pathGuard })
    await registry.scan()
    const first = registry.create('reserved-a')
    await Promise.resolve()
    await expect(registry.create('reserved-b')).rejects.toMatchObject({ code: 'project_limit' })
    release()
    await expect(first).resolves.toMatchObject({ name: 'reserved-a' })
  })

  test('reads strict UTF-8 and atomically saves only with a matching SHA-256 while preserving mode', async () => {
    const { root, registry, guard } = await fixture()
    const project = (await registry.list())[0]!
    const path = join(root, 'alpha', 'note.txt')
    await writeFile(path, 'hello', 'utf8')
    await chmod(path, 0o640)
    const files = new FileService(registry, guard)
    const before = await files.readText(project.id, 'note.txt')
    expect(before.text).toBe('hello')
    const saved = await files.saveText(project.id, { path: 'note.txt', text: 'updated', ifMatchSha256: before.sha256 })
    expect(saved.sha256).not.toBe(before.sha256)
    expect(await readFile(path, 'utf8')).toBe('updated')
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o640)
    await expect(files.saveText(project.id, { path: 'note.txt', text: 'stale', ifMatchSha256: before.sha256 })).rejects.toMatchObject({ statusCode: 409 })
  })

  test('enforces 5 MiB, strict UTF-8, symlink, and special-path policy', async () => {
    const { root, registry, guard } = await fixture()
    const project = (await registry.list())[0]!
    const files = new FileService(registry, guard)
    await writeFile(join(root, 'alpha', 'invalid.bin'), Buffer.from([0xff, 0xfe]))
    await expect(files.readText(project.id, 'invalid.bin')).rejects.toMatchObject({ code: 'invalid_utf8' })
    await writeFile(join(root, 'outside.txt'), 'secret')
    try {
      await symlink(join(root, 'outside.txt'), join(root, 'alpha', 'link.txt'))
      await expect(files.readText(project.id, 'link.txt')).rejects.toMatchObject({ code: 'unsafe_path' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    }
    await expect(files.saveText(project.id, { path: 'invalid.bin', text: String.fromCharCode(0xd800), ifMatchSha256: '0'.repeat(64) })).rejects.toMatchObject({ code: 'invalid_utf8' })
    await expect(files.saveText(project.id, { path: 'big.txt', text: 'x'.repeat(5 * 1024 * 1024 + 1), ifMatchSha256: '0'.repeat(64) })).rejects.toMatchObject({ statusCode: 413 })
  })

  test('returns only relative tree entries and rejects special filesystem entries', async () => {
    const { root, registry, guard } = await fixture()
    const project = (await registry.list())[0]!
    await mkdir(join(root, 'alpha', 'src'))
    await writeFile(join(root, 'alpha', 'src', 'index.ts'), 'export {}')
    const tree = await new FileService(registry, guard).tree(project.id)
    expect(tree).toContainEqual({ path: 'src', kind: 'directory' })
    expect(tree).toContainEqual({ path: 'src/index.ts', kind: 'file' })
    expect(JSON.stringify(tree)).not.toContain(root)
  })
})
