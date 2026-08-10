const SECRET_KEY = /(?:authorization|cookie|credential|password|secret|token|api[_-]?key)/i
const BEARER = /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi
const REMOTE_HOST_TOKEN = /\bprh_[A-Za-z0-9_-]{32,}\b/g

export function redactForLog(value: unknown, key = ''): unknown {
  if (SECRET_KEY.test(key)) return '<REDACTED>'
  if (typeof value === 'string') return value.replace(BEARER, 'Bearer <REDACTED>').replace(REMOTE_HOST_TOKEN, '<REDACTED_TOKEN>')
  if (Array.isArray(value)) return value.map((item) => redactForLog(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redactForLog(child, childKey)]))
  }
  return value
}
