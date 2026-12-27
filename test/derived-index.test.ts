import { heapStats } from 'bun:jsc'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { listSource, transact } from '../src/db/api.ts'
import { createReadCache } from '../src/db/readcache.ts'
import { buildIndex, deriveIndex, search } from '../src/search/bm25.ts'
import { buildTenantIndex, searchTenant } from '../src/search/tenant.ts'

import type { ReadCache } from '../src/db/readcache.ts'
import type { Bm25Index } from '../src/search/bm25.ts'
import type { DocumentChange } from '../src/types.ts'
import type { DatabaseTarget } from '../src/db/types.ts'

const WORDS =
  'order refund ledger region café stock margin cohort schema invoice'.split(
    ' '
  )
const QUERIES = [...WORDS, 'order refund', 'c1 title', 'stale note', 'docs ops']

let target: DatabaseTarget
let cache: ReadCache

beforeEach(async () => {
  target = {
    root: await mkdtemp(`${tmpdir()}/langonrock-derived-`),
    tenant: 'test'
  }
  cache = createReadCache(target.root)
})

afterEach(async () => {
  cache.close()
  await rm(target.root, { recursive: true, force: true })
})

/** A small deterministic generator, so a failure repeats from its seed. */
function random(seed: number) {
  let state = seed

  return (below: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff

    return (state >>> 8) % below
  }
}

/** Slots differ between a derived and a full index; everything else may not. */
function contents(index: Bm25Index) {
  const live = index.ids.filter(id => id !== '')

  return {
    documents: index.documents,
    averageLength: index.averageLength,
    lengths: new Map(
      live.sort().map(id => [id, index.lengths[index.ids.indexOf(id)]])
    ),
    postings: new Map(
      [...index.postings]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([term, list]) => [
          term,
          Array.from(
            { length: list.length },
            (_, at) =>
              `${index.ids[list.documents[at] ?? -1]}=${list.frequencies[at]}`
          ).sort()
        ])
    )
  }
}

function body(pick: (below: number) => number): string {
  const words = Array.from(
    { length: 5 + pick(40) },
    () => WORDS[pick(WORDS.length)]
  ).join(' ')
  const title = pick(2) === 0 ? '' : `title: Title ${pick(5)}\n`
  const stale = pick(6) === 0 ? 'stale_after: 2020-01-01\n' : ''

  return `---\ntype: note\n${title}${stale}---\n# Schema\n${words}\n`
}

const seedChanges = (size: number, pick: (below: number) => number) =>
  Array.from({ length: size }, (_, index): DocumentChange => ({
    operation: 'write',
    bundle: index % 2 === 0 ? 'docs' : 'ops',
    path: `c${index}.md`,
    content: body(pick)
  }))

/**
 * One path under two folders gives both concepts longer ids, so a create or a
 * delete here also renames documents that the commit never named.
 */
async function step(pick: (below: number) => number): Promise<DocumentChange> {
  const existing = await listSource(target)
  const entry = existing[pick(existing.length)]

  if (entry === undefined || pick(3) === 0) {
    const path = `${['', 'a/', 'b/'][pick(3)]}c${pick(60)}.md`
    const bundle = pick(2) === 0 ? 'docs' : 'ops'
    const same = existing.find(
      file => file.bundle === bundle && file.path === path
    )

    return {
      operation: 'write',
      bundle,
      path,
      content: body(pick),
      ...(same === undefined ? {} : { replaces: same.hash })
    }
  }

  const { bundle, path, hash } = entry

  return pick(2) === 0
    ? { operation: 'delete', bundle, path, replaces: hash }
    : { operation: 'write', bundle, path, content: body(pick), replaces: hash }
}

test.each([1, 2, 3])(
  'an index derived through random commits equals a full build (seed %d)',
  async seed => {
    const pick = random(seed)

    await transact(target, { changes: seedChanges(40, pick) })

    for (let round = 0; round < 25; round++) {
      const lease = await cache.acquire(target.tenant)

      try {
        const derived = await lease.index()
        const full = await buildTenantIndex(lease.reader)

        expect(contents(derived.index)).toEqual(contents(full.index))

        for (const query of QUERIES) {
          expect(
            await searchTenant(derived, query, { k: 6 }, lease.reader.get)
          ).toBe(await searchTenant(full, query, { k: 6 }, lease.reader.get))
        }
      } finally {
        lease.release()
      }

      await transact(target, { changes: [await step(pick)] })
    }
  },
  30_000
)

async function indexNow() {
  const lease = await cache.acquire(target.tenant)

  try {
    return await lease.index()
  } finally {
    lease.release()
  }
}

test('a commit derives from the last index and leaves that one unchanged', async () => {
  await transact(target, { changes: seedChanges(40, random(9)) })

  const before = await indexNow()
  const frozen = contents(before.index)

  for (const path of ['one.md', 'two.md']) {
    await transact(target, {
      changes: [
        { operation: 'write', bundle: 'docs', path, content: 'unseen order' }
      ]
    })
  }

  const after = await indexNow()

  expect(after.index.postings.get('refund')).toBe(
    before.index.postings.get('refund') ?? ({} as never)
  )
  expect(after.index.postings.get('unseen')?.length).toBe(2)
  expect(before.index.postings.has('unseen')).toBe(false)
  expect(contents(before.index)).toEqual(frozen)
})

test('a commit that changes most documents builds a full index', async () => {
  await transact(target, { changes: seedChanges(8, random(4)) })

  const before = await indexNow()

  await transact(target, {
    changes: Array.from({ length: 8 }, (_, index) => ({
      operation: 'write' as const,
      bundle: 'new',
      path: `n${index}.md`,
      content: 'other words'
    }))
  })

  const after = await indexNow()

  expect(after.index.postings.get('refund')).not.toBe(
    before.index.postings.get('refund') ?? {}
  )
  expect(after.index.documents).toBe(16)
})

test('a long chain of derived indexes does not keep old texts alive', () => {
  const filler = 'filler words here '.repeat(20_000)
  const others = Array.from({ length: 20 }, (_, index) => ({
    id: `other${index}`,
    text: 'short'
  }))
  let journal = { id: 'journal', text: filler }
  let index = buildIndex([journal, ...others])

  Bun.gc(true)

  const before = heapStats().extraMemorySize

  for (let round = 0; round < 60; round++) {
    const next = {
      id: 'journal',
      text: `${journal.text} uniquetokennumber${round}`
    }

    index = deriveIndex(index, [{ before: journal, after: next }])
    journal = next
  }

  Bun.gc(true)

  expect(heapStats().extraMemorySize - before).toBeLessThan(filler.length * 10)
  expect(search(index, 'uniquetokennumber0', 1)).toHaveLength(1)
})

test('a deleted slot is reused and never surfaces in results', () => {
  const documents = ['a', 'b', 'c'].map(id => ({ id, text: `${id} shared` }))
  const [first, second] = documents
  const removed = deriveIndex(buildIndex(documents), [
    { before: first ?? { id: '', text: '' } }
  ])

  expect(removed.documents).toBe(2)
  expect(removed.postings.has('a')).toBe(false)
  expect(search(removed, 'shared', 8).map(hit => hit.id)).toEqual(['b', 'c'])

  const added = { id: 'd', text: 'd shared' }
  const refilled = deriveIndex(removed, [{ after: added }])

  expect(refilled.ids).toEqual(['d', 'b', 'c'])
  expect(search(refilled, 'shared', 8)).toEqual(
    search(
      buildIndex([added, second ?? added, documents[2] ?? added]),
      'shared',
      8
    )
  )
})
