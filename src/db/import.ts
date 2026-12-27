import { releaseBuffer } from '../buffers.ts'
import { commit, requireNative } from './api.ts'
import { readBase } from './base.ts'
import { finish, prepareFolders } from './documents.ts'
import { compileInput } from './input.ts'
import { applyChanges } from './changes.ts'
import { decodeBlob } from '../store/format.ts'
import { reconstruct } from './reader.ts'
import { serialized } from './queue.ts'
import { readHead } from './head.ts'
import { importChanges } from './importchanges.ts'
import { importedBundles } from './importbundles.ts'
import { scanImports } from './importscan.ts'
import { locationKey } from './importstate.ts'
import { revisionResult } from './revision.ts'
import { prepareChanges } from './transaction.ts'
import { assertSummaryWidth } from './validation.ts'

import type { RevisionResult } from '../types.ts'
import type { ScannedImport } from './importscan.ts'
import type { ImportLocation } from './importstate.ts'
import type { DatabaseTarget, Prepared } from './types.ts'
import type { CommitObserver } from './publish.ts'
import type { BaseData } from './base.ts'
import type { DocumentChange } from '../types.ts'

interface ImportOptions {
  summaryWidth?: number
}

function rebuild(
  base: BaseData,
  changes: DocumentChange[],
  config: { tenant: string; width: number; bundles: string[] }
): Prepared {
  const originals = base.archive.entries.map(entry => {
    const body = entry.body
    const content =
      body === undefined
        ? ''
        : decodeBlob(
            base.snapshot.subarray(body.offset, body.offset + body.length),
            body.checksum
          )

    return reconstruct(base.archive, entry, content)
  })

  const grouped = Map.groupBy(
    applyChanges(originals, changes),
    file => file.bundle
  )

  return finish(
    config.bundles.map(name =>
      compileInput(name, grouped.get(name) ?? [], config.width)
    ),
    config.tenant,
    config.width
  )
}

function candidate(
  base: BaseData,
  target: DatabaseTarget,
  changes: DocumentChange[],
  options: { width: number | undefined; bundles: string[] }
): Prepared {
  const { width, bundles } = options

  if (width !== undefined && width !== base.summaryWidth) {
    return rebuild(base, changes, { tenant: target.tenant, width, bundles })
  }

  return changes.length === 0 &&
    JSON.stringify(bundles) === JSON.stringify(base.revision.bundles)
    ? {
        ...base.revision,
        snapshotBytes: base.snapshot.slice(),
        archiveBytes: new Uint8Array(base.archive.payload.buffer).slice()
      }
    : prepareChanges(base, changes, target.tenant, bundles)
}

function releaseScans(scans: ScannedImport[]): void {
  for (const scan of scans) {
    releaseBuffer(scan.artifact.bytes)
  }
}

async function existing(
  target: DatabaseTarget,
  scans: ScannedImport[],
  options: ImportOptions,
  deadline: number
) {
  let base: BaseData | undefined
  let transferred = false

  try {
    base = await readBase(target, { includeImports: true, deadline })

    const mappings = new Map(
      base.head.imports?.map(reference => [
        locationKey(reference),
        reference.mapping
      ])
    )

    if (
      (options.summaryWidth === undefined ||
        options.summaryWidth === base.summaryWidth) &&
      scans.every(
        scan =>
          mappings.get(locationKey(scan.artifact.reference)) ===
          scan.artifact.reference.mapping
      )
    ) {
      return { result: revisionResult(base.revision, base.head.revision) }
    }

    const changes = await importChanges(base, scans)
    const prepared = candidate(base, target, changes, {
      width: options.summaryWidth,
      bundles: importedBundles(base, scans, changes)
    })

    prepared.imports = scans.map(scan => scan.artifact)
    transferred = true

    return { candidate: { base: base.head, prepared } }
  } finally {
    base?.release()

    if (!transferred) {
      releaseScans(scans)
    }
  }
}

interface ImportRun {
  locations: ImportLocation[]
  options: ImportOptions
  observe: CommitObserver | undefined
  /** Read before the commit took its turn, unless there was no database yet. */
  scans: ScannedImport[] | undefined
}

async function importLatest(
  target: DatabaseTarget,
  { locations, options, observe, scans }: ImportRun,
  deadline: number
): Promise<RevisionResult> {
  if ((await readHead(target)) === undefined) {
    releaseScans(scans ?? [])

    const prepared = await prepareFolders(
      locations,
      target.tenant,
      options.summaryWidth
    )

    return commit(target, { base: undefined, prepared }, { observe, deadline })
  }

  const { result, candidate } = await existing(
    target,
    scans ?? (await scanImports(locations)),
    options,
    deadline
  )

  return result ?? commit(target, candidate, { observe, deadline })
}

export async function importFolders(
  target: DatabaseTarget,
  locations: ImportLocation[],
  options: ImportOptions = {},
  observe?: CommitObserver
): Promise<RevisionResult> {
  if (locations.length === 0 || locations.length > 64) {
    throw new Error('import needs between 1 and 64 source locations')
  }

  if (options.summaryWidth !== undefined) {
    assertSummaryWidth(options.summaryWidth)
  }

  await requireNative(target)

  return serialized(
    target,
    async () => {
      const scans =
        (await readHead(target)) === undefined
          ? undefined
          : await scanImports(locations)

      return serialized(target, deadline =>
        importLatest(target, { locations, options, observe, scans }, deadline)
      )
    },
    'import'
  )
}

export function importFolder(
  target: DatabaseTarget,
  source: string,
  options: ImportOptions = {},
  observe?: CommitObserver
): Promise<RevisionResult> {
  return importFolders(target, [{ source }], options, observe)
}
