import { TokenStore } from '../auth/token-store.js'
import type { RemoteHostPaths } from '../config/paths.js'

export async function runPairCommand(
  paths: RemoteHostPaths,
  options: { json: boolean; write?: (text: string) => void },
): Promise<{ tokenId: string; token: string; createdAt: string }> {
  const pairing = await new TokenStore(paths).pair()
  const write = options.write ?? ((text: string) => process.stdout.write(text))
  const output = options.json
    ? JSON.stringify(pairing)
    : `Token ID: ${pairing.tokenId}\nBearer token (shown once): ${pairing.token}`
  write(`${output}\n`)
  return pairing
}
