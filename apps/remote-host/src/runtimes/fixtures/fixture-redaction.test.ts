import { describe, expect, test } from 'bun:test'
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
})
