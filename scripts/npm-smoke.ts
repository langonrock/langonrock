import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

import { serve } from '../src/server/http.ts'

/**
 * Installs the package the way a Node application does and uses the client from
 * plain `node`. Bundling the source proves less: Node refuses TypeScript inside
 * node_modules, so an entry point can bundle cleanly and still never load.
 */
const repo = resolve(import.meta.dir, '..')
const root = await mkdtemp(`${tmpdir()}/langonrock-client-smoke-`)
const app = `${root}/app`
const tarball = `${root}/package.tgz`
const grant = { tenant: 'smoke', write: true }

async function command(args: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(args, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited
  ])

  if (code !== 0) {
    throw new Error(`${args.join(' ')} failed\n${output}\n${error}`)
  }
}

const consumer = (dsn: string, path: string) => `
import { connect, LangonrockError } from 'langonrock/client'

const knowledge = connect(${JSON.stringify(dsn)})
await knowledge.ping()
await knowledge.writeSource('docs', ${JSON.stringify(path)}, '# From Node é')
const source = await knowledge.readSource('docs', ${JSON.stringify(path)})
if (source?.content !== '# From Node é') throw new Error('read differs')
if (!(await knowledge.search('node')).includes('docs')) throw new Error('no hit')
if ((await knowledge.manifest()) !== (await knowledge.manifest())) throw new Error('304 differs')
const conflict: unknown = await knowledge.writeSource('docs', ${JSON.stringify(path)}, 'x').catch((cause: unknown) => cause)
if (!(conflict instanceof LangonrockError) || conflict.code !== 'CONFLICT') throw new Error('no conflict')
await knowledge.close()
`

const servers = [
  {
    path: 'http.md',
    server: serve({
      root: `${root}/data`,
      port: 0,
      writable: true,
      tokens: new Map([['tok', grant]])
    }),
    dsn: (port: number | undefined) => `langonrock://:tok@127.0.0.1:${port}`
  },
  ...(process.platform === 'win32'
    ? []
    : [
        {
          path: 'unix.md',
          server: serve({
            root: `${root}/data`,
            unix: `${root}/smoke.sock`,
            writable: true
          }),
          dsn: () => `okf+unix://${root}/smoke.sock?tenant=smoke`
        }
      ])
]

try {
  await command([process.execPath, 'scripts/build-client.ts'], repo)
  await command(
    [process.execPath, 'pm', 'pack', '--ignore-scripts', '--filename', tarball],
    repo
  )
  await Bun.write(
    `${app}/package.json`,
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: { langonrock: '../package.tgz' }
    })
  )
  await command([process.execPath, 'install', '--ignore-scripts'], app)

  await Bun.write(
    `${app}/tsconfig.json`,
    JSON.stringify({
      compilerOptions: {
        strict: true,
        module: 'nodenext',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        types: []
      }
    })
  )

  for (const { path, server, dsn } of servers) {
    await Bun.write(
      `${app}/${path.replace('.md', '.ts')}`,
      consumer(dsn(server.port), path)
    )
  }

  await command(['node', `${repo}/node_modules/typescript/bin/tsc`], app)

  for (const { path } of servers) {
    await command(['node', path.replace('.md', '.js')], app)
  }

  process.stdout.write('installed client works and type-checks from node\n')
} finally {
  for (const { server } of servers) {
    await server.stop(true)
  }

  await rm(root, { recursive: true, force: true })
}
