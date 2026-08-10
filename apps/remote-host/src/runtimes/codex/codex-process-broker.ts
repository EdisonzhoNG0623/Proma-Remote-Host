import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'

export interface CodexProcessBrokerEvents {
  notification: (method: string, params: unknown) => void
  exit: (code: number | null, signal: NodeJS.Signals | null) => void
}

export interface CodexProcessBroker {
  spawn(): Promise<void>
  onEvent(events: Partial<CodexProcessBrokerEvents>): void
  probe(): Promise<{ version: string; experimentalApi: boolean }>
  createThread(): Promise<string>
  sendTurn(threadId: string, text: string): Promise<string>
  interrupt(threadId: string, turnId: string): Promise<void>
  respondUserInput(requestId: string, response: unknown): Promise<void>
  readHistory(threadId: string): Promise<unknown[]>
  dispose(): void
}

type JsonRpcResponse = { jsonrpc: '2.0'; id: number | string; result?: unknown; error?: { code: number; message: string } }
type JsonRpcNotification = { jsonrpc: '2.0'; method: string; params?: unknown }

export class CodexAppServerBroker implements CodexProcessBroker {
  private process: ChildProcess | null = null
  private nextId = 1
  private readonly pending = new Map<number | string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private lineBuffer = ''
  private initialized = false
  private readonly events: CodexProcessBrokerEvents = { notification: () => undefined, exit: () => undefined }

  onEvent(events: Partial<CodexProcessBrokerEvents>): void {
    if (events.notification) this.events.notification = events.notification
    if (events.exit) this.events.exit = events.exit
  }

  async spawn(): Promise<void> {
    if (this.process) return
    this.process = spawn('npx', ['@anthropic-ai/codex@0.147.0', 'app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this.process.on('exit', (code, signal) => {
      this.pending.forEach(({ reject }) => reject(new Error(`Codex process exited (${code ?? signal})`)))
      this.pending.clear()
      this.events.exit(code, signal)
    })

    const rl = createInterface({ input: this.process.stdout!, crlfDelay: Infinity })
    rl.on('line', (line: string) => {
      if (!line.trim()) return
      try {
        const msg = JSON.parse(line) as JsonRpcResponse | JsonRpcNotification
        if ('id' in msg && msg.id !== null && msg.id !== undefined) {
          const pending = this.pending.get(msg.id)
          if (!pending) return
          this.pending.delete(msg.id)
          if (msg.error) pending.reject(new Error(msg.error.message))
          else pending.resolve(msg.result)
        } else if ('method' in msg) {
          this.events.notification(msg.method, msg.params)
        }
      } catch { /* ignore unparseable lines */ }
    })

    this.process.stderr?.on('data', (_chunk: Buffer) => {
      // stderr from app-server is diagnostic; suppress in normal operation
    })

    try {
      const result = await this.rpcCall('initialize', {
        protocolVersion: '0.1.0',
        capabilities: { experimentalApi: false },
        clientInfo: { name: 'proma-remote-host', version: '0.1.0' },
      })
      const caps = result as Record<string, unknown>
      if (!caps || typeof caps.protocolVersion !== 'string') throw new Error('Codex app-server initialize returned invalid capabilities')
      this.initialized = true
    } catch (error) {
      this.killProcess()
      throw error
    }
  }

  async probe(): Promise<{ version: string; experimentalApi: boolean }> {
    await this.ensureSpawned()
    return { version: '0.147.0', experimentalApi: false }
  }

  async createThread(): Promise<string> {
    await this.ensureSpawned()
    const result = await this.rpcCall('threads/create', {})
    const obj = result as Record<string, unknown>
    if (typeof obj.id !== 'string') throw new Error('Codex app-server returned invalid thread id')
    return obj.id
  }

  async sendTurn(threadId: string, text: string): Promise<string> {
    await this.ensureSpawned()
    const result = await this.rpcCall('threads/send', {
      threadId,
      message: { role: 'user', content: [{ type: 'text', text }] },
    })
    const obj = result as Record<string, unknown>
    if (typeof obj.turnId !== 'string') throw new Error('Codex app-server returned invalid turn id')
    return obj.turnId
  }

  async interrupt(threadId: string, turnId: string): Promise<void> {
    if (!this.process || !this.initialized) return
    try {
      await this.rpcCall('threads/cancel', { threadId, turnId })
    } catch { /* best-effort interrupt */ }
  }

  async respondUserInput(requestId: string, response: unknown): Promise<void> {
    if (!this.process || !this.initialized) return
    await this.rpcCall('notifications/respondUserInput', { requestId, response })
  }

  async readHistory(threadId: string): Promise<unknown[]> {
    if (!this.process || !this.initialized) return []
    try {
      const result = await this.rpcCall('threads/history', { threadId })
      const obj = result as Record<string, unknown>
      if (!Array.isArray(obj.items)) return []
      return obj.items
    } catch { return [] }
  }

  dispose(): void {
    this.killProcess()
  }

  private async ensureSpawned(): Promise<void> {
    if (!this.process || !this.initialized) await this.spawn()
  }

  private rpcCall(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Codex JSON-RPC timeout: ${method}`))
      }, 30_000)
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timeout); resolve(value) },
        reject: (error) => { clearTimeout(timeout); reject(error) },
      })
      try {
        this.process!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timeout)
        reject(error)
      }
    })
  }

  private killProcess(): void {
    if (!this.process) return
    this.initialized = false
    try { this.process.stdin?.end() } catch { /* ignore */ }
    try { this.process.kill('SIGTERM') } catch { /* ignore */ }
    setTimeout(() => {
      try { this.process?.kill('SIGKILL') } catch { /* ignore */ }
    }, 5_000)
    this.process = null
  }
}
