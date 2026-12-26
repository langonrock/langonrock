import { lockDeadline } from './platform.ts'
import { targetKey } from './paths.ts'

import type { DatabaseTarget } from './types.ts'

const tails = new Map<string, Promise<void>>()

/**
 * Commits to one tenant take turns inside this process. Preparing them side by
 * side only wastes the work: every commit but the first would hold a stale
 * base and prepare again. Other processes are ordered by the writer lock.
 *
 * The deadline for that lock starts here, with the wait. Were it to start with
 * the turn, each commit would add its full wait to all the commits behind it.
 *
 * Imports take turns in a lane of their own, so that reading a folder does not
 * hold up commits, and an older scan cannot commit after a newer one.
 */
export function serialized<T>(
  target: DatabaseTarget,
  action: (deadline: number) => Promise<T>,
  lane: 'commit' | 'import' = 'commit'
): Promise<T> {
  const key = `${lane}\0${targetKey(target)}`
  const deadline = lockDeadline()
  const run = (tails.get(key) ?? Promise.resolve()).then(() => action(deadline))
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
