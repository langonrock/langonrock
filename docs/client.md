# langonrock-client

The fetch-only client for [langonrock](https://github.com/langonrock/langonrock),
a document database for what your agents know. It has no dependencies and runs on
Node, Deno, Electron, Tauri, Bun and in the browser.

It needs a running server. See [running a server](https://langonrock.com/docs/guides/running-a-server).

```ts
import { connect } from 'langonrock-client'

const knowledge = connect('langonrock://:token@localhost:7777/acme')

const hits = await knowledge.search('order grain', { k: 5 })
const before = await knowledge.readSource('sales', 'tables/orders.md')

await knowledge.writeSource('sales', 'tables/orders.md', edited, before?.hash)
await knowledge.close()
```

`connect()` reads `LANGONROCK_URL` when you pass no argument. Every failure is a
`LangonrockError` with a stable `code`, for example `CONFLICT` or `TIMEOUT`.

The `langonrock` package exports the same client as `langonrock/client`. Use that
one if you also need the embedded database, which requires Bun.

[Library documentation](https://langonrock.com/docs/guides/library)
