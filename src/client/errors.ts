interface Details {
  status?: number | undefined
  revision?: string | undefined
  cause?: unknown
}

/**
 * The one error a remote call rejects with. `code` is stable and matches what
 * the embedded engine reports, so a caller branches on it for either transport.
 */
export class LangonrockError extends Error {
  readonly status?: number

  readonly revision?: string

  constructor(
    readonly code: string,
    message: string,
    details: Details = {}
  ) {
    super(message, { cause: details.cause })
    this.name = 'LangonrockError'

    if (details.status !== undefined) {
      this.status = details.status
    }

    if (details.revision !== undefined) {
      this.revision = details.revision
    }
  }
}

interface ErrorBody {
  code?: unknown
  message?: unknown
  revision?: unknown
}

function parse(body: string): ErrorBody {
  try {
    const value = JSON.parse(body) as unknown

    return typeof value === 'object' && value !== null ? value : {}
  } catch {
    return {}
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

export async function assertOk(response: Response): Promise<Response> {
  if (response.ok) {
    return response
  }

  const body = (await response.text()).trim()
  const details = parse(body)

  throw new LangonrockError(
    text(details.code) ?? 'INTERNAL',
    `langonrock server returned ${response.status}: ${text(details.message) ?? body}`,
    { status: response.status, revision: text(details.revision) }
  )
}
