#!/usr/bin/env node
import { resolve } from 'node:path'
import { TokenStore } from './auth/token-store.js'
import { BlobStore } from './attachments/blob-store.js'
import { SessionEventHub, SnapshotRequiredError } from './events/event-hub.js'
import { runDoctor } from './commands/doctor.js'
import { runPairCommand } from './commands/pair.js'
import { loadOrCreateHostRuntimeConfig } from './config/config-store.js'
import { createRemoteHostPaths, executorSocketPath } from './config/paths.js'
import { startExecutorServer } from './executors/executor-server.js'
import { FileService } from './projects/file-service.js'
import { GitService } from './projects/git-service.js'
import { defaultNativePathGuardHelperPath, NativePathGuard } from './projects/native-path-guard.js'
import { ProjectEventStream } from './projects/project-event-stream.js'
import { ProjectRegistry } from './projects/project-registry.js'
import { createProjectRouteHandler } from './projects/project-routes.js'
import { ProjectWatcher } from './projects/project-watcher.js'
import { createUnsafeSameUidPeerCredentials, unavailableProductionPeerCredentials } from './executors/peer-credentials.js'
import { createRemoteHostHello } from './server/hello.js'
import { startRemoteHostHttpServer } from './server/http-server.js'
import { DEFAULT_SERVER_LIMITS } from './server/limits.js'
import { SessionCoordinator } from './sessions/session-coordinator.js'
import { SessionLockManager } from './sessions/session-lock.js'
import { createSessionRouteHandler } from './sessions/session-routes.js'
import { SessionStore } from './sessions/session-store.js'

let runtimeFailureFence: ReturnType<typeof setInterval> | undefined
function retainRuntimeFailureFence(message: string): void {
  if (!runtimeFailureFence) runtimeFailureFence = setInterval(() => undefined, 60_000)
  process.stderr.write(`${message}\n`)
}

function optionValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function runtimeArgument(value: string | undefined): 'pi' | 'claude-code' | 'codex' {
  if (value === 'pi' || value === 'claude-code' || value === 'codex') return value
  throw new Error('Expected --runtime pi|claude-code|codex')
}

async function serve(args: string[]): Promise<void> {
  const unsafeDevSameUid = args.includes('--unsafe-dev-same-uid')
  const paths = createRemoteHostPaths({ stateDirectory: optionValue(args, '--state-dir') })
  const runtime = await loadOrCreateHostRuntimeConfig(paths, { deploymentMode: unsafeDevSameUid ? 'unsafe-dev-same-uid' : 'production' })
  const tokenStore = new TokenStore(paths)
  let projectWatcher: ProjectWatcher | undefined
  let sessionCoordinator: SessionCoordinator | undefined
  let server: Awaited<ReturnType<typeof startRemoteHostHttpServer>>
  try {
    let handleAuthorizedRequest: Parameters<typeof startRemoteHostHttpServer>[0]['handleAuthorizedRequest']
    let onAuthorizedWebSocket: Parameters<typeof startRemoteHostHttpServer>[0]['onAuthorizedWebSocket']
    if (process.platform === 'linux') {
      const pathGuard = new NativePathGuard()
      const registry = new ProjectRegistry({ instanceId: runtime.config.instanceId, projectRoot: runtime.config.projectRoot, pathGuard })
      const projects = await registry.scan()
      const eventStream = new ProjectEventStream()
      projectWatcher = new ProjectWatcher(registry, pathGuard, (event) => eventStream.publish(event))
      for (const project of projects) await projectWatcher.watch(project.id)
      const projectRoutes = createProjectRouteHandler({
        registry,
        files: new FileService(registry, pathGuard),
        git: new GitService(registry, defaultNativePathGuardHelperPath()),
        onProjectCreated: (projectId) => projectWatcher?.watch(projectId),
      })
      const sessionStore = new SessionStore(paths.stateDirectory)
      const blobStore = new BlobStore(paths.stateDirectory, sessionStore)
      const sessionEvents = new SessionEventHub({ bootId: runtime.bootId, maximumReplayEvents: 2_048 })
      sessionCoordinator = new SessionCoordinator({
        store: sessionStore,
        blobs: blobStore,
        events: sessionEvents,
        locks: new SessionLockManager(resolve(paths.stateDirectory, 'session-locks')),
        adapters: [],
        projectExists: async (projectId) => { try { registry.get(projectId); return true } catch { return false } },
      })
      await sessionCoordinator.initialize()
      const sessionRoutes = createSessionRouteHandler({ coordinator: sessionCoordinator, blobs: blobStore })
      handleAuthorizedRequest = async (request, responder) => await projectRoutes(request, responder) || await sessionRoutes(request, responder)
      onAuthorizedWebSocket = (connection, request) => {
        if (request.pathname === '/v1/projects/events') { eventStream.add(connection); return }
        const match = /^\/v1\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/events$/.exec(request.pathname)
        if (!match || !request.cursor) return connection.close(1008, 'snapshot_required')
        void sessionCoordinator!.subscribe(request.principalId, match[1]!, request.cursor, (event) => connection.sendEvent(event)).then((stop) => connection.onClose(stop)).catch((error) => {
          connection.close(1008, error instanceof SnapshotRequiredError ? 'snapshot_required' : 'unsupported_stream')
        })
      }
    }
    server = await startRemoteHostHttpServer({
      host: runtime.config.listen.host,
      port: runtime.config.listen.port,
      tokenStore,
      getHello: () => createRemoteHostHello(runtime),
      handleAuthorizedRequest,
      onAuthorizedWebSocket,
    })
  } catch (error) {
    const cleanup = await Promise.allSettled([
      sessionCoordinator?.close() ?? Promise.resolve(),
      projectWatcher?.close() ?? Promise.resolve(),
    ])
    const cleanupErrors = cleanup.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason)
    if (cleanupErrors.length > 0) {
      retainRuntimeFailureFence('Remote Host retained the control process because runtime fencing failed during initialization')
      throw new AggregateError([error, ...cleanupErrors], 'Remote Host initialization and runtime fencing both failed')
    }
    throw error
  }
  process.stdout.write(`${JSON.stringify({ status: 'listening', host: server.host, port: server.port, deploymentMode: runtime.config.deploymentMode, productionReady: runtime.productionReady })}\n`)
  await new Promise<void>((resolve, reject) => {
    const stop = () => {
      process.off('SIGINT', stop); process.off('SIGTERM', stop)
      sessionCoordinator?.beginShutdown()
      void (async () => {
        const serverResult = await Promise.allSettled([server.close()])
        const cleanup = await Promise.allSettled([
          sessionCoordinator?.close() ?? Promise.resolve(),
          projectWatcher?.close() ?? Promise.resolve(),
        ])
        const cleanupErrors = [...serverResult, ...cleanup].filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason)
        if (cleanupErrors.length > 0) {
          retainRuntimeFailureFence('Remote Host retained the control process because runtime fencing failed during shutdown')
          throw new AggregateError(cleanupErrors, 'Remote Host shutdown could not fence all runtimes')
        }
      })().then(resolve, reject)
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  })
}

async function executor(args: string[]): Promise<void> {
  const unsafeDevSameUid = args.includes('--unsafe-dev-same-uid')
  const runtimeKind = runtimeArgument(optionValue(args, '--runtime'))
  const paths = createRemoteHostPaths({ stateDirectory: optionValue(args, '--state-dir'), runtimeSocketDirectory: optionValue(args, '--socket-dir') })
  const runtime = await loadOrCreateHostRuntimeConfig(paths, { deploymentMode: unsafeDevSameUid ? 'unsafe-dev-same-uid' : 'production' })
  if (typeof process.getuid !== 'function') throw new Error('Executor service requires Linux')
  const executorUid = process.getuid()
  const controlUid = unsafeDevSameUid ? executorUid : -1
  if (!unsafeDevSameUid) throw new Error('Production executor requires the native SO_PEERCRED helper and systemd provisioning')
  const server = await startExecutorServer({
    socketPath: executorSocketPath(paths, runtimeKind), runtimeKind, workerGeneration: 0,
    executorUid, expectedControlUid: controlUid, unsafeDevSameUid, maxJsonLineBytes: DEFAULT_SERVER_LIMITS.maxJsonLineBytes,
    peerCredentialProvider: unsafeDevSameUid ? createUnsafeSameUidPeerCredentials() : unavailableProductionPeerCredentials,
    handleRequest: async (request) => request.method === 'runtime.probe'
      ? { available: false, reason: 'runtime_adapter_not_implemented' }
      : Promise.reject(new Error('Runtime adapter not implemented')),
  })
  await new Promise<void>((resolve) => {
    const stop = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); void server.close().finally(resolve) }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  })
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const [command] = args
  const paths = createRemoteHostPaths({ stateDirectory: optionValue(args, '--state-dir') })
  if (command === 'serve') return serve(args)
  if (command === 'pair') {
    await loadOrCreateHostRuntimeConfig(paths, { deploymentMode: args.includes('--unsafe-dev-same-uid') ? 'unsafe-dev-same-uid' : 'production' })
    await runPairCommand(paths, { json: args.includes('--json') })
    return
  }
  if (command === 'revoke') {
    const tokenId = args[1]
    if (!tokenId) throw new Error('revoke requires a tokenId')
    const revoked = await new TokenStore(paths).revoke(tokenId)
    process.stdout.write(`${JSON.stringify({ revoked })}\n`)
    return
  }
  if (command === 'doctor') {
    const result = await runDoctor(paths)
    process.stdout.write(args.includes('--json') ? `${JSON.stringify(result)}\n` : `${JSON.stringify(result, null, 2)}\n`)
    return
  }
  if (command === 'executor') return executor(args)
  throw new Error('Usage: proma-remote-host serve|pair --json|revoke <tokenId>|doctor --json|executor --runtime <kind>')
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Remote Host failed'}\n`)
    process.exitCode = 1
  })
}
