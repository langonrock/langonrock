import { LangonrockError } from './errors.ts'

import type { Target } from './dsn.ts'

export type Call = (path: string, init?: RequestInit) => Promise<Response>

type Fetch = (url: string, init: RequestInit) => Promise<Response>

const DEFAULT_TIMEOUT_MS = 60_000

/** Statuses for which `Response` refuses any body, even an empty one. */
const BODILESS = new Set([204, 304])

const SOCKET_UNSUPPORTED =
  'this runtime cannot reach a unix socket: use Bun or Node 20.16 or newer, ' +
  'or run the daemon on loopback TCP and connect with ' +
  'okf+http://127.0.0.1:PORT?token=...'

/**
 * Bun takes the socket path in `fetch`. Node ignores that option and would
 * look the placeholder host up in DNS, so it goes through `node:http` there.
 * The module is asked for at run time, which keeps it out of browser bundles.
 */
function socketFetch(path: string): Fetch {
  const host = (globalThis as { process?: Partial<NodeJS.Process> }).process

  if (host?.versions?.['bun'] !== undefined) {
    return (url, init) => fetch(url, { ...init, unix: path } as RequestInit)
  }

  const http = host?.getBuiltinModule?.('node:http')

  if (http === undefined) {
    throw new LangonrockError('UNSUPPORTED', SOCKET_UNSUPPORTED)
  }

  return (url, init) =>
    new Promise((resolve, reject) => {
      const { pathname, search } = new URL(url)
      const request = http.request(
        {
          socketPath: path,
          path: `${pathname}${search}`,
          method: init.method ?? 'GET',
          headers: init.headers as Record<string, string>,
          ...(init.signal ? { signal: init.signal } : {})
        },
        response => {
          const chunks: Uint8Array[] = []

          response.on('data', (chunk: Uint8Array) => chunks.push(chunk))
          response.on('error', reject)
          response.on('end', () => {
            const status = response.statusCode ?? 500

            resolve(
              new Response(BODILESS.has(status) ? null : new Blob(chunks), {
                status,
                headers: response.headers as Record<string, string>
              })
            )
          })
        }
      )

      request.on('error', reject)
      request.end(init.body as string | undefined)
    })
}

function unreachable(where: string, cause: unknown): LangonrockError {
  const reason = cause instanceof Error ? cause.message : String(cause)

  return new LangonrockError(
    'CONNECTION_FAILED',
    `cannot reach langonrock at ${where}: ${reason}`,
    { cause }
  )
}

function late(where: string, timeoutMs: number): LangonrockError {
  return new LangonrockError(
    'TIMEOUT',
    `langonrock at ${where} did not answer within ${timeoutMs} ms. ` +
      'A write may still have committed: read the document before a retry'
  )
}

/** The body is read here too, so the timeout covers all of it. */
async function complete(response: Response): Promise<Response> {
  if (BODILESS.has(response.status)) {
    return response
  }

  return new Response(await response.arrayBuffer(), {
    status: response.status,
    headers: response.headers
  })
}

export function makeCall(target: Target, assertOpen: () => void): Call {
  const origin = target.origin ?? 'http://langonrock'
  const where = target.path ?? origin
  const timeoutMs = target.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const send =
    target.transport === 'unix' ? socketFetch(target.path ?? '') : fetch
  const auth =
    target.token === undefined
      ? {}
      : { authorization: `Bearer ${target.token}` }

  return async (path, init = {}) => {
    assertOpen()

    const signal = timeoutMs === 0 ? null : AbortSignal.timeout(timeoutMs)

    try {
      return await complete(
        await send(`${origin}${path}`, {
          ...init,
          signal,
          headers: { ...auth, ...(init.headers as Record<string, string>) }
        })
      )
    } catch (cause) {
      throw signal?.aborted === true
        ? late(where, timeoutMs)
        : unreachable(where, cause)
    }
  }
}
