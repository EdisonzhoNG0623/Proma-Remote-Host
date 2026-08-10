import { describe, expect, test } from 'bun:test'
import { opaqueProjectId, parseProjectName, parseRelativeProjectPath, ProjectServiceError } from './path-policy.js'

describe('project path policy', () => {
  test('accepts only single safe project names', () => {
    expect(parseProjectName('elevit')).toBe('elevit')
    expect(parseProjectName('demo.v2-test')).toBe('demo.v2-test')
    for (const value of ['', '.', '..', '../escape', 'a/b', 'a\\b', '/absolute', 'C:\\absolute', 'a\0b', 'a b']) {
      expect(() => parseProjectName(value)).toThrow(ProjectServiceError)
    }
  })

  test('rejects traversal, absolute paths, empty segments, NUL, and platform separators', () => {
    expect(parseRelativeProjectPath('src/index.ts')).toBe('src/index.ts')
    for (const value of ['', '.', '..', '../x', 'a/../x', 'a//x', '/etc/passwd', 'C:\\Windows', 'a\\b', 'a\0b', `bad-${String.fromCharCode(0xd800)}`]) {
      expect(() => parseRelativeProjectPath(value)).toThrow(ProjectServiceError)
    }
  })

  test('project IDs are stable opaque identifiers and do not expose paths', () => {
    const first = opaqueProjectId('instance-1', 'elevit')
    expect(first).toBe(opaqueProjectId('instance-1', 'elevit'))
    expect(first).not.toContain('elevit')
    expect(first).not.toContain('/opt/ai/projects')
    expect(first).not.toBe(opaqueProjectId('instance-2', 'elevit'))
  })
})
