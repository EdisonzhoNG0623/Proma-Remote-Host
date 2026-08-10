import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { PiModelProxyConfig } from './pi-model-proxy.js'

function positiveInteger(value: string | undefined, name: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`Invalid ${name}`)
  return parsed
}

async function credentialFromEnvironment(env: NodeJS.ProcessEnv): Promise<(() => Promise<string>) | undefined> {
  if (env.PROMA_PI_PROVIDER_CREDENTIAL_FILE) {
    const path = env.PROMA_PI_PROVIDER_CREDENTIAL_FILE
    const initial = await lstat(path)
    if (!initial.isFile() || initial.isSymbolicLink() || (process.platform !== 'win32' && ((initial.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && initial.uid !== process.getuid())))) throw new Error('Pi provider credential file must be a private regular file owned by the control user')
    return async () => {
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const current = await handle.stat()
        if (!current.isFile() || current.dev !== initial.dev || current.ino !== initial.ino || current.uid !== initial.uid || (process.platform !== 'win32' && (current.mode & 0o077) !== 0) || current.size > 16_384) throw new Error('Pi provider credential file identity changed')
        const credential = (await handle.readFile('utf8')).trim()
        if (!credential) throw new Error('Pi provider credential file is empty')
        return credential
      } finally { await handle.close() }
    }
  }
  if (env.PROMA_PI_PROVIDER_CREDENTIAL) {
    const credential = env.PROMA_PI_PROVIDER_CREDENTIAL
    return async () => credential
  }
  return undefined
}

export async function loadPiModelProxyConfig(env: NodeJS.ProcessEnv = process.env): Promise<PiModelProxyConfig | undefined> {
  const values = [env.PROMA_PI_PROVIDER_ID, env.PROMA_PI_MODEL_ID, env.PROMA_PI_MODEL_API, env.PROMA_PI_UPSTREAM_BASE_URL]
  const credential = await credentialFromEnvironment(env)
  if (values.every((value) => value === undefined) && !credential) return undefined
  if (values.some((value) => !value) || !credential) throw new Error('Pi model proxy configuration is incomplete')
  const auth = env.PROMA_PI_PROVIDER_AUTH ?? 'bearer'
  if (auth !== 'bearer' && auth !== 'x-api-key') throw new Error('Invalid Pi provider auth mode')
  const input = (env.PROMA_PI_MODEL_INPUT ?? 'text').split(',').map((item) => item.trim()).filter(Boolean)
  if (input.some((item) => item !== 'text' && item !== 'image') || !input.includes('text')) throw new Error('Invalid Pi model input capability')
  return {
    providerId: values[0]!, modelId: values[1]!, api: values[2]!, upstreamBaseUrl: values[3]!, auth, credential,
    model: {
      name: env.PROMA_PI_MODEL_NAME ?? values[1]!, reasoning: env.PROMA_PI_MODEL_REASONING === 'true', input: input as Array<'text' | 'image'>,
      contextWindow: positiveInteger(env.PROMA_PI_MODEL_CONTEXT_WINDOW ?? '128000', 'Pi model context window'),
      maxTokens: positiveInteger(env.PROMA_PI_MODEL_MAX_TOKENS ?? '8192', 'Pi model max tokens'),
    },
  }
}
