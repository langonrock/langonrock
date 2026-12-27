import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { connect } from '../src/client/client.ts'
import { open } from '../src/client/connection.ts'
import {
  deleteBundle,
  listSource,
  readSource,
  transact
} from '../src/db/api.ts'
import { prepare } from '../src/db/documents.ts'
import { hash } from '../src/db/format.ts'
import { directory, readHead } from '../src/db/head.ts'
import { history } from '../src/db/history.ts'
import { importFolder } from '../src/db/import.ts'
import { tryLock } from '../src/db/platform.ts'
import { publish } from '../src/db/publish.ts'
import { serve } from '../src/server/http.ts'

import type { DatabaseTarget } from '../src/db/types.ts'
import type { CommitStep } from '../src/db/publish.ts'
import type { TransactionRequest } from '../src/types.ts'

const WRITERS = 8

let target: DatabaseTarget

beforeEach(async () => {
  target = {
    root: await mkdtemp(`${tmpdir()}/langonrock-concurrent-`),
    tenant: 'test'
  }
})

afterEach(async () => rm(target.root, { recursive: true, force: true }))

const write = (path: string, content: string, replaces?: string) => ({
  operation: 'write' as const,
  bundle: 'docs',
  path,
  content,
  ...(replaces === undefined ? {} : { replaces })
})

const paths = async () => (await listSource(target)).map(entry => entry.path)

const numbered = Array.from({ length: WRITERS }, (_, index) => `doc${index}.md`)

function worker(request: TransactionRequest) {
  return Bun.spawn(
    [
      process.execPath,
      `${import.meta.dir}/helpers/db-worker.ts`,
      JSON.stringify({ target, request })
    ],
    { stdout: 'pipe', stderr: 'pipe' }
  )
}

/**
 * Runs `action` so that it prepares on the current head, then loses the writer
 * lock to a commit that goes straight to `publish` and skips the queue. That
 * is the order of events when the winner is another process.
 */
async function overtaken<T>(
  action: () => Promise<T>,
  winner = { bundle: 'docs', path: 'winner.md', source: 'winner' }
): Promise<T> {
  const sources = await Promise.all(
    (await listSource(target)).map(async ({ bundle, path }) => ({
      bundle,
      path,
      source: (await readSource(target, bundle, path))?.content ?? ''
    }))
  )
  let pending: Promise<T> | undefined

  await publish(target, {
    base: await readHead(target),
    prepared: prepare([...sources, winner], target.tenant),
    observe: async step => {
      if (step === 'locked') {
        pending = action()
        void pending.catch(() => undefined)
        await Bun.sleep(100)
      }
    }
  })

  if (pending === undefined) {
    throw new Error('the overtaken action never started')
  }

  return pending
}

test('concurrent embedded writes to different documents all commit', async () => {
  await transact(target, { changes: [write('seed.md', 'seed')] })
  await Promise.all(
    numbered.map(path => transact(target, { changes: [write(path, path)] }))
  )

  expect(await paths()).toEqual([...numbered, 'seed.md'])
  expect((await history(target)).revisions).toHaveLength(WRITERS + 1)
})

test('concurrent first writes create one tenant holding every document', async () => {
  await Promise.all(
    numbered.map(path => transact(target, { changes: [write(path, path)] }))
  )

  expect(await paths()).toEqual(numbered)
})

test('concurrent daemon writes to different documents all commit', async () => {
  const server = serve({
    root: target.root,
    port: 0,
    writable: true,
    tokens: new Map([['tok', { tenant: 'test', write: true }]])
  })
  const connection = connect(`okf+http://127.0.0.1:${server.port}?token=tok`)

  try {
    await Promise.all(
      numbered.map(path => connection.writeSource('docs', path, path))
    )
    expect(await paths()).toEqual(numbered)
  } finally {
    await connection.close()
    await server.stop(true)
  }
})

test('independent processes writing different documents all commit', async () => {
  await transact(target, { changes: [write('seed.md', 'seed')] })

  const children = numbered.map(path =>
    worker({ changes: [write(path, path)] })
  )
  const codes = await Promise.all(children.map(child => child.exited))

  expect(codes).toEqual(numbered.map(() => 0))
  expect(await paths()).toEqual([...numbered, 'seed.md'])
}, 20_000)

test('concurrent writes replacing the same version keep exactly one winner', async () => {
  await transact(target, { changes: [write('a.md', 'old')] })

  const results = await Promise.allSettled(
    numbered.map(content =>
      transact(target, { changes: [write('a.md', content, hash('old'))] })
    )
  )
  const refused = results.filter(result => result.status === 'rejected')

  expect(refused).toHaveLength(WRITERS - 1)
  expect(
    refused.every(
      result => (result.reason as { code?: string }).code === 'CONFLICT'
    )
  ).toBe(true)
})

test('an expected revision is never rebased onto a newer one', async () => {
  const first = await transact(target, { changes: [write('a.md', 'A')] })
  const results = await Promise.allSettled(
    numbered.map(path =>
      transact(target, {
        expectedRevision: first.revision,
        changes: [write(path, path)]
      })
    )
  )

  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
    1
  )
  expect((await history(target)).revisions).toHaveLength(2)
})

test('a commit overtaken while it waits for the lock rebases onto the winner', async () => {
  await transact(target, { changes: [write('seed.md', 'seed')] })
  await overtaken(() =>
    transact(target, { changes: [write('late.md', 'late')] })
  )

  expect(await paths()).toEqual(['late.md', 'seed.md', 'winner.md'])
})

test('a rebase checks document hashes again and refuses a real conflict', async () => {
  await transact(target, { changes: [write('seed.md', 'seed')] })
  await expect(
    overtaken(() =>
      transact(target, { changes: [write('winner.md', 'also created')] })
    )
  ).rejects.toMatchObject({ code: 'CONFLICT' })

  expect((await readSource(target, 'docs', 'winner.md'))?.content).toBe(
    'winner'
  )
})

test('an overtaken commit with an expected revision is refused', async () => {
  const seed = await transact(target, { changes: [write('seed.md', 'seed')] })

  await expect(
    overtaken(() =>
      transact(target, {
        expectedRevision: seed.revision,
        changes: [write('late.md', 'late')]
      })
    )
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await paths()).toEqual(['seed.md', 'winner.md'])
})

test('a rejected write does not block the ones queued behind it', async () => {
  await transact(target, { changes: [write('a.md', 'A')] })

  const stop = (step: CommitStep) =>
    step === 'locked'
      ? Promise.reject(new Error('interrupted'))
      : Promise.resolve()
  const failing = transact(target, { changes: [write('b.md', 'B')] }, stop)
  const following = transact(target, { changes: [write('c.md', 'C')] })

  await expect(failing).rejects.toThrow('interrupted')
  await following
  expect(await paths()).toEqual(['a.md', 'c.md'])
})

test('a bundle deletion and a folder import share the queue with writes', async () => {
  const source = `${target.root}/source`

  await Bun.write(`${source}/notes/n.md`, '# note\n')
  await transact(target, {
    changes: [
      write('a.md', 'A'),
      { ...write('old.md', 'old'), bundle: 'stale' }
    ]
  })

  const [deleted] = await Promise.all([
    deleteBundle(target, 'stale'),
    importFolder(target, source),
    transact(target, { changes: [write('b.md', 'B')] })
  ])

  expect(deleted).toBe(true)
  expect(
    (await listSource(target)).map(entry => `${entry.bundle}/${entry.path}`)
  ).toEqual(['docs/a.md', 'docs/b.md', 'notes/n.md'])
})

test('an overtaken bundle deletion keeps the document that won', async () => {
  await transact(target, {
    changes: [
      write('a.md', 'A'),
      { ...write('old.md', 'old'), bundle: 'stale' }
    ]
  })

  expect(await overtaken(() => deleteBundle(target, 'stale'))).toBe(true)
  expect(await paths()).toEqual(['a.md', 'winner.md'])
})

test('a bundle deletion never removes a document it did not see', async () => {
  await transact(target, {
    changes: [write('a.md', 'A'), { ...write('k.md', 'K'), bundle: 'keep' }]
  })

  await expect(
    overtaken(() => deleteBundle(target, 'docs'))
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await paths()).toEqual(['a.md', 'winner.md', 'k.md'])
})

test('a waiting commit never replaces a database whose head disappeared', async () => {
  await transact(target, { changes: [write('a.md', 'A')] })

  const release = tryLock(`${directory(target)}/writer.lock`)
  const waiting = transact(target, { changes: [write('b.md', 'B')] })

  void waiting.catch(() => undefined)
  await Bun.sleep(100)
  await rm(`${directory(target)}/HEAD`)
  release?.()

  await expect(waiting).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await readHead(target)).toBeUndefined()
})

test('queued writers share one deadline while another process holds the lock', async () => {
  await transact(target, { changes: [write('a.md', 'A')] })

  const release = tryLock(`${directory(target)}/writer.lock`)
  const started = performance.now()

  try {
    const results = await Promise.allSettled(
      ['b.md', 'c.md', 'd.md'].map(path =>
        transact(target, { changes: [write(path, path)] })
      )
    )

    expect(
      results.map(
        result =>
          result.status === 'rejected' &&
          (result.reason as { code?: string }).code
      )
    ).toEqual(['BUSY', 'BUSY', 'BUSY'])
    expect(performance.now() - started).toBeLessThan(7000)
  } finally {
    release?.()
  }
}, 30_000)

test('a write does not wait for the folder scan of an import', async () => {
  const source = `${target.root}/source`

  await Promise.all(
    Array.from({ length: 1500 }, (_, index) =>
      Bun.write(`${source}/notes/n${index}.md`, `# ${index}\n`)
    )
  )
  await importFolder(target, source)

  const finished: string[] = []

  await Promise.all([
    importFolder(target, source).then(() => finished.push('import')),
    transact(target, { changes: [write('a.md', 'A')] }).then(() =>
      finished.push('write')
    )
  ])

  expect(finished).toEqual(['write', 'import'])
}, 20_000)

test('overlapping imports of one folder keep the newest files', async () => {
  const source = `${target.root}/source`

  await Bun.write(`${source}/notes/one.md`, '# one\n')
  await importFolder(target, source)
  await Bun.write(`${source}/notes/one.md`, '# edited\n')

  const first = importFolder(target, source)

  await Bun.write(`${source}/notes/two.md`, '# two\n')
  await Promise.all([first, importFolder(target, source)])

  expect(await paths()).toEqual(['one.md', 'two.md'])
})

test('an embedded connection accepts parallel writes', async () => {
  const connection = open(`okf://${target.root}?tenant=test`)

  try {
    await Promise.all(
      numbered.map(path => connection.writeSource('docs', path, path))
    )
    expect(await connection.listSource()).toHaveLength(WRITERS)
  } finally {
    await connection.close()
  }
})
