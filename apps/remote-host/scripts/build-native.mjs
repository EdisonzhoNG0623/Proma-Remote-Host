import { spawnSync } from 'node:child_process'
import { chmodSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const nativeDirectory = resolve(appRoot, 'native/path-guard')
const helper = resolve(nativeDirectory, 'proma-path-guard')

if (process.platform !== 'linux') {
  process.stdout.write('Skipping Linux openat2 helper build on non-Linux host\n')
  process.exit(0)
}
const result = spawnSync('make', ['-C', nativeDirectory, 'clean', 'all'], { stdio: 'inherit', shell: false })
if (result.status !== 0) process.exit(result.status ?? 1)
const info = statSync(helper)
if (!info.isFile() || info.size < 10_000) throw new Error('Linux openat2 helper build did not produce a valid executable')
chmodSync(helper, 0o755)
