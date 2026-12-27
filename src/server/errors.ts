import { IndeterminateCommitError } from '../db/errors.ts'

const CODES: Record<number, string> = {
  400: 'INVALID_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'NOT_WRITABLE',
  412: 'CONFLICT',
  413: 'TOO_LARGE',
  428: 'PRECONDITION_REQUIRED'
}

const STATUSES = new Map<unknown, number>([
  ['INVALID_REQUEST', 400],
  ['NOT_FOUND', 404],
  ['CONFLICT', 409],
  ['LEGACY_TENANT', 409],
  ['NO_DATABASE', 409],
  ['BUSY', 503],
  ['INDETERMINATE_COMMIT', 503]
])

export class HttpError extends Error {
  readonly code: string

  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.code = CODES[status] ?? 'INTERNAL'
  }
}

function statusOf(cause: Error): number | undefined {
  return cause instanceof HttpError
    ? cause.status
    : STATUSES.get((cause as { code?: unknown }).code)
}

/**
 * Only errors written for a caller cross the wire. Anything else can name a
 * path on this host, so the caller learns that it failed and the log says why.
 */
export function errorResponse(cause: unknown, context: string): Response {
  const status = cause instanceof Error ? statusOf(cause) : undefined

  if (!(cause instanceof Error) || status === undefined) {
    console.error(`error: ${context}:`, cause)

    return Response.json(
      { code: 'INTERNAL', message: 'internal error, see the server log' },
      { status: 500 }
    )
  }

  return Response.json(
    {
      code: (cause as Error & { code: string }).code,
      message: cause.message,
      ...(cause instanceof IndeterminateCommitError
        ? { revision: cause.revision }
        : {})
    },
    { status }
  )
}
