import { join, resolve } from 'node:path'
import { baseFixture, firstVersionLine, readJsonIfPresent, runCommand, writeProbeFixture } from './probe-common'

const EXPECTED_SDK = '0.3.226'
const EXPECTED_CLI = '2.1.226'
const MARKERS = ['canUseTool', 'onUserDialog', 'supportedUserDialogs', 'reinitialize', 'interrupt', 'resume']

async function sdkCandidates(): Promise<string[]> {
  const candidates = [
    process.env.PROMA_CLAUDE_SDK_ROOT,
    join(process.cwd(), 'node_modules', '@anthropic-ai', 'claude-agent-sdk'),
  ].filter((item): item is string => Boolean(item))
  const npmRoot = await runCommand('npm', ['root', '-g'])
  if (npmRoot.exitCode === 0 && npmRoot.stdout.trim()) {
    candidates.push(join(npmRoot.stdout.trim(), '@anthropic-ai', 'claude-agent-sdk'))
  }
  return [...new Set(candidates.map((candidate) => resolve(candidate)))]
}

async function inspectSdk(): Promise<Record<string, unknown>> {
  for (const root of await sdkCandidates()) {
    const manifest = await readJsonIfPresent(join(root, 'package.json'))
    if (!manifest) continue
    const markers = Object.fromEntries(MARKERS.map((marker) => [marker, false])) as Record<string, boolean>
    const glob = new Bun.Glob('**/*.{d.ts,js,mjs}')
    let files = 0
    for await (const relative of glob.scan({ cwd: root, onlyFiles: true })) {
      if (files++ > 800 || Object.values(markers).every(Boolean)) break
      const text = await Bun.file(join(root, relative)).text()
      for (const marker of MARKERS) {
        if (!markers[marker] && text.includes(marker)) markers[marker] = true
      }
    }
    return {
      available: true,
      version: manifest.version,
      exactMatch: manifest.version === EXPECTED_SDK,
      markers,
    }
  }
  return { available: false }
}

const [versionResult, helpResult, sdk] = await Promise.all([
  runCommand('claude', ['--version']),
  runCommand('claude', ['--help']),
  inspectSdk(),
])
const versionLine = firstVersionLine(versionResult)
const cliExact = Boolean(versionLine?.includes(EXPECTED_CLI))
const sdkExact = sdk.available === true && sdk.exactMatch === true
const available = versionResult.exitCode === 0 && cliExact && sdkExact

await writeProbeFixture({
  ...baseFixture('claude-code'),
  available,
  version: versionLine,
  evidence: {
    expected: { sdk: EXPECTED_SDK, cli: EXPECTED_CLI },
    cli: {
      found: versionResult.error !== 'executable_not_found',
      exactMatch: cliExact,
      helpExitCode: helpResult.exitCode,
    },
    sdk,
    runtimeFlow: {
      initialize: 'requires_target_fixture',
      partialAndFinal: 'requires_target_fixture',
      permissionsAndDialogs: 'requires_target_fixture',
      interruptAndResume: 'requires_target_fixture',
      cliRestartPendingInteraction: 'must_become_stale_or_unknown',
    },
  },
  unavailableReason: available ? undefined : 'exact_claude_sdk_and_cli_not_both_available',
})
