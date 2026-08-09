import { resolve } from 'node:path'

const SECRET_KEY = /(?:authorization|cookie|credential|password|secret|token|api[_-]?key|access[_-]?key|refresh[_-]?token)/i
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi
const BEARER = /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi
const COMMON_TOKEN = /\b(?:sk|sk-ant|ghp|github_pat|xox[baprs]|AKIA)[-_A-Za-z0-9]{12,}\b/g
const TOKEN_ASSIGNMENT = /\b(token|secret|password|api[_-]?key)=([^\s&]+)/gi
const POSIX_HOME = /\/home\/[A-Za-z0-9._-]+/g
const WINDOWS_HOME = /[A-Za-z]:\\Users\\[^\\\s]+/g
const PROJECT = /\/opt\/ai\/projects\/[A-Za-z0-9._-]+/g

export interface RuntimeProbeFixture {
  schemaVersion: 1
  runtime: 'pi' | 'claude-code' | 'codex'
  generatedAt: string
  platform: {
    os: string
    arch: string
    node: string
  }
  available: boolean
  version?: string
  evidence: Record<string, unknown>
  unavailableReason?: string
}

function redactString(input: string): string {
  let value = input
  const homes = [process.env.HOME, process.env.USERPROFILE].filter((item): item is string => Boolean(item))
  for (const home of homes) {
    const normalized = resolve(home)
    value = value.split(home).join('<HOME>')
    value = value.split(normalized).join('<HOME>')
    value = value.split(normalized.replaceAll('\\', '/')).join('<HOME>')
  }

  return value
    .replace(BEARER, 'Bearer <REDACTED>')
    .replace(COMMON_TOKEN, '<REDACTED_TOKEN>')
    .replace(TOKEN_ASSIGNMENT, '$1=<REDACTED>')
    .replace(EMAIL, '<REDACTED_EMAIL>')
    .replace(POSIX_HOME, '<HOME>')
    .replace(WINDOWS_HOME, '<HOME>')
    .replace(PROJECT, '<PROJECT_ROOT>/<PROJECT>')
}

export function sanitizeFixture(value: unknown, key = ''): unknown {
  if (SECRET_KEY.test(key)) return '<REDACTED>'
  if (typeof value === 'string') return redactString(value)
  if (Array.isArray(value)) return value.map((item) => sanitizeFixture(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [childKey, sanitizeFixture(childValue, childKey)]),
    )
  }
  return value
}

const FORBIDDEN_SERIALIZED = [
  /\bBearer\s+(?!<REDACTED>)[A-Za-z0-9]/i,
  /\b(?:sk|sk-ant|ghp|github_pat|xox[baprs]|AKIA)[-_A-Za-z0-9]{12,}\b/,
  /\/home\/[A-Za-z0-9._-]+/,
  /[A-Za-z]:\\Users\\[^\\\s]+/,
  /\/opt\/ai\/projects\/[A-Za-z0-9._-]+/,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
]

export function assertFixtureIsRedacted(value: unknown): void {
  const serialized = JSON.stringify(value)
  for (const pattern of FORBIDDEN_SERIALIZED) {
    if (pattern.test(serialized)) {
      throw new Error(`Fixture contains forbidden sensitive pattern: ${pattern}`)
    }
  }
}
