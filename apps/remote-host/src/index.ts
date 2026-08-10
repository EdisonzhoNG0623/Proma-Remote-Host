#!/usr/bin/env node
import { TokenStore } from './auth/token-store.js'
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
      handleAuthorizedRequest = createProjectRouteHandler({
        registry,
        files: new FileService(registry, pathGuard),
        git: new GitService(registry, defaultNativePathGuardHelperPath()),
        onProjectCreated: (projectId) => projectWatcher?.watch(projectId),
      })
      onAuthorizedWebSocket = (connection, request) => {
        if (request.pathname !== '/v1/projects/events') return connection.close(1008, 'unsupported_stream')
        eventStream.add(connection)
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
    await projectWatcher?.close().catch(() => undefined)
    throw error
  }
  process.stdout.write(`${JSON.stringify({ status: 'listening', host: server.host, port: server.port, deploymentMode: runtime.config.deploymentMode, productionReady: runtime.productionReady })}\n`)
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop); process.off('SIGTERM', stop)
      const watcherClosed = projectWatcher ? projectWatcher.close().catch(() => undefined) : Promise.resolve()
      void watcherClosed.then(() => server.close()).finally(resolve)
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
