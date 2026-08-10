import { isAbsolute, relative, sep } from 'node:path'
import chokidar from 'chokidar'
import type { ProjectPathGuard } from './path-guard.js'
import { parseRelativeProjectPath } from './path-policy.js'
import type { ProjectRegistry } from './project-registry.js'

export interface ProjectWatchBackend {
  ready?: Promise<void>
  close(): Promise<void>
}

export type ProjectWatchBackendFactory = (
  projectPath: string,
  onEvent: (event: string, absolutePath: string) => void,
  onOverflow: () => void,
) => ProjectWatchBackend

export interface ProjectChangedBatch {
  projectId: string
  paths: string[]
  overflow: boolean
}

interface PendingValidation {
  key: string
  projectId: string
  projectName: string
  path: string
  allowMissingLeaf: boolean
}

function defaultBackendFactory(projectPath: string, onEvent: (event: string, absolutePath: string) => void, onOverflow: () => void): ProjectWatchBackend {
  const watcher = chokidar.watch(projectPath, {
    persistent: true,
    ignoreInitial: false,
    followSymlinks: false,
    awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 10 },
    depth: 64,
  })
  let readySettled = false
  let resolveReady!: () => void
  const ready = new Promise<void>((resolve) => { resolveReady = resolve })
  const settleReady = () => { if (!readySettled) { readySettled = true; resolveReady() } }
  watcher.on('all', onEvent)
  watcher.once('ready', settleReady)
  watcher.on('error', () => { onOverflow(); settleReady() })
  return { ready, close: async () => { settleReady(); await watcher.close() } }
}

function containedRelative(projectPath: string, absolutePath: string): string {
  const candidate = relative(projectPath, absolutePath).split(sep).join('/')
  if (!candidate || candidate.startsWith('../') || candidate === '..' || isAbsolute(candidate)) throw new Error('Watcher path escaped project')
  return parseRelativeProjectPath(candidate)
}

export class ProjectWatcher {
  private readonly backends = new Map<string, ProjectWatchBackend>()
  private readonly knownEntries = new Map<string, Set<string>>()
  private readonly pending = new Map<string, Set<string>>()
  private readonly pendingBytes = new Map<string, number>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly overflowed = new Set<string>()
  private readonly degraded = new Set<string>()
  private readonly backendReady = new Set<string>()
  private readonly generations = new Map<string, string>()
  private readonly generationSchedule = new Map<string, { projectName: string; nextAt: number }>()
  private generationTimer: ReturnType<typeof setInterval> | undefined
  private generationPollActive = false
  private readonly validationQueue: PendingValidation[] = []
  private readonly validationKeys = new Set<string>()
  private activeValidations = 0
  private closed = false
  private readonly backendFactory: ProjectWatchBackendFactory
  private readonly debounceMs: number
  private readonly maximumPaths: number
  private readonly maximumBatchBytes: number
  private readonly maximumQueuedValidations: number
  private readonly maximumConcurrentValidations: number
  private readonly generationPollMs: number
  private readonly maximumWatchedEntries: number

  constructor(
    private readonly registry: Pick<ProjectRegistry, 'projectRoot' | 'get' | 'internalPath'>,
    private readonly pathGuard: Pick<ProjectPathGuard, 'verifyPath' | 'projectGeneration' | 'listTree'>,
    private readonly emit: (event: ProjectChangedBatch) => void,
    options: {
      backendFactory?: ProjectWatchBackendFactory
      debounceMs?: number
      maximumPaths?: number
      maximumBatchBytes?: number
      maximumQueuedValidations?: number
      maximumConcurrentValidations?: number
      generationPollMs?: number
      maximumWatchedEntries?: number
    } = {},
  ) {
    this.backendFactory = options.backendFactory ?? defaultBackendFactory
    this.debounceMs = options.debounceMs ?? 100
    this.maximumPaths = options.maximumPaths ?? 10_000
    this.maximumBatchBytes = options.maximumBatchBytes ?? 240 * 1024
    this.maximumQueuedValidations = options.maximumQueuedValidations ?? 1_000
    this.maximumConcurrentValidations = options.maximumConcurrentValidations ?? 4
    this.generationPollMs = options.generationPollMs ?? 5 * 60_000
    this.maximumWatchedEntries = options.maximumWatchedEntries ?? 10_000
  }

  async watch(projectId: string): Promise<void> {
    const project = this.registry.get(projectId)
    if (this.backends.has(projectId)) return
    const projectPath = this.registry.internalPath(projectId)
    const initialEntries = await this.pathGuard.listTree(this.registry.projectRoot, project.name, this.maximumWatchedEntries)
    if (initialEntries.length > this.maximumWatchedEntries) throw new Error('Project watcher entry limit exceeded')
    this.knownEntries.set(projectId, new Set(initialEntries.map((entry) => entry.path)))
    this.generations.set(projectId, await this.pathGuard.projectGeneration(this.registry.projectRoot, project.name, this.maximumWatchedEntries))
    const backend = this.backendFactory(
      projectPath,
      (event, absolutePath) => this.enqueue(projectId, project.name, projectPath, event, absolutePath),
      () => this.degradeProject(projectId),
    )
    this.backends.set(projectId, backend)
    await (backend.ready ?? Promise.resolve())
    if (this.degraded.has(projectId)) { this.backends.delete(projectId); await backend.close().catch(() => undefined) }
    else this.backendReady.add(projectId)
    const stagger = Math.floor(this.generationSchedule.size * Math.max(1, this.generationPollMs / 256))
    this.generationSchedule.set(projectId, { projectName: project.name, nextAt: Date.now() + this.generationPollMs + stagger })
    this.ensureGenerationScheduler()
  }

  private ensureGenerationScheduler(): void {
    if (this.generationTimer) return
    const tickMs = Math.max(5, Math.min(1_000, Math.floor(this.generationPollMs / 10)))
    this.generationTimer = setInterval(() => { void this.drainGenerationScheduler() }, tickMs)
    this.generationTimer.unref?.()
  }

  private async drainGenerationScheduler(): Promise<void> {
    if (this.closed || this.generationPollActive) return
    const due = [...this.generationSchedule.entries()]
      .filter(([, item]) => item.nextAt <= Date.now())
      .sort((a, b) => a[1].nextAt - b[1].nextAt)[0]
    if (!due) return
    const [projectId, item] = due
    this.generationPollActive = true
    try { await this.pollGeneration(projectId, item.projectName) }
    finally {
      item.nextAt = Date.now() + this.generationPollMs
      this.generationPollActive = false
    }
  }

  private async pollGeneration(projectId: string, projectName: string): Promise<void> {
    if (this.closed) return
    try {
      const generation = await this.pathGuard.projectGeneration(this.registry.projectRoot, projectName, 10_000)
      const previous = this.generations.get(projectId)
      this.generations.set(projectId, generation)
      if (previous !== undefined && previous !== generation) this.markOverflow(projectId)
      if (this.degraded.has(projectId)) this.markOverflow(projectId)
    } catch { this.degradeProject(projectId) }
  }

  private degradeProject(projectId: string): void {
    this.degraded.add(projectId)
    this.backendReady.delete(projectId)
    const backend = this.backends.get(projectId)
    if (backend) { this.backends.delete(projectId); void backend.close().catch(() => undefined) }
    this.markOverflow(projectId)
  }

  private enqueue(projectId: string, projectName: string, projectPath: string, event: string, absolutePath: string): void {
    if (this.degraded.has(projectId)) return
    let path: string
    try { path = containedRelative(projectPath, absolutePath) } catch { return }
    const knownEntries = this.knownEntries.get(projectId) ?? new Set<string>()
    if ((event === 'add' || event === 'addDir') && !knownEntries.has(path)) {
      if (knownEntries.size >= this.maximumWatchedEntries) { this.degradeProject(projectId); return }
      knownEntries.add(path)
      this.knownEntries.set(projectId, knownEntries)
    } else if (event === 'unlink' || event === 'unlinkDir') knownEntries.delete(path)
    if (!this.backendReady.has(projectId)) return
    const allowMissingLeaf = event === 'unlink' || event === 'unlinkDir'
    const key = `${projectId}\0${allowMissingLeaf ? 'missing' : 'existing'}\0${path}`
    if (this.validationKeys.has(key)) return
    if (this.validationQueue.length + this.activeValidations >= this.maximumQueuedValidations) { this.markOverflow(projectId); return }
    this.validationKeys.add(key)
    this.validationQueue.push({ key, projectId, projectName, path, allowMissingLeaf })
    this.drainValidations()
  }

  private drainValidations(): void {
    while (!this.closed && this.activeValidations < this.maximumConcurrentValidations) {
      const item = this.validationQueue.shift()
      if (!item) return
      this.activeValidations += 1
      void this.validate(item).finally(() => {
        this.activeValidations -= 1
        this.validationKeys.delete(item.key)
        this.drainValidations()
      })
    }
  }

  private async validate(item: PendingValidation): Promise<void> {
    try {
      await this.pathGuard.verifyPath(this.registry.projectRoot, item.projectName, item.path, { allowMissingLeaf: item.allowMissingLeaf })
      if (!this.closed) this.recordPath(item.projectId, item.path)
    } catch {}
  }

  private recordPath(projectId: string, path: string): void {
    const pending = this.pending.get(projectId) ?? new Set<string>()
    const currentBytes = this.pendingBytes.get(projectId) ?? 0
    const addedBytes = pending.has(path) ? 0 : Buffer.byteLength(JSON.stringify(path), 'utf8') + 1
    if (pending.size < this.maximumPaths && currentBytes + addedBytes <= this.maximumBatchBytes) {
      pending.add(path)
      this.pendingBytes.set(projectId, currentBytes + addedBytes)
    } else this.overflowed.add(projectId)
    this.pending.set(projectId, pending)
    this.scheduleFlush(projectId)
  }

  private markOverflow(projectId: string): void {
    if (this.closed) return
    this.overflowed.add(projectId)
    this.scheduleFlush(projectId)
  }

  private scheduleFlush(projectId: string): void {
    if (this.timers.has(projectId)) return
    const timer = setTimeout(() => {
      this.timers.delete(projectId)
      const paths = [...(this.pending.get(projectId) ?? [])].sort()
      this.pending.delete(projectId)
      this.pendingBytes.delete(projectId)
      const overflow = this.overflowed.delete(projectId)
      if (!this.closed && (paths.length > 0 || overflow)) this.emit({ projectId, paths, overflow })
    }, this.debounceMs)
    timer.unref?.()
    this.timers.set(projectId, timer)
  }

  async close(): Promise<void> {
    this.closed = true
    this.validationQueue.length = 0
    this.validationKeys.clear()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.pending.clear()
    this.pendingBytes.clear()
    this.overflowed.clear()
    this.degraded.clear()
    this.backendReady.clear()
    this.generations.clear()
    this.generationSchedule.clear()
    this.knownEntries.clear()
    if (this.generationTimer) clearInterval(this.generationTimer)
    this.generationTimer = undefined
    await Promise.all([...this.backends.values()].map((backend) => backend.close()))
    this.backends.clear()
  }
}
