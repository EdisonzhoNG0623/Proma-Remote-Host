import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { compile } from 'json-schema-to-typescript'

const root = resolve(import.meta.dir, '..')
const schemaPath = resolve(root, 'packages/protocol/schema/v1/remote-host.schema.json')
const hostOutput = resolve(root, 'packages/protocol/src/generated.ts')
const decoderSourcePath = resolve(root, 'packages/protocol/src/decoder.ts')
const schemaDecoderSourcePath = resolve(root, 'packages/protocol/src/schema-decoder.ts')
const desktopRootIndex = process.argv.indexOf('--desktop-root')
const desktopRoot = desktopRootIndex >= 0 ? process.argv[desktopRootIndex + 1] : undefined

if (desktopRootIndex >= 0 && !desktopRoot) {
  throw new Error('--desktop-root requires a path')
}

const schemaBytes = await readFile(schemaPath)
const schema = JSON.parse(schemaBytes.toString('utf8')) as Record<string, unknown>
const digest = createHash('sha256').update(schemaBytes).digest('hex')
const types = await compile(schema, 'RemoteHostWireContract', {
  bannerComment: '',
  format: true,
  style: { singleQuote: true, semi: false, trailingComma: 'all' },
  unknownAny: false,
  unreachableDefinitions: true,
})
const header = `// GENERATED from packages/protocol/schema/v1/remote-host.schema.json. DO NOT EDIT.\n// Schema SHA-256: ${digest}\n\n`
const constants = `export const REMOTE_HOST_PROTOCOL_VERSION = 1 as const\nexport const REMOTE_HOST_PROJECTS_ROOT = '/opt/ai/projects' as const\nexport const REMOTE_HOST_SCHEMA_SHA256 = '${digest}' as const\nexport const REMOTE_HOST_SCHEMA: Readonly<Record<string, unknown>> = ${JSON.stringify(schema, null, 2)}\n\n`
const output = `${header}${constants}${types.trim()}\n`

async function writeGenerated(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, output, 'utf8')
  process.stdout.write(`${path}\n`)
}

await writeGenerated(hostOutput)
if (desktopRoot) {
  const desktopTypesDirectory = resolve(desktopRoot, 'packages/shared/src/types')
  await writeGenerated(resolve(desktopTypesDirectory, 'remote-host.generated.ts'))

  const schemaDecoderSource = (await readFile(schemaDecoderSourcePath, 'utf8'))
    .replace("from './generated.js'", "from './remote-host.generated'")
  const decoderSource = (await readFile(decoderSourcePath, 'utf8'))
    .replace("from './generated.js'", "from './remote-host.generated'")
    .replace("from './schema-decoder.js'", "from './remote-host-schema-decoder.generated'")
  await writeFile(
    resolve(desktopTypesDirectory, 'remote-host-schema-decoder.generated.ts'),
    `${header}${schemaDecoderSource}`,
    'utf8',
  )
  await writeFile(
    resolve(desktopTypesDirectory, 'remote-host.ts'),
    `${header}export * from './remote-host.generated'\nexport { RemoteHostContractError } from './remote-host-schema-decoder.generated'\n\n${decoderSource}`,
    'utf8',
  )
}
