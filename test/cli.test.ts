import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { open as connect } from '../src/client/connection.ts'

const CLI = `${import.meta.dir}/../src/cli.ts`
const FIXTURE = `${import.meta.dir}/fixtures/sales`

const scratch = await mkdtemp(join(tmpdir(), 'langonrock-'))

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true })
})

interface Run {
  stdout: string
  stderr: string
  code: number
}

async function run(args: string[]): Promise<Run> {
  const proc = Bun.spawn(['bun', CLI, ...args], {
    stdout: 'pipe',
    stderr: 'pipe'
  })

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])

  return { stdout, stderr, code }
}

describe('cli', () => {
  test('writes the manifest to stdout and stats to stderr', async () => {
    const result = await run(['compile', FIXTURE, '--bundle', 'sales'])

    expect(result.code).toBe(0)
    expect(result.stdout.startsWith('# bundle: sales\n')).toBe(true)
    expect(result.stderr).toContain('6 concepts')
    expect(result.stderr).toContain('tokens')
  })

  test('reports diagnostics but still succeeds without --strict', async () => {
    const result = await run(['compile', FIXTURE])

    expect(result.code).toBe(0)
    expect(result.stderr).toContain('missing required frontmatter field "type"')
  })

  test('exits non-zero with --strict when diagnostics exist', async () => {
    const result = await run(['compile', FIXTURE, '--strict'])

    expect(result.code).toBe(1)
    expect(result.stdout.startsWith('# bundle: sales\n')).toBe(true)
  })

  test('a command with no output leaves the file it appends to alone', async () => {
    const dsn = `okf://${join(scratch, 'append')}?tenant=t`
    const log = join(scratch, 'append.log')
    const file = await open(log, 'a')

    await connect(dsn).writeSource('docs', 'a.md', '# A\n')

    try {
      await file.write('precious\n')

      const child = Bun.spawn(['bun', CLI, 'query', dsn, 'get', 'missing'], {
        stdout: file.fd,
        stderr: 'ignore'
      })

      expect(await child.exited).toBe(1)
    } finally {
      await file.close()
    }

    expect(await Bun.file(log).text()).toBe('precious\n')
  })

  test.each(['./data', 'a dir', 'odd?name#1'])(
    'the database commands use a relative --data %s where they run',
    async data => {
      const cwd = await mkdtemp(join(scratch, 'relative-'))
      const batch = {
        changes: [
          { operation: 'write', bundle: 'docs', path: 'a.md', content: '# A\n' }
        ]
      }

      const inside = async (...args: string[]) => {
        const child = Bun.spawn(
          ['bun', CLI, ...args, '--data', data, '--tenant', 't'],
          { cwd, stdout: 'pipe', stderr: 'pipe' }
        )

        return {
          out: await new Response(child.stdout).text(),
          code: await child.exited
        }
      }

      await Bun.write(join(cwd, 'batch.json'), JSON.stringify(batch))

      expect((await inside('transact', '--from', 'batch.json')).code).toBe(0)
      expect((await inside('manifest')).out).toContain('a\tdocs')

      const { revisions } = JSON.parse((await inside('history')).out) as {
        revisions: { revision: string }[]
      }
      const current = revisions[0]?.revision ?? ''

      expect(revisions).toHaveLength(1)
      expect(
        (await inside('restore', current, '--expected-revision', current)).code
      ).toBe(0)
      expect(
        await Array.fromAsync(new Bun.Glob('*').scan({ cwd, onlyFiles: false }))
      ).toHaveLength(2)
    }
  )

  test('--out writes a file and keeps stdout clean', async () => {
    const target = join(scratch, 'manifest.tsv')
    const result = await run(['compile', FIXTURE, '--out', target])

    expect(result.code).toBe(0)
    expect(result.stdout).toBe('')
    expect(await Bun.file(target).text()).toContain('# bundle: sales\n')
  })

  test('two runs to --out produce identical bytes', async () => {
    const a = join(scratch, 'a.tsv')
    const b = join(scratch, 'b.tsv')

    await run(['compile', FIXTURE, '--out', a])
    await run(['compile', FIXTURE, '--out', b])

    expect(await Bun.file(b).text()).toBe(await Bun.file(a).text())
  })

  test('rejects an unknown command', async () => {
    const result = await run(['explode', FIXTURE])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('unknown command')
  })

  test('rejects a non-positive summary width', async () => {
    const result = await run(['compile', FIXTURE, '--summary-width', '0'])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('--summary-width')
  })

  test('refuses half a tls pair', async () => {
    const result = await run([
      'serve',
      '--data',
      scratch,
      '--host',
      '0.0.0.0',
      '--tls-cert',
      `${import.meta.dir}/fixtures/tls/localhost-cert.pem`
    ])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('must be given together')
  })

  test('refuses tls on a unix socket, which has none to offer', async () => {
    const tls = `${import.meta.dir}/fixtures/tls`
    const result = await run([
      'serve',
      '--data',
      scratch,
      '--tls-cert',
      `${tls}/localhost-cert.pem`,
      '--tls-key',
      `${tls}/localhost-key.pem`
    ])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('unix socket has no tls')
  })

  test('refuses to bind an exposed address in cleartext', async () => {
    const result = await run([
      'serve',
      '--data',
      scratch,
      '--host',
      '0.0.0.0',
      '--port',
      '0'
    ])

    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/without tokens|without tls/)
  })

  test('prints usage and exits zero for --help', async () => {
    const result = await run(['--help'])

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('usage:')
  })

  test('prints usage and exits non-zero with no arguments', async () => {
    const result = await run([])

    expect(result.code).toBe(1)
    expect(result.stdout).toContain('usage:')
  })
})
