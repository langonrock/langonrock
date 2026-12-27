import { createRequire } from 'node:module'
import { dirname } from 'node:path'

import { BusyError } from './errors.ts'

import type NativeBinding from '../../native/bin/store-platform.node'

function loadPrebuilt(cause: unknown): typeof NativeBinding {
  const target = `${process.platform}-${process.arch}`

  try {
    return createRequire(import.meta.url)(
      `../../native/prebuilt/${target}/store-platform.node`
    ) as typeof NativeBinding
  } catch {
    throw new Error(
      `langonrock has no native adapter for ${target}: build it with a C ` +
        'compiler by running scripts/build-native.ts from the package',
      { cause }
    )
  }
}

function loadBinding(): typeof NativeBinding {
  try {
    // Bun requires a direct require to load and embed a Node-API addon.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('../../native/bin/store-platform.node') as typeof NativeBinding
  } catch (cause) {
    return loadPrebuilt(cause)
  }
}

const binding = loadBinding()

export function tryLock(
  path: string,
  shared = false
): (() => void) | undefined {
  const handle = binding.tryLock(path, shared)

  return handle === null ? undefined : () => binding.release(handle)
}

const LOCK_WAIT_MS = 5000

export function lockDeadline(): number {
  return performance.now() + LOCK_WAIT_MS
}

/** Tries at least once, even when the deadline has already passed. */
export async function lock(
  path: string,
  shared = false,
  deadline = lockDeadline()
): Promise<() => void> {
  do {
    const release = tryLock(path, shared)

    if (release !== undefined) {
      return release
    }

    await Bun.sleep(5)
  } while (performance.now() < deadline)

  throw new BusyError()
}

export function flushFile(path: string): void {
  binding.flush(path, false)
}

export function flushDirectory(path: string): void {
  if (process.platform !== 'win32') {
    binding.flush(path, true)
  }
}

export function orderWrites(path: string): void {
  binding.order(path)
}

export function replaceFile(source: string, target: string): void {
  binding.replace(source, target)

  flushDirectory(dirname(target))
}
