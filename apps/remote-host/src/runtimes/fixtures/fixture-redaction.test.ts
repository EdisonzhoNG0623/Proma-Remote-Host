import { describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertFixtureIsRedacted, sanitizeFixture } from './fixture-redaction.js'

describe('runtime fixture redaction', () => {
  test('redacts secrets, identities, homes, and project paths recursively', () => {
    const value = sanitizeFixture({
      authorization: 'Bearer raw-token',
      nested: {
        apiKey: 'sk-ant-api03-this-must-not-survive',
        output: 'alice@example.com /home/alice/x C:\\Users\\Alice\\x /opt/ai/projects/elevit token=abc123',
      },
    })

    expect(value).toEqual({
      authorization: '<REDACTED>',
      nested: {
        apiKey: '<REDACTED>',
        output: '<REDACTED_EMAIL> <HOME>/x <HOME>\\x <PROJECT_ROOT>/<PROJECT> token=<REDACTED>',
      },
    })
    expect(() => assertFixtureIsRedacted(value)).not.toThrow()
  })

  test('rejects an unsanitized fixture', () => {
    expect(() => assertFixtureIsRedacted({ path: '/home/alice/.claude', email: 'alice@example.com' })).toThrow()
  })

  test('all committed runtime fixtures are sanitized and explicitly declare model-call status', async () => {
    const directory = import.meta.dir
    const fixtureNames = (await readdir(directory)).filter((name) => name.endsWith('.json'))
    expect(fixtureNames.sort()).toEqual([
      'claude-0.3.226-static.json',
      'codex-0.147.0-stable.json',
      'pi-0.82.1-static.json',
    ])
    for (const name of fixtureNames) {
      const fixture = JSON.parse(await readFile(join(directory, name), 'utf8')) as Record<string, unknown>
      expect(fixture.modelCallPerformed).toBe(false)
      expect(() => assertFixtureIsRedacted(fixture)).not.toThrow()
    }
  })

  test('Codex stable schema exposes user input without experimentalApi', async () => {
    const fixture = JSON.parse(await readFile(join(import.meta.dir, 'codex-0.147.0-stable.json'), 'utf8')) as {
      serverRequests: string[]
      capabilityConstraints: { experimentalApi: boolean; questions: boolean }
    }
    expect(fixture.serverRequests).toContain('item/tool/requestUserInput')
    expect(fixture.capabilityConstraints).toEqual(expect.objectContaining({ experimentalApi: false, questions: true }))
  })
})
