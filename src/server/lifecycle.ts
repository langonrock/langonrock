import { lstatSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

import { tryLock } from '../db/platform.ts'

const DRAIN_MS = 10_000

interface Drainable {
  readonly pendingRequests: number
  stop: (closeActiveConnections?: boolean) => Promise<void>
}

/**
 * A socket file outlives a daemon that was killed, and nothing in the file says
 * whether anyone still listens. The kernel drops a lock when its owner dies, so
 * holding the lock proves that a leftover socket is dead and safe to remove.
 */
export function claimSocket(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true })

  const release = tryLock(`${path}.lock`)

  if (release === undefined) {
    throw new Error(`another langonrock daemon already serves ${path}`)
  }

  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket() === true) {
    rmSync(path)
  }

  let held = true

  return () => {
    if (held) {
      held = false
      release()
    }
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
