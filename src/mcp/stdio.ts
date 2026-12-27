import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { RequestId } from '@modelcontextprotocol/sdk/types.js'
import type { Readable } from 'node:stream'

const ANSWER_MS = 5000

/**
 * The SDK transport ignores the end of its input, so a server would outlive the
 * client that started it. This resolves when the input ends, after the requests
 * already received have their answers or `answerMs` runs out. It also resolves
 * when the transport closes itself, because its input never ends after that.
 *
 * Call it before the server connects. The server keeps handlers that it finds,
 * and input from a file can arrive while the connection is still being made.
 */
export function untilInputEnds(
  transport: Transport,
  input: Readable,
  answerMs = ANSWER_MS
): Promise<void> {
  const unanswered = new Set<RequestId>()
  const send = transport.send.bind(transport)
  let answered = (): void => undefined

  transport.onmessage = message => {
    if ('method' in message && 'id' in message) {
      unanswered.add(message.id)
    }
  }

  transport.send = async (message, options) => {
    await send(message, options)

    if (!('method' in message) && message.id !== undefined) {
      unanswered.delete(message.id)
      answered()
    }
  }

  return new Promise(resolve => {
    transport.onclose = resolve

    input.once('end', () => {
      const timer = setTimeout(resolve, answerMs)

      answered = () => {
        if (unanswered.size === 0) {
          clearTimeout(timer)
          resolve()
        }
      }

      answered()
    })
  })
}
