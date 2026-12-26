import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { fixture } from '../dbms/fixtures.ts'
import { peakRssBytes } from '../dbms/metrics.ts'

import type * as Api from '../../src/index.ts'

/**
 * Measures what a client of `open(dsn)` waits for, on two checkouts of this
 * repository. Each sample is a fresh process, and the sides alternate.
 */
const repo = resolve(import.meta.dir, '../..')
const WRITERS = 16
const EDITS = 10
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    before: { type: 'string' },
    after: { type: 'string', default: repo },
    size: { type: 'string', default: '5000' },
    pairs: { type: 'string', default: '5' },
    worker: { type: 'string' },
    store: { type: 'string', default: '' },
    source: { type: 'string', default: '' },
    path: { type: 'string', default: '' },
    bundle: { type: 'string', default: '' }
  }
})

type Sample = Record<string, number>

function median(numbers: number[]): number {
  const sorted = numbers.toSorted((a, b) => a - b)

  return sorted[Math.floor(sorted.length / 2)] ?? NaN
}

async function elapsed(action: () => Promise<unknown>): Promise<number> {
  const started = performance.now()

  await action()

  return performance.now() - started
}

async function worker(code: string): Promise<Sample> {
  const { store, source, bundle, path } = values
  const api = (await import(`${code}/src/index.ts`)) as typeof Api
  const target = { root: store, tenant: 'bench' }

  await api.importInitial(target, source)

  const connection = api.open(`okf://${store}?tenant=bench`)
  const firstSearch = await elapsed(() => connection.search('orders refunds'))
  const edits: number[] = []

  for (let index = 0; index < EDITS; index++) {
    const marker = `connectionbenchmark${index}`

    edits.push(
      await elapsed(async () => {
        const previous = await connection.readSource(bundle, path)

        await connection.writeSource(
          bundle,
          path,
          `${previous?.content}\n${marker}\n`,
          previous?.hash
        )

        if (!(await connection.search(marker)).includes('# hits: 1 direct')) {
          throw new Error('acknowledged edit is not searchable')
        }
      })
    )
  }

  let committed = 0
  const parallel = await elapsed(async () => {
    const results = await Promise.allSettled(
      Array.from({ length: WRITERS }, (_, index) =>
        connection.writeSource(bundle, `parallel${index}.md`, '# Parallel\n')
      )
    )

    committed = results.filter(({ status }) => status === 'fulfilled').length
  })

  await connection.close()

  return {
    'first search, ms': firstSearch,
    'edit to search, ms': median(edits),
    [`committed of ${WRITERS} parallel writes`]: committed,
    'parallel writes, total ms': parallel,
    'peak RSS, MB': peakRssBytes(process.memoryUsage().rss) / 1e6
  }
}

async function sample(code: string, data: Fixture): Promise<Sample> {
  const store = await mkdtemp(`${tmpdir()}/langonrock-connections-`)
  const args = Object.entries({ worker: code, store, ...data }).flatMap(
    ([name, value]) => [`--${name}`, value]
  )

  try {
    const child = Bun.spawn([process.execPath, import.meta.path, ...args], {
      stdout: 'pipe',
      stderr: 'inherit'
    })
    const output = await new Response(child.stdout).text()

    if ((await child.exited) !== 0) {
      throw new Error(`benchmark worker failed for ${code}`)
    }

    return JSON.parse(output) as Sample
  } finally {
    await rm(store, { recursive: true, force: true })
  }
}

interface Fixture {
  source: string
  bundle: string
  path: string
}

async function compare(before: string): Promise<void> {
  const source = await mkdtemp(`${tmpdir()}/langonrock-connections-source-`)
  const sides = { before: resolve(before), after: resolve(values.after) }
  const samples = { before: [] as Sample[], after: [] as Sample[] }

  try {
    const { bundle, path } = await fixture(source, Number(values.size))

    for (let pair = 0; pair < Number(values.pairs); pair++) {
      const order = ['before', 'after'] as const

      for (const side of pair % 2 === 0 ? order : order.toReversed()) {
        samples[side].push(await sample(sides[side], { source, bundle, path }))
      }
    }
  } finally {
    await rm(source, { recursive: true, force: true })
  }

  const rows = Object.keys(samples.after[0] ?? {}).map(metric => {
    const [old = NaN, now = NaN] = [samples.before, samples.after].map(side =>
      median(side.map(entry => entry[metric] ?? NaN))
    )

    return `| ${metric} | ${old.toFixed(1)} | ${now.toFixed(1)} |`
  })

  process.stdout.write(
    [
      `${values.size} concepts, median of ${values.pairs} pairs`,
      '',
      '| Metric | Before | After |',
      '| --- | ---: | ---: |',
      ...rows,
      ''
    ].join('\n')
  )
}

if (values.worker !== undefined) {
  process.stdout.write(JSON.stringify(await worker(values.worker)))
} else if (values.before === undefined) {
  throw new Error('--before <checkout> is required')
} else {
  await compare(values.before)
}
