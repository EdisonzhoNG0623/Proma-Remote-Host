import { REMOTE_HOST_SCHEMA } from './generated.js'

type SchemaNode = Record<string, unknown>
type JsonRecord = Record<string, unknown>

const BLOCKED_DYNAMIC_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export class RemoteHostContractError extends Error {
  constructor(message: string, readonly valuePath: string) {
    super(`${valuePath}: ${message}`)
    this.name = 'RemoteHostContractError'
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asSchema(value: unknown, path: string): SchemaNode {
  if (!isRecord(value)) throw new RemoteHostContractError('invalid schema node', path)
  return value
}

function resolveReference(reference: string): SchemaNode {
  if (!reference.startsWith('#/$defs/')) throw new RemoteHostContractError(`unsupported schema reference ${reference}`, '$schema')
  const name = reference.slice('#/$defs/'.length)
  const definitions = asSchema(REMOTE_HOST_SCHEMA.$defs, '$schema.$defs')
  return asSchema(definitions[name], `$schema.$defs.${name}`)
}

function cloneUnknown(value: unknown, path: string): unknown {
  if (Array.isArray(value)) return value.map((item, index) => cloneUnknown(item, `${path}[${index}]`))
  if (isRecord(value)) {
    const output: JsonRecord = {}
    for (const [key, child] of Object.entries(value)) {
      if (!BLOCKED_DYNAMIC_KEYS.has(key)) output[key] = cloneUnknown(child, `${path}.${key}`)
    }
    return output
  }
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value
  throw new RemoteHostContractError('value is not JSON-compatible', path)
}

function assertLiteralRules(schema: SchemaNode, value: unknown, path: string): void {
  if ('const' in schema && !Object.is(schema.const, value)) {
    throw new RemoteHostContractError(`expected constant ${JSON.stringify(schema.const)}`, path)
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => Object.is(item, value))) {
    throw new RemoteHostContractError(`expected one of ${schema.enum.map((item) => JSON.stringify(item)).join(', ')}`, path)
  }
}

function canonicalize(schemaValue: unknown, value: unknown, path: string): unknown {
  const schema = asSchema(schemaValue, '$schema')
  if (typeof schema.$ref === 'string') return canonicalize(resolveReference(schema.$ref), value, path)

  if (Array.isArray(schema.allOf)) {
    const parts = schema.allOf.map((part) => canonicalize(part, value, path))
    if (parts.every(isRecord)) return Object.assign({}, ...parts)
    const first = parts[0]
    if (parts.every((part) => Object.is(part, first))) return first
    throw new RemoteHostContractError('allOf branches produced incompatible values', path)
  }

  if (Array.isArray(schema.oneOf)) {
    const successes: unknown[] = []
    for (const candidate of schema.oneOf) {
      try {
        successes.push(canonicalize(candidate, value, path))
      } catch (error) {
        if (!(error instanceof RemoteHostContractError)) throw error
      }
    }
    if (successes.length !== 1) {
      throw new RemoteHostContractError(`expected exactly one matching schema branch, got ${successes.length}`, path)
    }
    return successes[0]
  }

  assertLiteralRules(schema, value, path)
  const type = schema.type
  if (type === undefined) return cloneUnknown(value, path)

  if (type === 'object') {
    if (!isRecord(value)) throw new RemoteHostContractError('expected object', path)
    const properties = isRecord(schema.properties) ? schema.properties : {}
    const required = Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === 'string') : []
    for (const key of required) {
      if (!(key in value)) throw new RemoteHostContractError(`missing required property ${key}`, path)
    }

    const output: JsonRecord = {}
    for (const [key, childSchema] of Object.entries(properties)) {
      if (key in value) output[key] = canonicalize(childSchema, value[key], `${path}.${key}`)
    }

    const additional = schema.additionalProperties
    if (additional === true || isRecord(additional)) {
      for (const [key, child] of Object.entries(value)) {
        if (key in properties || BLOCKED_DYNAMIC_KEYS.has(key)) continue
        output[key] = additional === true ? cloneUnknown(child, `${path}.${key}`) : canonicalize(additional, child, `${path}.${key}`)
      }
    }
    return output
  }

  if (type === 'array') {
    if (!Array.isArray(value)) throw new RemoteHostContractError('expected array', path)
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) throw new RemoteHostContractError(`array exceeds maxItems ${schema.maxItems}`, path)
    const itemSchema = schema.items
    return itemSchema === undefined ? value.map((item, index) => cloneUnknown(item, `${path}[${index}]`)) : value.map((item, index) => canonicalize(itemSchema, item, `${path}[${index}]`))
  }

  if (type === 'string') {
    if (typeof value !== 'string') throw new RemoteHostContractError('expected string', path)
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) throw new RemoteHostContractError(`string shorter than minLength ${schema.minLength}`, path)
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) throw new RemoteHostContractError(`string exceeds maxLength ${schema.maxLength}`, path)
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) throw new RemoteHostContractError(`string does not match ${schema.pattern}`, path)
    return value
  }

  if (type === 'integer') {
    if (!Number.isInteger(value)) throw new RemoteHostContractError('expected integer', path)
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new RemoteHostContractError('expected finite number', path)
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new RemoteHostContractError('expected boolean', path)
  } else {
    throw new RemoteHostContractError(`unsupported schema type ${String(type)}`, '$schema')
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) throw new RemoteHostContractError(`number below minimum ${schema.minimum}`, path)
    if (typeof schema.maximum === 'number' && value > schema.maximum) throw new RemoteHostContractError(`number above maximum ${schema.maximum}`, path)
  }
  return value
}

export function decodeRemoteHostDefinition<T>(definitionName: string, value: unknown): T {
  const definitions = asSchema(REMOTE_HOST_SCHEMA.$defs, '$schema.$defs')
  const definition = definitions[definitionName]
  if (!definition) throw new RemoteHostContractError(`unknown definition ${definitionName}`, '$schema.$defs')
  return canonicalize(definition, value, '$') as T
}
