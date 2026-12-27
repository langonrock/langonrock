import { applyChanges, validateRequest } from './changes.ts'
import { readBase } from './base.ts'
import { releaseBuffer } from '../buffers.ts'
import { prepare, prepareFolder } from './documents.ts'
import { ConflictError, LegacyTenantError } from './errors.ts'
import { readHead } from './head.ts'
import { withHead } from './history.ts'
import { publish } from './publish.ts'
import { serialized } from './queue.ts'
import { prepareChanges } from './transaction.ts'
import { listStoredSources, readStoredSource } from './sourceio.ts'
import { readRevision, revisionResult } from './revision.ts'
import { rememberMetadata } from './writecache.ts'
import { currentFile } from '../store/paths.ts'
import { assertBundleName, assertConceptPath } from '../store/sourcepaths.ts'

import type {
  RevisionResult,
  SourceEntry,
  SourceFile,
  TransactionRequest
} from '../types.ts'
import type { CommitObserver, PreparedCommit } from './publish.ts'
import type { DatabaseTarget } from './types.ts'
import type { Prepared } from './types.ts'

export async function requireNative(target: DatabaseTarget): Promise<void> {
  if (
    (await readHead(target)) === undefined &&
    (await Bun.file(currentFile(target.root, target.tenant)).exists())
  ) {
    throw new LegacyTenantError()
  }
}

async function prepareRequest(
  target: DatabaseTarget,
  request: TransactionRequest,
  deadline: number
): Promise<PreparedCommit> {
  const data =
    (await readHead(target)) === undefined
      ? undefined
      : await readBase(target, { deadline })
  const base = data?.head

  try {
    if (
      request.expectedRevision !== undefined &&
      request.expectedRevision !== base?.revision
    ) {
      throw new ConflictError()
    }

    const prepared =
      data === undefined
        ? prepare(applyChanges([], request.changes), target.tenant)
        : prepareChanges(data, request.changes, target.tenant)

    return { base, prepared }
  } finally {
    data?.release()
  }
}

function releaseUnpublished(prepared: Prepared): void {
  releaseBuffer(prepared.snapshotBytes)

  for (const imported of prepared.imports ?? []) {
    releaseBuffer(imported.bytes)
  }
}

interface CommitOptions {
  observe?: CommitObserver | undefined
  deadline?: number
  rebase?: () => Promise<PreparedCommit>
}

export async function commit(
  target: DatabaseTarget,
  candidate: PreparedCommit,
  { observe, rebase, deadline }: CommitOptions = {}
): Promise<RevisionResult> {
  let retained = false
  let prepared = candidate.prepared

  const replacePrepared = async (
    prepareAgain: () => Promise<PreparedCommit>
  ): Promise<PreparedCommit> => {
    const next = await prepareAgain()

    releaseUnpublished(prepared)
    releaseBuffer(prepared.archiveBytes)
    prepared = next.prepared

    return next
  }

  try {
    const result = await publish(target, {
      ...candidate,
      ...(observe === undefined ? {} : { observe }),
      ...(deadline === undefined ? {} : { deadline }),
      ...(rebase === undefined ? {} : { rebase: () => replacePrepared(rebase) })
    })

    if (prepared.metadata !== undefined) {
      retained = rememberMetadata(
        target,
        {
          revision: result.revision,
          snapshot: result.snapshot,
          archive: prepared.archive,
          checksums: prepared.checksums
        },
        prepared.metadata
      )
    }

    return result
  } finally {
    releaseUnpublished(prepared)

    if (!retained) {
      releaseBuffer(prepared.archiveBytes)
    }
  }
}

export async function transact(
  target: DatabaseTarget,
  request: TransactionRequest,
  observe?: CommitObserver
): Promise<RevisionResult> {
  validateRequest(request)
  await requireNative(target)

  return serialized(target, async deadline => {
    const prepareLatest = () => prepareRequest(target, request, deadline)

    return commit(target, await prepareLatest(), {
      observe,
      deadline,
      rebase: prepareLatest
    })
  })
}

export async function importInitial(
  target: DatabaseTarget,
  source: string,
  summaryWidth = 120,
  observe?: CommitObserver
): Promise<RevisionResult> {
  await requireNative(target)

  if ((await readHead(target)) !== undefined) {
    throw new ConflictError(
      'database already exists; use conflict-aware import'
    )
  }

  const prepared = await prepareFolder(source, target.tenant, summaryWidth)

  return commit(target, { base: undefined, prepared }, { observe })
}

export async function sync(target: DatabaseTarget): Promise<RevisionResult> {
  return withHead(target, async head =>
    revisionResult(await readRevision(target, head.revision), head.revision)
  )
}

export async function listSource(
  target: DatabaseTarget
): Promise<SourceEntry[]> {
  return listStoredSources(target)
}

export async function readSource(
  target: DatabaseTarget,
  bundle: string,
  path: string
): Promise<SourceFile | undefined> {
  assertBundleName(bundle)
  assertConceptPath(path)

  return readStoredSource(target, bundle, path)
}

interface BundleRemoval extends PreparedCommit {
  /** Every document that the deletion removes, by path and content. */
  removed: string
}

async function prepareWithout(
  target: DatabaseTarget,
  bundle: string,
  { deadline, removed }: { deadline: number; removed?: string }
): Promise<BundleRemoval | undefined> {
  const data = await readBase(target, { deadline })

  try {
    if (!data.revision.bundles.includes(bundle)) {
      return undefined
    }

    const found = JSON.stringify(
      data.archive.entries
        .filter(entry => entry.bundle === bundle)
        .map(entry => [entry.path, entry.hash])
    )

    if (removed !== undefined && removed !== found) {
      throw new ConflictError()
    }

    return {
      removed: found,
      base: data.head,
      prepared: prepareChanges(
        data,
        [],
        target.tenant,
        data.revision.bundles.filter(name => name !== bundle)
      )
    }
  } finally {
    data.release()
  }
}

export async function deleteBundle(
  target: DatabaseTarget,
  bundle: string
): Promise<boolean> {
  assertBundleName(bundle)
  await requireNative(target)

  return serialized(target, async deadline => {
    const candidate = await prepareWithout(target, bundle, { deadline })

    if (candidate === undefined) {
      return false
    }

    const { removed } = candidate

    await commit(target, candidate, {
      deadline,
      rebase: async () => {
        const next = await prepareWithout(target, bundle, { deadline, removed })

        if (next === undefined) {
          throw new ConflictError('another writer already deleted this bundle')
        }

        return next
      }
    })

    return true
  })
}
