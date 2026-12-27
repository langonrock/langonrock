import { assertTenantId } from '../store/paths.ts'

export type Transport = 'embedded' | 'unix' | 'npipe' | 'http'

export interface Target {
  transport: Transport
  /** Data root for embedded, socket path for unix, pipe path for npipe. */
  path?: string
  /** Base URL for http and for socket transports, which still speak HTTP. */
  origin?: string
  tenant?: string
  token?: string
  /** How long one remote call may take. Zero waits forever. */
  timeoutMs?: number
}

export const DSN_ENV = 'LANGONROCK_URL'

const DEFAULT_PORT = 7777

/** Hosts reached without leaving the machine, where the server allows http. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

const TRANSPORTS: Record<string, Transport> = {
  'langonrock:': 'http',
  'okf:': 'embedded',
  'okf+unix:': 'unix',
  'okf+npipe:': 'npipe',
  'okf+http:': 'http',
  'okf+https:': 'http'
}

const WINDOWS_DRIVE = /^([a-z+]+:)\/*([A-Za-z]:[\\/].*)$/

/** For messages and logs: the same connection string without its secret. */
export function redactDsn(dsn: string): string {
  return dsn
    .replace(/([?&]token=)[^&#]*/gi, '$1***')
    .replace(/^((?:langonrock|okf\+https?):\/*:?).*@/i, '$1***@')
}

function optional(value: string | null): string | undefined {
  return value === null || value === '' ? undefined : value
}

/**
 * `new URL()` rejects a backslash path outright and, worse, parses
 * `okf://C:/data` into host "C" without complaining. Both forms are what a
 * Windows user naturally writes, so rewrite them into the file-URL shape
 * before parsing rather than letting one fail loudly and the other silently.
 */
export function normalizeDsn(dsn: string): string {
  const cut = dsn.indexOf('?')
  const head = cut === -1 ? dsn : dsn.slice(0, cut)
  const tail = cut === -1 ? '' : dsn.slice(cut)
  const match = WINDOWS_DRIVE.exec(head)

  if (match === null) {
    return dsn
  }

  return `${match[1]}///${(match[2] ?? '').replaceAll('\\', '/')}${tail}`
}

/** Undoes the file-URL leading slash so `/C:/data` reaches fs as `C:/data`. */
function toFsPath(pathname: string): string {
  const decoded = decodeURIComponent(pathname)

  return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded
}

/** Explicit argument beats environment, as `DATABASE_URL` works elsewhere. */
export function resolveDsn(dsn?: string): string {
  const { process: host } = globalThis as { process?: Partial<NodeJS.Process> }
  const resolved = dsn ?? host?.env?.[DSN_ENV]

  if (resolved === undefined || resolved === '') {
    throw new Error(`no connection string: pass one or set ${DSN_ENV}`)
  }

  return resolved
}

function parseTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined
  }

  if (!/^\d{1,9}$/.test(raw)) {
    throw new Error(`timeout must be whole milliseconds, got "${raw}"`)
  }

  return Number(raw)
}

/**
 * `langonrock://:token@host:port/tenant`, the shape every database URL has.
 * Off loopback it always means TLS, because the token travels with each call.
 */
function urlTarget(url: URL): Target {
  if (url.username !== '') {
    throw new Error(
      'langonrock has no user names: write the token after a colon, ' +
        'as in langonrock://:token@host/tenant'
    )
  }

  if (url.hostname === '') {
    throw new Error('langonrock:// needs a host: use okf:// for a directory')
  }

  const scheme = LOOPBACK.has(url.hostname) ? 'http' : 'https'
  const port = url.port === '' ? DEFAULT_PORT : url.port
  const target: Target = {
    transport: 'http',
    origin: `${scheme}://${url.hostname}:${port}`
  }
  const tenant = decodeURIComponent(url.pathname.slice(1))

  if (tenant !== '') {
    target.tenant = assertTenantId(tenant)
  }

  if (url.password !== '') {
    target.token = decodeURIComponent(url.password)
  }

  return target
}

function httpTarget(url: URL, token: string | undefined): Target {
  if (url.protocol === 'langonrock:') {
    return urlTarget(url)
  }

  const scheme = url.protocol === 'okf+https:' ? 'https' : 'http'
  const target: Target = {
    transport: 'http',
    origin: `${scheme}://${url.host}`
  }

  if (token !== undefined) {
    target.token = token
  }

  return target
}

/**
 * The scheme picks the transport, so the same call site works embedded during
 * development and remote in production without touching client code.
 */
export function parseDsn(dsn: string): Target {
  let url: URL

  try {
    url = new URL(normalizeDsn(dsn))
  } catch {
    throw new Error(`invalid dsn "${redactDsn(dsn)}"`)
  }

  const transport = TRANSPORTS[url.protocol]

  if (transport === undefined) {
    throw new Error(
      `unsupported dsn scheme "${url.protocol}", expected one of ${Object.keys(TRANSPORTS).join(', ')}`
    )
  }

  const tenant = optional(url.searchParams.get('tenant'))
  const token = optional(url.searchParams.get('token'))
  const target =
    transport === 'http'
      ? httpTarget(url, token)
      : {
          transport,
          path: socketPath(transport, url),
          origin: 'http://langonrock'
        }

  if (tenant !== undefined) {
    target.tenant = assertTenantId(tenant)
  }

  if (token !== undefined) {
    target.token = token
  }

  const timeoutMs = parseTimeout(optional(url.searchParams.get('timeout')))

  if (timeoutMs !== undefined) {
    target.timeoutMs = timeoutMs
  }

  return target
}

/** With two slashes, a URL takes the first part of a path for a host. */
function assertNoHost(url: URL): void {
  if (url.host !== '') {
    throw new Error(
      `"${url.protocol}//${url.host}${url.pathname}" names a host, not a path: ` +
        `write an absolute path after three slashes, as in ${url.protocol}///abs/path`
    )
  }
}

function socketPath(transport: Transport, url: URL): string {
  if (transport !== 'npipe') {
    assertNoHost(url)

    return toFsPath(url.pathname)
  }

  const name = decodeURIComponent(`${url.host}${url.pathname}`)
    .replace(/^\.\//, '')
    .replace(/^pipe\//, '')

  return `\\\\.\\pipe\\${name.replaceAll('/', '\\')}`
}
