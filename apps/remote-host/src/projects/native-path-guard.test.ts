import { describe, expect, test } from 'bun:test'
import { decodeTreeRecords, nativePathGuardPlan } from './native-path-guard.js'

describe('Linux openat2 helper command codec', () => {
  test('constructs fixed shell-free helper plans without accepting arbitrary operations', () => {
    expect(nativePathGuardPlan('/trusted/helper', 'read', '/opt/ai/projects', 'elevit', 'src/index.ts', 1024)).toEqual({
      executable: '/trusted/helper',
      args: ['read', '/opt/ai/projects', 'elevit', 'src/index.ts', '1024'],
    })
    expect(() => nativePathGuardPlan('/trusted/helper', 'read' as never, '/tmp/root', '../escape', 'x', 1)).toThrow()
  })

  test('decodes length-prefixed tree records and rejects truncated output', () => {
    const first = Buffer.from('src')
    const second = Buffer.from('src/index.ts')
    const output = Buffer.concat([
      Buffer.from([0x64, 0, 0, 0, first.length]), first,
      Buffer.from([0x66, 0, 0, 0, second.length]), second,
    ])
    expect(decodeTreeRecords(output)).toEqual([
      { path: 'src', kind: 'directory' },
      { path: 'src/index.ts', kind: 'file' },
    ])
    expect(() => decodeTreeRecords(output.subarray(0, output.length - 1))).toThrow('truncated')
  })
})
