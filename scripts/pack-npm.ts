import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import pkg from '../package.json'

/**
 * Writes the two npm tarballs: `langonrock` with a compiled adapter for each
 * platform, and `langonrock-client` with nothing to install behind it.
 *
 * `--adapters` holds one `adapter-<platform>-<arch>` directory per target and
 * needs all of them. Without it, the tarball only carries this machine's.
 */
const TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'win32-arm64',
  'win32-x64'
]
const ADAPTER = 'store-platform.node'
const repo = resolve(import.meta.dir, '..')
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    adapters: { type: 'string' },
    out: { type: 'string', default: 'dist' }
  }
})
const out = resolve(values.out)

async function run(args: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(args, { cwd, stdout: 'ignore', stderr: 'inherit' })

  if ((await child.exited) !== 0) {
    throw new Error(`command failed: ${args.join(' ')}`)
  }
}

const pack = (cwd: string, filename: string) =>
  run(
    [
      process.execPath,
      'pm',
      'pack',
      '--ignore-scripts',
      '--filename',
      filename
    ],
    cwd
  )

function adapterSources(): [string, string][] {
  const { adapters } = values

  return adapters === undefined
    ? [[`${process.platform}-${process.arch}`, `${repo}/native/bin/${ADAPTER}`]]
    : TARGETS.map(target => [
        target,
        resolve(adapters, `adapter-${target}`, ADAPTER)
      ])
}

async function packEngine(stage: string): Promise<void> {
  await pack(repo, `${stage}/source.tgz`)
  await run(['tar', '-xzf', 'source.tgz'], stage)

  for (const [target, source] of adapterSources()) {
    await cp(source, `${stage}/package/native/prebuilt/${target}/${ADAPTER}`)
  }

  await pack(`${stage}/package`, `${out}/langonrock-${pkg.version}.tgz`)
}

async function packClient(stage: string): Promise<void> {
  const root = `${stage}/client`

  await cp(`${repo}/dist/client`, `${root}/dist`, { recursive: true })
  await cp(`${repo}/LICENSE`, `${root}/LICENSE`)
  await cp(`${repo}/docs/client.md`, `${root}/README.md`)
  await Bun.write(
    `${root}/package.json`,
    JSON.stringify(
      {
        name: 'langonrock-client',
        version: pkg.version,
        description:
          'The fetch-only client for langonrock, a document database for AI agents',
        type: 'module',
        license: pkg.license,
        homepage: pkg.homepage,
        repository: pkg.repository,
        bugs: pkg.bugs,
        keywords: pkg.keywords,
        sideEffects: false,
        exports: {
          '.': {
            types: './dist/types/client/client.d.ts',
            default: './dist/client.js'
          }
        },
        files: ['dist']
      },
      null,
      2
    )
  )
  await pack(root, `${out}/langonrock-client-${pkg.version}.tgz`)
}

const stage = await mkdtemp(`${tmpdir()}/langonrock-pack-`)

try {
  await mkdir(out, { recursive: true })
  await run([process.execPath, 'scripts/build-client.ts'], repo)
  await packEngine(stage)
  await packClient(stage)
} finally {
  await rm(stage, { recursive: true, force: true })
}
