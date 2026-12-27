import { open } from '../client/connection.ts'
import { redactDsn, resolveDsn } from '../client/dsn.ts'

const SCHEME = /^[a-z][a-z+]*:/i

/**
 * Commands take the connection string as their first argument or, when that
 * argument is not one, from the environment. A token in the environment stays
 * out of the shell history and the process list.
 */
export function withDsn(positionals: string[]): string[] {
  const [command = '', ...rest] = positionals

  return SCHEME.test(rest[0] ?? '')
    ? positionals
    : [command, resolveDsn(), ...rest]
}

export async function pingCommand(positionals: string[]): Promise<number> {
  const dsn = resolveDsn(positionals[1])
  const connection = open(dsn)
  const started = performance.now()

  try {
    await connection.ping()
    await Bun.write(
      Bun.stdout,
      `${redactDsn(dsn)} accepts connections ` +
        `(${(performance.now() - started).toFixed(1)} ms)\n`
    )

    return 0
  } finally {
    await connection.close()
  }
}
