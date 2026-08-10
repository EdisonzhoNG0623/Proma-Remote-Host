import { createHash } from 'node:crypto'
import type { RemoteRuntimeCapability } from '@proma/remote-host-protocol'

export const CODEX_VERSION = '0.147.0'

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function codexCapability(available: boolean, unavailableReason?: string): RemoteRuntimeCapability {
  const digest = sha256(JSON.stringify({ version: CODEX_VERSION, experimentalApi: false, adapterContractVersion: 1 }))
  return {
    runtimeKind: 'codex',
    adapterMode: 'codex-app-server',
    version: CODEX_VERSION,
    digest,
    available,
    ...(unavailableReason ? { unavailableReason } : {}),
    features: {
      history: true,
      streaming: true,
      approvals: false,
      questions: true,
      interrupt: true,
      imageInput: false,
      fileInput: false,
    },
  }
}
