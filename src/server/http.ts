import { readHead } from '../db/head.ts'
import { createReadCache, withReader } from '../db/readcache.ts'
import { searchTenant } from '../search/tenant.ts'
import { assertTenantId, currentFile } from '../store/paths.ts'
import { databaseResponse } from './dbmsroutes.ts'
import { databaseBundle, databaseSource } from './dbsources.ts'
import { HttpError, errorResponse } from './errors.ts'
import { claimSocket } from './lifecycle.ts'
import { bundlesResponse, sourceResponse } from './sourceroutes.ts'

import type { SearchCache } from '../search/cache.ts'
import type { ReadCache } from '../db/readcache.ts'
import type { SearchOptions, TenantIndex } from '../search/tenant.ts'
import type { GetOptions } from '../types.ts'
import type { TenantReader } from '../store/reader.ts'
import type { PutResult } from '../store/contracts.ts'
import type { SocketClaim } from './lifecycle.ts'
import type { Grant } from './tokens.ts'

export type LangonrockServer = ReturnType<typeof Bun.serve>

const READ_VERBS = new Set(['manifest', 'get', 'snapshot', 'search'])

const WRITE_VERBS = new Set([
  'source',
  'bundles',
  'sync',
  'history',
  'transact',
  'restore'
])

const VERBS = new Set([...READ_VERBS, ...WRITE_VERBS])

const DEFAULT_HOSTNAME = '127.0.0.1'

const DEFAULT_PORT = 7777

const IDLE_TIMEOUT_S = 120

/** Addresses no other machine can reach, so a token on them stays local. */
const LOOPBACK = new Set([DEFAULT_HOSTNAME, '::1', 'localhost'])

interface Resolved {
  reader: TenantReader
  index: () => Promise<TenantIndex>
}

/** PEM contents, not paths, so this module never touches the filesystem. */
export interface Tls {
  cert: string
  key: string
}

export interface ServeOptions {
  root: string
  tokens?: Map<string, Grant>
  /** Enables native writes for tenants granted write access. Defaults to false. */
  writable?: boolean
  /**
   * Legacy source lookup and optional native write authorization. Native writes
   * enabled by `writable` do not require a source folder. `create` is passed only
   * after request validation and token authorization.
   */
  sourceDir?: (
    tenant: string,
    create: boolean
  ) => Promise<string | undefined> | string | undefined
  /** Recompiles legacy sources after edits. Native writes commit directly. */
  sync?: (tenant: string) => Promise<PutResult>
  /**
   * Share the search cache with the caller, so a watcher can rebuild an index
   * right after a sync instead of leaving the cost on the first search.
   */
  indexes?: SearchCache
  /** Shared with warm-up callers; stopping the server closes this cache. */
  readers?: ReadCache
  unix?: string
  hostname?: string
  port?: number
  /** Absent serves plain HTTP, which is only allowed on loopback. */
  tls?: Tls
}

interface Route {
  tenant?: string
  verb: string
  bundle?: string
  path?: string
}

function toRoute(parts: string[], tenant?: string): Route | undefined {
  const [verb, ...rest] = parts

  if (verb === undefined || !VERBS.has(verb)) {
    return undefined
  }

  const route: Route = tenant === undefined ? { verb } : { tenant, verb }

  if (verb !== 'source' && verb !== 'bundles') {
    return rest.length === 0 ? route : undefined
  }

  const [bundle, ...segments] = rest

  if (bundle !== undefined) {
    route.bundle = bundle
  }

  if (segments.length > 0) {
    route.path = segments.join('/')
  }

  return route
}

function decodeSegment(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    throw new HttpError(400, 'the path has a malformed percent escape')
  }
}

function route(pathname: string): Route | undefined {
  const parts = pathname
    .split('/')
    .filter(part => part !== '')
    .map(decodeSegment)

  if (parts[0] !== 'v1') {
    return undefined
  }

  const rest = parts.slice(1)

  return VERBS.has(rest[0] ?? '')
    ? toRoute(rest)
    : toRoute(rest.slice(1), rest[0])
}

/**
 * A load balancer has no token and still gets an answer. A caller that sends a
 * token learns whether it is valid, before it depends on a tenant.
 */
function healthResponse(
  request: Request,
  tokens: Map<string, Grant>
): Response {
  if (
    tokens.size > 0 &&
    request.headers.has('authorization') &&
    !tokens.has(bearer(request))
  ) {
    throw new HttpError(401, 'invalid bearer token')
  }

  return Response.json({ status: 'ok' })
}

function bearer(request: Request): string {
  const header = request.headers.get('authorization') ?? ''

  return header.startsWith('Bearer ') ? header.slice(7) : ''
}

interface Access {
  tenant: string
  write: boolean
}

/**
 * The token decides the tenant. A tenant in the path is only ever a convenience
 * that must agree with the token, never a way to reach another tenant's data.
 *
 * With no tokens the server is on a unix socket, where file permissions already
 * decide who may connect, so that caller may write. Over TCP a write needs a
 * token that says so.
 */
function resolveAccess(
  request: Request,
  pathTenant: string | undefined,
  tokens: Map<string, Grant>
): Access {
  if (tokens.size === 0) {
    if (pathTenant === undefined) {
      throw new HttpError(401, 'tenant required in path when no tokens exist')
    }

    return { tenant: assertTenantId(pathTenant), write: true }
  }

  const grant = tokens.get(bearer(request))

  if (grant === undefined) {
    throw new HttpError(401, 'invalid or missing bearer token')
  }

  if (pathTenant !== undefined && pathTenant !== grant.tenant) {
    throw new HttpError(403, 'token does not grant access to that tenant')
  }

  return { tenant: grant.tenant, write: grant.write }
}

function manifestResponse(
  request: Request,
  reader: TenantReader
): Promise<Response> | Response {
  const bundle = new URL(request.url).searchParams.get('bundle') ?? undefined
  const etag = `"${reader.snapshot}${bundle === undefined ? '' : `:${bundle}`}"`

  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers: { etag } })
  }

  return reader.manifest(bundle).then(
    body =>
      new Response(body, {
        headers: { etag, 'content-type': 'text/tab-separated-values' }
      })
  )
}

interface GetPayload {
  ids?: unknown
  section?: unknown
  offset?: unknown
  limit?: unknown
  find?: unknown
}

async function getResponse(
  request: Request,
  reader: TenantReader
): Promise<Response> {
  const payload = (await request.json().catch(() => ({}))) as GetPayload

  if (!Array.isArray(payload.ids)) {
    throw new HttpError(
      400,
      'body must be {"ids": [...], "section"?, "offset"?, "limit"?, "find"?}'
    )
  }

  const ids = payload.ids.filter((id): id is string => typeof id === 'string')
  const options: GetOptions = {}

  if (typeof payload.section === 'string') {
    options.section = payload.section
  }

  if (typeof payload.offset === 'number') {
    options.offset = payload.offset
  }

  if (typeof payload.limit === 'number') {
    options.limit = payload.limit
  }

  if (typeof payload.find === 'string') {
    options.find = payload.find
  }

  const found = await reader.get(ids, options)

  return Response.json(Object.fromEntries(found))
}

interface SearchPayload {
  q?: unknown
  k?: unknown
  expand?: unknown
  bundle?: unknown
}

async function searchResponse(
  request: Request,
  resolved: Resolved
): Promise<Response> {
  const payload = (await request.json().catch(() => ({}))) as SearchPayload

  if (typeof payload.q !== 'string' || payload.q === '') {
    throw new HttpError(400, 'body must be {"q": "...", "k"?: n}')
  }

  const options: SearchOptions = {}

  if (typeof payload.k === 'number') {
    options.k = payload.k
  }

  if (typeof payload.expand === 'boolean') {
    options.expand = payload.expand
  }

  if (typeof payload.bundle === 'string') {
    options.bundle = payload.bundle
  }

  const body = await searchTenant(
    await resolved.index(),
    payload.q,
    options,
    ids => resolved.reader.get(ids)
  )

  return new Response(body, {
    headers: { 'content-type': 'text/tab-separated-values' }
  })
}

async function dispatch(
  request: Request,
  verb: string,
  resolved: Resolved
): Promise<Response> {
  if (verb === 'snapshot') {
    return Response.json({
      snapshot: resolved.reader.snapshot,
      concepts: resolved.reader.ids.length
    })
  }

  if (verb === 'manifest') {
    return manifestResponse(request, resolved.reader)
  }

  if (request.method !== 'POST') {
    throw new HttpError(405, `${verb} requires POST`)
  }

  return verb === 'search'
    ? searchResponse(request, resolved)
    : getResponse(request, resolved.reader)
}

/**
 * A rejection that never read the body — a bad precondition, a token without
 * write scope, a path that would escape the bundle — leaves those bytes on the
 * socket, where the next request over that keep-alive connection reads them as
 * its own headers and hangs instead of being told what went wrong.
 */
async function toResponse(request: Request, cause: unknown): Promise<Response> {
  if (!request.bodyUsed) {
    await request.body?.cancel().catch(() => undefined)
  }

  return errorResponse(
    cause,
    `${request.method} ${URL.parse(request.url)?.pathname ?? 'malformed url'}`
  )
}

/**
 * A tenant is created only by a caller already scoped to it, so bootstrapping
 * reaches nothing that caller could not already write. Everything else asks
 * with `create` false: listing, reading or deleting a tenant that does not
 * exist is a mistake worth reporting, not a reason to conjure an empty
 * directory.
 */
function sourceDirFor(
  access: Access,
  options: ServeOptions
): (create: boolean) => Promise<string> {
  return async create => {
    const dir = await options.sourceDir?.(access.tenant, create)

    if (dir === undefined) {
      throw new HttpError(
        409,
        `tenant "${access.tenant}" has no source directory: create one by writing a concept, or add it to sources.json`
      )
    }

    return dir
  }
}

/**
 * Write routes never touch the reader. A tenant whose first concept is being
 * created has no snapshot yet, and opening one would fail before the write ever
 * happened.
 */
async function dispatchWrite(
  request: Request,
  matched: Route,
  access: Access,
  options: ServeOptions
): Promise<Response> {
  const target = { root: options.root, tenant: access.tenant }
  const native =
    (await readHead(target)) !== undefined ||
    !(await Bun.file(currentFile(target.root, target.tenant)).exists())

  if (native || ['history', 'transact', 'restore'].includes(matched.verb)) {
    return dispatchDatabase(request, matched, access, options)
  }

  const dir = sourceDirFor(access, options)

  if (matched.verb === 'sync') {
    // A tenant with no source directory has nothing to recompile, and saying so
    // is more useful than whatever the recompile itself would fail with.
    await dir(false)

    if (options.sync === undefined) {
      throw new HttpError(409, 'this server cannot recompile on request')
    }

    const result = await options.sync(access.tenant)

    return Response.json({
      snapshot: result.snapshot,
      concepts: result.concepts,
      bundles: result.bundles,
      diagnostics: result.diagnostics
    })
  }

  const context = {
    dir,
    write: access.write,
    bundle: matched.bundle,
    path: matched.path
  }

  return matched.verb === 'bundles'
    ? bundlesResponse(request, context)
    : sourceResponse(request, context)
}

async function dispatchDatabase(
  request: Request,
  matched: Route,
  access: Access,
  options: ServeOptions
): Promise<Response> {
  const context = {
    target: { root: options.root, tenant: access.tenant },
    write: access.write,
    authorize: async (create: boolean) => {
      if (options.writable !== true) {
        await sourceDirFor(access, options)(create)
      }
    },
    ...(matched.bundle === undefined ? {} : { bundle: matched.bundle }),
    ...(matched.path === undefined ? {} : { path: matched.path })
  }

  if (matched.verb === 'source') {
    return databaseSource(request, context)
  }

  return matched.verb === 'bundles'
    ? databaseBundle(request, context)
    : databaseResponse(request, matched.verb, context)
}

/**
 * Read from `unix` rather than from `port` and `hostname`: with all three
 * absent this still binds TCP on the defaults, and deciding from the ones that
 * happen to be set left that case unguarded.
 */
function listensOnTcp(options: ServeOptions): boolean {
  return options.unix === undefined
}

/**
 * A unix socket is guarded by file permissions, so it is the only transport
 * allowed to run unauthenticated. Over TCP a token is the only thing standing
 * between a caller and someone else's knowledge, and it is only as private as
 * the connection carrying it. Loopback keeps it on the machine and a proxy
 * terminating tls in front binds loopback too, so both stay allowed. Any other
 * address in cleartext puts the token on the wire for whoever is in the path.
 */
function assertSafeToBind(
  options: ServeOptions,
  tokens: Map<string, Grant>
): void {
  if (!listensOnTcp(options)) {
    return
  }

  if (tokens.size === 0) {
    throw new Error(
      'refusing to listen on TCP without tokens: pass tokens or use a unix socket'
    )
  }

  const hostname = options.hostname ?? DEFAULT_HOSTNAME

  if (options.tls === undefined && !LOOPBACK.has(hostname)) {
    throw new Error(
      `refusing to serve ${hostname} without tls: every request would carry ` +
        'its token in cleartext. Pass tls, or bind 127.0.0.1 and terminate ' +
        'tls in a proxy in front'
    )
  }
}

function listenerFor(options: ServeOptions): Record<string, unknown> {
  if (!listensOnTcp(options)) {
    return { unix: options.unix }
  }

  const listener: Record<string, unknown> = {
    hostname: options.hostname ?? DEFAULT_HOSTNAME,
    port: options.port ?? DEFAULT_PORT
  }

  if (options.tls !== undefined) {
    listener.tls = options.tls
  }

  return listener
}

function listen(
  claim: SocketClaim | undefined,
  options: Parameters<typeof Bun.serve>[0]
): LangonrockServer {
  try {
    const server = Bun.serve(options)

    claim?.bound()

    return server
  } catch (cause) {
    claim?.release()

    throw claim === undefined ? cause : claim.refusal(cause)
  }
}

export function serve(options: ServeOptions): LangonrockServer {
  const tokens = options.tokens ?? new Map<string, Grant>()

  assertSafeToBind(options, tokens)

  const cache = options.readers ?? createReadCache(options.root)
  const claim =
    options.unix === undefined ? undefined : claimSocket(options.unix)

  const server = listen(claim, {
    ...listenerFor(options),
    // Outside production Bun answers a crash with source code and paths.
    development: false,
    // A backstop against something absurd, not the concept limit. The route
    // reads the body and answers 413 itself, which keeps the status and the
    // message the same everywhere and leaves nothing unread on the socket.
    maxRequestBodySize: 17 * 1024 * 1024,
    // Writes to one tenant wait their turn. Bun cuts a silent connection after
    // ten seconds by default, which would hide a commit that then succeeds.
    idleTimeout: IDLE_TIMEOUT_S,
    fetch: async request => {
      try {
        const pathname = URL.parse(request.url)?.pathname

        if (pathname === undefined) {
          throw new HttpError(400, 'the request url or host is malformed')
        }

        if (pathname === '/healthz') {
          return healthResponse(request, tokens)
        }

        const matched = route(pathname)

        if (matched === undefined) {
          throw new HttpError(404, 'no such route')
        }

        const access = resolveAccess(request, matched.tenant, tokens)

        if (WRITE_VERBS.has(matched.verb)) {
          return await dispatchWrite(request, matched, access, options)
        }

        return await withReader(cache, access.tenant, lease =>
          dispatch(request, matched.verb, {
            reader: lease.reader,
            index: async () => {
              const shared = await options.indexes?.(access.tenant)

              return shared?.snapshot === lease.reader.snapshot
                ? shared
                : lease.index()
            }
          })
        )
      } catch (cause) {
        return await toResponse(request, cause)
      }
    }
  })

  const stop = server.stop.bind(server)

  server.stop = async close => {
    if (close === true) {
      cache.close()
    }

    await stop(close)
    cache.close()
    claim?.release()
  }

  return server
}
