import { createHash } from 'node:crypto'
import type { RemoteRuntimeCapability } from '@proma/remote-host-protocol'

export const CLAUDE_SDK_VERSION = '0.3.226'
export const CLAUDE_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'

const ADAPTER_CONTRACT_VERSION = 1

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function baseCapability(): RemoteRuntimeCapability {
  const digest = sha256(JSON.stringify({
    adapterContractVersion: ADAPTER_CONTRACT_VERSION,
    sdk: CLAUDE_SDK_PACKAGE,
    version: CLAUDE_SDK_VERSION,
  }))
  return {
    runtimeKind: 'claude-code',
    adapterMode: 'claude-agent-sdk',
    version: CLAUDE_SDK_VERSION,
    digest,
    available: false,
    features: {
      history: true,
      streaming: true,
      approvals: false,
      questions: false,
      interrupt: true,
      imageInput: true,
      fileInput: true,
    },
  }
}

export interface ClaudeCapabilityProbeOptions {
  permissionBrokerEnabled: boolean
  sdkAvailable?: boolean
}

export function probeClaudeCapability(options: ClaudeCapabilityProbeOptions): RemoteRuntimeCapability {
  const capability = baseCapability()
  try {
    if (options.sdkAvailable === false) throw new Error('Claude Agent SDK is not available')
    capability.digest = sha256(JSON.stringify({
      adapterContractVersion: ADAPTER_CONTRACT_VERSION,
      sdk: CLAUDE_SDK_PACKAGE,
      version: CLAUDE_SDK_VERSION,
      available: true,
    }))
    capability.available = true
    capability.features.approvals = options.permissionBrokerEnabled
    return capability
  } catch (error) {
    capability.unavailableReason = error instanceof Error ? error.message : 'Claude runtime probe failed'
    return capability
  }
}
