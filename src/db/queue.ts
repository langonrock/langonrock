import { targetKey } from './paths.ts'

import type { DatabaseTarget } from './types.ts'

const tails = new Map<string, Promise<void>>()

/**
 * Commits to one tenant take turns inside this process. Preparing them side by
 * side only wastes the work: every commit but the first would hold a stale
 * base and prepare again. Other processes are ordered by the writer lock.
 */
export function serialized<T>(
  target: DatabaseTarget,
  action: () => Promise<T>
): Promise<T> {
  const key = targetKey(target)
  const run = (tails.get(key) ?? Promise.resolve()).then(action)
  const tail = run
    .then(
      () => undefined,
      () => undefined
    )
    .then(() => {
      if (tails.get(key) === tail) {
        tails.delete(key)
      }
    })

  tails.set(key, tail)

  return run
}
