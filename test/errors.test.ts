import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { connect as openSocket } from 'node:net'
import { tmpdir } from 'node:os'

import { connect } from '../src/client/client.ts'
import { open } from '../src/client/connection.ts'
import { tryLock } from '../src/db/platform.ts'
import { serve } from '../src/server/http.ts'

import type { DatabaseConnection } from '../src/types.ts'
import type { LangonrockServer } from '../src/server/http.ts'

const TENANTS = ['good', 'corrupt', 'absent'] as const

let root = ''
let server: LangonrockServer

const embedded = (tenant: string) => open(`okf://${root}?tenant=${tenant}`)
const remote = (tenant: string) =>
  connect(`okf+http://127.0.0.1:${server.port}?token=${tenant}`)
const request = (path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${server.port}${path}`, {
    ...init,
    headers: { authorization: 'Bearer good', ...init.headers }
  })

async function failure(action: Promise<unknown>): Promise<unknown> {
  return action.then(
    () => undefined,
    (cause: unknown) => cause
  )
}

beforeAll(async () => {
  root = await mkdtemp(`${tmpdir()}/langonrock-errors-`)
  await embedded('good').writeSource('docs', 'a.md', '# A\n')
  await mkdir(`${root}/tenants/corrupt`, { recursive: true })
  await Bun.write(`${root}/tenants/corrupt/HEAD`, 'not a head record')
  await Bun.write(`${root}/tenants/corrupt/retention.lock`, '')
  server = serve({
    root,
    port: 0,
    writable: true,
    tokens: new Map(
      TENANTS.map(tenant => [tenant, { tenant, write: true }] as const)
    )
  })
})

afterAll(async () => {
  await server.stop(true)
  await rm(root, { recursive: true, force: true })
})

test('a corrupt database is a server failure, never a missing document', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => undefined)

  try {
    const error = await failure(remote('corrupt').readSource('docs', 'a.md'))

    expect(error).toMatchObject({ code: 'INTERNAL', status: 500 })
    expect((error as Error).message).not.toContain(root)
    expect(log.mock.calls.flat().join(' ')).toContain('database corruption')
  } finally {
    log.mockRestore()
  }
})

test('a missing document still reads as undefined', async () => {
  expect(await remote('good').readSource('docs', 'none.md')).toBeUndefined()
})

test.each([
  ['a missing tenant', 'NOT_FOUND', 'absent', c => c.manifest()],
  ['an unknown bundle', 'NOT_FOUND', 'good', c => c.manifest('nope')],
  [
    'an existing document',
    'CONFLICT',
    'good',
    c => c.writeSource('docs', 'a.md', 'again')
  ],
  [
    'an escaping path',
    'INVALID_REQUEST',
    'good',
    c => c.writeSource('docs', 'a/../../b.md', 'x')
  ],
  [
    'a malformed hash',
    'INVALID_REQUEST',
    'good',
    c => c.writeSource('docs', 'a.md', 'x', 'abc')
  ],
  [
    'an empty transaction',
    'INVALID_REQUEST',
    'good',
    c => c.transact({ changes: [] })
  ],
  ['a missing history', 'NO_DATABASE', 'absent', c => c.history()]
] as [
  string,
  string,
  string,
  (connection: DatabaseConnection) => Promise<unknown>
][])(
  '%s reports %s through both transports without leaking a path',
  async (_label, code, tenant, act) => {
    for (const connection of [embedded(tenant), remote(tenant)]) {
      const error = await failure(act(connection))

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ code })
      expect((error as Error).message).not.toContain(root)
      expect((error as Error).message).not.toContain('corruption')
      await connection.close()
    }
  }
)

test.each([
  ['/v1/%E0%A4%A/manifest', 400, 'INVALID_REQUEST'],
  ['/nothing', 404, 'NOT_FOUND'],
  ['/v1/search', 405, 'METHOD_NOT_ALLOWED'],
  ['/v1/other/manifest', 403, 'FORBIDDEN']
])('GET %s answers %d with code %s', async (path, status, code) => {
  const response = await request(path)

  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ code })
})

test.each(['[', 'a b', 'x:99999', ''])(
  'a malformed host header "%s" gets a plain refusal, not a debug page',
  async host => {
    const reply = await new Promise<string>((resolve, reject) => {
      let text = ''
      const socket = openSocket(server.port ?? 0, '127.0.0.1', () =>
        socket.write(
          `GET /v1/manifest HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`
        )
      )

      socket.on('data', chunk => (text += chunk.toString()))
      socket.on('end', () => resolve(text))
      socket.on('error', reject)
    })

    expect(reply).toStartWith('HTTP/1.1 4')
    expect(reply).not.toContain('src/server')
    expect(reply.length).toBeLessThan(1000)
  }
)

test('a bad token reports UNAUTHENTICATED', async () => {
  expect(
    await failure(
      connect(`okf+http://127.0.0.1:${server.port}?token=wrong`).manifest()
    )
  ).toMatchObject({ code: 'UNAUTHENTICATED', status: 401 })
})

test('a tenant locked by another writer reports BUSY and stays intact', async () => {
  const release = tryLock(`${root}/tenants/good/writer.lock`)

  try {
    expect(
      await failure(remote('good').writeSource('docs', 'busy.md', 'x'))
    ).toMatchObject({ code: 'BUSY', status: 503 })
  } finally {
    release?.()
  }

  expect(await remote('good').readSource('docs', 'busy.md')).toBeUndefined()
}, 15_000)
