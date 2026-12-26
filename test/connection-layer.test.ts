import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test
} from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { connect } from '../src/client/client.ts'
import { open } from '../src/client/connection.ts'
import { DSN_ENV, parseDsn } from '../src/client/dsn.ts'
import { withDsn } from '../src/commands/connection.ts'
import { serve } from '../src/server/http.ts'

import type { LangonrockServer } from '../src/server/http.ts'

const CLI = `${import.meta.dir}/../src/cli.ts`

let root = ''
let server: LangonrockServer
const inherited = process.env[DSN_ENV]

const url = (token = 'tok', suffix = '') =>
  `langonrock://:${token}@127.0.0.1:${server.port}${suffix}`

beforeAll(async () => {
  root = await mkdtemp(`${tmpdir()}/langonrock-layer-`)
  server = serve({
    root,
    port: 0,
    writable: true,
    tokens: new Map([['tok', { tenant: 'acme', write: true }]])
  })
})

afterEach(() => {
  if (inherited === undefined) {
    delete process.env[DSN_ENV]
  } else {
    process.env[DSN_ENV] = inherited
  }
})

afterAll(async () => {
  await server.stop(true)
  await rm(root, { recursive: true, force: true })
})

async function cli(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited
  ])

  return { out, err, code }
}

describe('langonrock:// urls', () => {
  test.each([
    ['langonrock://:t@localhost/acme', 'http://localhost:7777'],
    ['langonrock://:t@127.0.0.1:9000/acme', 'http://127.0.0.1:9000'],
    ['langonrock://:t@[::1]/acme', 'http://[::1]:7777'],
    ['langonrock://:t@db.example.com/acme', 'https://db.example.com:7777'],
    ['langonrock://:t@10.0.0.4:443/acme', 'https://10.0.0.4:443']
  ])('%s connects to %s', (dsn, origin) => {
    expect(parseDsn(dsn)).toEqual({
      transport: 'http',
      origin,
      tenant: 'acme',
      token: 't'
    })
  })

  test('decode the token and leave out an absent tenant', () => {
    expect(parseDsn('langonrock://:a%2Fb%40c@localhost')).toEqual({
      transport: 'http',
      origin: 'http://localhost:7777',
      token: 'a/b@c'
    })
  })

  test('refuse a user name instead of dropping it', () => {
    expect(() => parseDsn('langonrock://token@host/acme')).toThrow(
      'no user names'
    )
  })

  test('refuse a missing host and an escaping tenant', () => {
    expect(() => parseDsn('langonrock:///acme')).toThrow('needs a host')
    expect(() => parseDsn('langonrock://:t@h/a%2F..%2Fb')).toThrow(
      'invalid tenant id'
    )
  })

  test('read and write a tenant', async () => {
    const connection = connect(url('tok', '/acme'))

    await connection.writeSource('docs', 'url.md', '# Url\n')
    expect(await connection.manifest()).toContain('url')
  })
})

describe('the environment', () => {
  test('supplies the connection string that a call omits', async () => {
    process.env[DSN_ENV] = url()
    await connect().ping()

    process.env[DSN_ENV] = `okf://${root}?tenant=acme`
    expect(open().transport).toBe('embedded')
  })

  test('loses to an explicit argument', () => {
    process.env[DSN_ENV] = 'okf+http://from-env:1'
    expect(open(`okf://${root}?tenant=acme`).transport).toBe('embedded')
  })

  test('names the variable when nothing supplies a string', () => {
    process.env[DSN_ENV] = ''
    expect(() => connect()).toThrow(DSN_ENV)
  })

  test('fills the argument that a command omits', () => {
    process.env[DSN_ENV] = 'okf:///env?tenant=t'
    expect(withDsn(['query', 'search', 'a://b'])).toEqual([
      'query',
      'okf:///env?tenant=t',
      'search',
      'a://b'
    ])
    expect(withDsn(['query', 'okf:///arg?tenant=t', 'manifest'])).toEqual([
      'query',
      'okf:///arg?tenant=t',
      'manifest'
    ])
  })
})

describe('a command argument', () => {
  test.each(['okf:/arg?tenant=t', 'okf:./arg?tenant=t', 'nope:x'])(
    '%s is a connection string without two slashes',
    dsn => {
      process.env[DSN_ENV] = 'okf:///env?tenant=t'
      expect(withDsn(['query', dsn, 'snapshot'])[1]).toBe(dsn)
    }
  )

  test.each(['ping', 'mcp'])(
    '%s never falls back to the environment when it has one',
    async command => {
      const result = await cli([command, 'garbage'], { [DSN_ENV]: url() })

      expect(result.code).toBe(1)
      expect(result.err).toContain('invalid dsn "garbage"')
    },
    20_000
  )
})

describe('ping', () => {
  test('answers before the tenant exists, embedded and remote', async () => {
    await open(`okf://${root}?tenant=unborn`).ping()
    await connect(url()).ping()
  })

  test('rejects a wrong token but serves a probe that has none', async () => {
    await expect(connect(url('nope')).ping()).rejects.toMatchObject({
      code: 'UNAUTHENTICATED'
    })

    const probe = await fetch(`http://127.0.0.1:${server.port}/healthz`)

    expect(probe.status).toBe(200)
    expect(await probe.json()).toEqual({ status: 'ok' })
  })

  test('is a command that exits by the result and hides the token', async () => {
    const up = await cli(['ping'], { [DSN_ENV]: url() })
    const down = await cli(['ping', 'okf+http://127.0.0.1:1?token=tok'])

    expect(up).toMatchObject({ code: 0 })
    expect(up.out).toContain('accepts connections')
    expect(up.out).not.toContain('tok@')
    expect(down).toMatchObject({ code: 1 })
    expect(down.err).toContain('cannot reach langonrock')
  }, 20_000)
})

describe('remote calls', () => {
  test('time out with a stable code, even while a body arrives', async () => {
    const stalled = Bun.serve({
      port: 0,
      fetch: request =>
        request.url.endsWith('/manifest')
          ? new Response(
              new ReadableStream({
                start: controller => controller.enqueue('partial')
              })
            )
          : new Promise<Response>(() => undefined)
    })
    const connection = connect(
      `okf+http://127.0.0.1:${stalled.port}?token=t&timeout=50`
    )

    try {
      await expect(connection.snapshot()).rejects.toMatchObject({
        code: 'TIMEOUT'
      })
      await expect(connection.manifest()).rejects.toMatchObject({
        code: 'TIMEOUT'
      })
    } finally {
      await stalled.stop(true)
    }
  })

  test('report an unreachable server with a stable code', async () => {
    await expect(
      connect('okf+http://127.0.0.1:1?token=t').snapshot()
    ).rejects.toMatchObject({ code: 'CONNECTION_FAILED' })
  })

  test.each(['-1', '1.5', 'soon', ''])('treat timeout=%s safely', raw => {
    const dsn = `okf+http://h?token=t&timeout=${raw}`

    if (raw === '') {
      expect(parseDsn(dsn).timeoutMs).toBeUndefined()
    } else {
      expect(() => parseDsn(dsn)).toThrow('whole milliseconds')
    }
  })

  test('stop after close, as embedded calls do', async () => {
    for (const connection of [
      connect(url()),
      open(`okf://${root}?tenant=acme`)
    ]) {
      await connection.close()
      await expect(connection.manifest()).rejects.toThrow('closed')
      await expect(connection.ping()).rejects.toThrow('closed')
    }
  })
})
