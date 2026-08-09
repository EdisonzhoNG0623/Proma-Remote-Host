import { baseFixture, firstVersionLine, runCommand, writeProbeFixture } from './probe-common'

const EXPECTED_VERSION = '0.147.0'

const [versionResult, rootHelp, appServerHelp] = await Promise.all([
  runCommand('codex', ['--version']),
  runCommand('codex', ['--help']),
  runCommand('codex', ['app-server', '--help']),
])
const versionLine = firstVersionLine(versionResult)
const exactMatch = Boolean(versionLine?.includes(EXPECTED_VERSION))
const hasAppServer = appServerHelp.exitCode === 0
const appHelpText = `${appServerHelp.stdout}\n${appServerHelp.stderr}`
const schemaHelp = /generate[-_ ](?:json[-_ ])?schema/i.test(appHelpText)
  ? await runCommand('codex', ['app-server', 'generate-json-schema', '--help'])
  : null
const available = versionResult.exitCode === 0 && exactMatch && hasAppServer

await writeProbeFixture({
  ...baseFixture('codex'),
  available,
  version: versionLine,
  evidence: {
    expected: EXPECTED_VERSION,
    cli: {
      found: versionResult.error !== 'executable_not_found',
      exactMatch,
      rootHelpExitCode: rootHelp.exitCode,
    },
    appServer: {
      available: hasAppServer,
      helpExitCode: appServerHelp.exitCode,
      advertisesSchemaGeneration: Boolean(schemaHelp),
      schemaHelpExitCode: schemaHelp?.exitCode,
    },
    protocol: {
      transport: 'stdio-json-rpc',
      experimentalApi: false,
      questions: false,
      initializeAndStableSchema: 'requires_target_fixture',
      threadTurnItemApprovalInterrupt: 'requires_target_fixture',
      websocketFallback: false,
      execFallback: false,
    },
  },
  unavailableReason: available ? undefined : 'exact_codex_app_server_not_available',
})
