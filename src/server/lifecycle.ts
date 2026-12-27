import {
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname } from 'node:path'

import { tryLock } from '../db/platform.ts'

const DRAIN_MS = 10_000

interface Drainable {
  readonly pendingRequests: number
  stop: (closeActiveConnections?: boolean) => Promise<void>
}

export interface SocketClaim {
  /** Records the socket just bound, so that a later daemon can recognise it. */
  bound: () => void
  release: () => void
  refusal: (cause: unknown) => unknown
}

function identityOf(path: string): string | undefined {
  const found = lstatSync(path, { throwIfNoEntry: false })

  return found?.isSocket() === true
    ? `${found.ino}:${found.birthtimeMs}`
    : undefined
}

/**
 * A socket file outlives a daemon that was killed, and nothing in the file says
 * whether anyone still listens. The kernel drops a lock when its owner dies. So
 * a socket is dead when this lock is free and the lock file names that socket.
 * Any other socket may belong to a live program, and it stays.
 */
export function claimSocket(path: string): SocketClaim {
  const record = `${path}.lock`

  mkdirSync(dirname(path), { recursive: true })

  const unlock = tryLock(record)

  if (unlock === undefined) {
    throw new Error(`another langonrock daemon already serves ${path}`)
  }

  const identity = identityOf(path)

  if (identity !== undefined && identity === readFileSync(record, 'utf8')) {
    rmSync(path)
  }

  let held = true

  return {
    bound: () => writeFileSync(record, identityOf(path) ?? ''),
    release: () => {
      if (held) {
        held = false
        unlock()
      }
    },
    refusal: cause =>
      (cause as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? new Error(
            `cannot listen on ${path}: another program may use it. ` +
              'If nothing listens there, delete the file',
            { cause }
          )
        : cause
  }
}

/**
 * Stops accepting work and lets accepted requests finish. A plain `stop()` also
 * waits for idle keep-alive connections, which a client may never close.
 */
export async function drain(
  server: Drainable,
  deadlineMs = DRAIN_MS
): Promise<void> {
  const deadline = performance.now() + deadlineMs

  void server.stop()

  while (server.pendingRequests > 0 && performance.now() < deadline) {
    await Bun.sleep(10)
  }

  await server.stop(true)
}

export function untilSignal(): Promise<NodeJS.Signals> {
  return new Promise(resolve => {
    process.once('SIGINT', resolve)
    process.once('SIGTERM', resolve)
  })
}
