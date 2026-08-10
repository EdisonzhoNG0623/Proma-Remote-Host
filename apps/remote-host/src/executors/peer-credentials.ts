import type { PeerCredentialProvider } from './executor-server.js'

/**
 * Node does not expose Linux SO_PEERCRED. Production wiring must replace this
 * with the audited native peer-credential helper; null deliberately fails closed.
 */
export const unavailableProductionPeerCredentials: PeerCredentialProvider = () => null

/** Explicit development-only mode. Same-UID peers are fully trusted. */
export function createUnsafeSameUidPeerCredentials(): PeerCredentialProvider {
  if (typeof process.getuid !== 'function') throw new Error('Unsafe same-UID mode requires a POSIX host')
  const uid = process.getuid()
  return () => ({ uid })
}
