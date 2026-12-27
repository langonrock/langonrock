import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

import pkg from '../package.json'
import { serve } from '../src/server/http.ts'

/**
 * Installs both npm packages the way an application does. The clients run on
 * plain `node`, because Node refuses TypeScript inside node_modules and an entry
 * point can bundle cleanly and still never load. The engine runs on Bun, with
 * the adapter that came in the package and no compiler.
 */
const repo = resolve(import.meta.dir, '..')
const root = await mkdtemp(`${tmpdir()}/langonrock-client-smoke-`)
const app = `${root}/app`
const clients = ['langonrock/client', 'langonrock-client']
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

const consumer = (client: string, dsn: string, path: string) => `
import { connect, LangonrockError } from '${client}'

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
    path: 'http',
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
          path: 'unix',
          server: serve({
            root: `${root}/data`,
            unix: `${root}/smoke.sock`,
            writable: true
          }),
          dsn: () => `okf+unix://${root}/smoke.sock?tenant=smoke`
        }
      ])
]

const embedded = `
import { open } from 'langonrock'
const connection = open(${JSON.stringify(`okf://${root}/embedded?tenant=smoke`)})
await connection.writeSource('docs', 'a.md', '# No compiler')
if (!(await connection.manifest()).includes('a\\tdocs')) throw new Error('no row')
await connection.close()
`

try {
  await command([process.execPath, 'scripts/pack-npm.ts', '--out', root], repo)
  await Bun.write(
    `${app}/package.json`,
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: {
        langonrock: `../langonrock-${pkg.version}.tgz`,
        'langonrock-client': `../langonrock-client-${pkg.version}.tgz`
      }
    })
  )
  await command([process.execPath, 'install', '--ignore-scripts'], app)
  await Bun.write(`${app}/embedded.ts`, embedded)
  await command([process.execPath, 'embedded.ts'], app)
  await rm(`${app}/embedded.ts`)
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

  const programs = servers.flatMap(({ path, server, dsn }) =>
    clients.map((client, index) => ({
      name: `${path}-${index}`,
      source: consumer(client, dsn(server.port), `${path}${index}.md`)
    }))
  )

  for (const { name, source } of programs) {
    await Bun.write(`${app}/${name}.ts`, source)
  }

  await command(['node', `${repo}/node_modules/typescript/bin/tsc`], app)

  for (const { name } of programs) {
    await command(['node', `${name}.js`], app)
  }

  process.stdout.write('installed npm packages work without a compiler\n')
} finally {
  for (const { server } of servers) {
    await server.stop(true)
  }

  await rm(root, { recursive: true, force: true })
}
