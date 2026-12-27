import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect as openSocket } from 'node:net'
import { tmpdir } from 'node:os'

import { connect } from '../src/client/client.ts'
import { open } from '../src/client/connection.ts'
import { parseDsn, redactDsn } from '../src/client/dsn.ts'
import { serve } from '../src/server/http.ts'
import { drain } from '../src/server/lifecycle.ts'

import type { Subprocess } from 'bun'

const CLI = `${import.meta.dir}/../src/cli.ts`
const ON_POSIX = process.platform !== 'win32'

let root = ''
let children: Subprocess[] = []

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/lr-life-`)
  children = []
})

afterEach(async () => {
  for (const child of children) {
    child.kill('SIGKILL')
    await child.exited
  }

  await rm(root, { recursive: true, force: true })
})

function run(args: string[], input = '') {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    stdin: new Blob([input]),
    stdout: 'pipe',
    stderr: 'pipe'
  })

  children.push(child)

  return child
}

async function untilReady(child: ReturnType<typeof run>) {
  const reader = child.stderr.getReader()
  const decoder = new TextDecoder()
  let seen = ''

  for (;;) {
    const { done, value } = await reader.read()

    seen += decoder.decode(value, { stream: true })

    if (done || seen.includes('langonrock serving')) {
      reader.releaseLock()

      return seen
    }
  }
}

describe.if(ON_POSIX)('the daemon', () => {
  const socket = () => `${root}/data/langonrock.sock`
  const daemon = () => run(['serve', '--data', `${root}/data`])
  const client = () => connect(`okf+unix://${socket()}?tenant=t`)

  test('stops cleanly on SIGTERM and starts again', async () => {
    for (let round = 0; round < 2; round++) {
      const child = daemon()

      expect(await untilReady(child)).toContain('langonrock serving')
      await client().writeSource('docs', `r${round}.md`, '# round\n')
      child.kill('SIGTERM')
      expect(await child.exited).toBe(0)
      expect(existsSync(socket())).toBe(false)
    }
  }, 20_000)

  test('replaces the socket a killed daemon left behind', async () => {
    const killed = daemon()

    await untilReady(killed)
    killed.kill('SIGKILL')
    await killed.exited
    expect(existsSync(socket())).toBe(true)
    expect(await untilReady(daemon())).toContain('langonrock serving')
    await client().writeSource('docs', 'a.md', '# A\n')
  }, 20_000)

  test('refuses a socket that another daemon serves', async () => {
    await untilReady(daemon())

    const second = daemon()

    expect(await untilReady(second)).toContain('already serves')
    expect(await second.exited).toBe(1)
    await client().writeSource('docs', 'a.md', '# A\n')
  }, 20_000)

  test('never deletes a regular file at the socket path', async () => {
    await Bun.write(socket(), 'precious')
    expect(() => serve({ root, unix: socket() })).toThrow()
    expect(await Bun.file(socket()).text()).toBe('precious')
  })

  test('never takes the socket of a live listener that holds no lock', async () => {
    await Bun.write(`${root}/data/.keep`, '')

    const other = Bun.serve({
      unix: socket(),
      fetch: () => new Response('other')
    })

    try {
      expect(() => serve({ root, unix: socket() })).toThrow('delete the file')
      expect(await (await fetch('http://x/', { unix: socket() })).text()).toBe(
        'other'
      )
    } finally {
      await other.stop(true)
    }
  })

  test('refuses a live daemon whose lock file was cleaned away', async () => {
    await untilReady(daemon())
    await rm(`${socket()}.lock`)

    const second = daemon()

    expect(await untilReady(second)).toContain('cannot listen')
    expect(await second.exited).toBe(1)
    await client().writeSource('docs', 'a.md', '# A\n')
  }, 20_000)

  test('a drain answers accepted requests despite an idle connection', async () => {
    const server = serve({
      root: `${root}/data`,
      unix: socket(),
      writable: true
    })
    const idle = openSocket(socket())

    await new Promise(resolve => idle.once('connect', resolve))

    const writes = Array.from({ length: 5 }, (_, index) =>
      client().writeSource('docs', `d${index}.md`, '# d\n')
    )

    while (server.pendingRequests < writes.length) {
      await Bun.sleep(1)
    }

    const started = performance.now()

    await drain(server)
    expect(await Promise.all(writes)).toHaveLength(5)
    expect(performance.now() - started).toBeLessThan(5000)
    idle.destroy()
  })

  test('a drain gives up on a request that outlives the deadline', async () => {
    const unix = `${root}/stuck.sock`
    const stuck = Bun.serve({
      unix,
      fetch: () => new Promise<Response>(() => undefined)
    })
    const request = fetch('http://x/', { unix }).catch(() => 'cut')

    while (stuck.pendingRequests === 0) {
      await Bun.sleep(1)
    }

    await drain(stuck, 50)
    expect(await request).toBe('cut')
  })
})

describe('the MCP server', () => {
  const message = (id: number, method: string, params: unknown) =>
    `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`

  test('answers what it received and exits when its input ends', async () => {
    const connection = open(`okf://${root}?tenant=t`)
    const text = `# Big\n\n${'word '.repeat(40_000)}\n`

    await connection.writeSource('docs', 'big.md', text)
    await connection.close()

    const child = run(
      ['mcp', `okf://${root}?tenant=t`],
      [
        message(1, 'initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' }
        }),
        '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
        message(2, 'tools/call', {
          name: 'get',
          arguments: { ids: ['big'], limit: 200_000 }
        })
      ].join('')
    )
    const lines = (await new Response(child.stdout).text()).trim().split('\n')
    const answers = lines.map(line => JSON.parse(line) as { id: number })

    expect(await child.exited).toBe(0)
    expect(answers.map(answer => answer.id)).toEqual([1, 2])
    expect(lines[1]?.length).toBeGreaterThan(150_000)
  }, 20_000)

  test('exits when a message overflows the transport and closes it', async () => {
    const child = Bun.spawn(
      [process.execPath, CLI, 'mcp', `okf://${root}?tenant=t`],
      { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' }
    )

    children.push(child)

    const overflow = async (): Promise<void> => {
      await child.stdin.write('x'.repeat(11 * 1024 * 1024))
      await child.stdin.flush()
    }

    // The child may exit before it reads everything, which breaks this pipe.
    const sent = overflow().catch(() => undefined)

    expect(
      await Promise.race([child.exited, Bun.sleep(8000).then(() => 'hung')])
    ).toBe(0)
    await sent
  }, 20_000)

  test('never prints the token of its connection string', async () => {
    const child = run(['mcp', 'okf+http://127.0.0.1:9?token=SECRET'])
    const output = await new Response(child.stderr).text()

    expect(await child.exited).toBe(0)
    expect(output).toContain('token=***')
    expect(output).not.toContain('SECRET')
  }, 20_000)
})

test.each([
  ['okf+http://h:1?token=SECRET', 'okf+http://h:1?token=***'],
  ['okf+http://h?tenant=a&token=SECRET', 'okf+http://h?tenant=a&token=***'],
  ['langonrock://:SECRET@h:1/acme', 'langonrock://:***@h:1/acme'],
  ['langonrock://SECRET@h/acme', 'langonrock://***@h/acme'],
  ['langonrock://:SEC/RET@h/acme', 'langonrock://:***@h/acme'],
  ['langonrock://:SEC@RET@h/acme', 'langonrock://:***@h/acme'],
  ['okf:///data/a@b?tenant=t', 'okf:///data/a@b?tenant=t'],
  ['okf:///data?tenant=acme', 'okf:///data?tenant=acme']
])('redacts %s', (dsn, shown) => {
  expect(redactDsn(dsn)).toBe(shown)
})

test('an unreadable connection string is reported without its token', () => {
  expect(() => parseDsn('okf+http://h:99999?token=SECRET')).toThrow('token=***')
})
