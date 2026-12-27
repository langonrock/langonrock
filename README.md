# langonrock

[![ci](https://github.com/langonrock/langonrock/actions/workflows/ci.yml/badge.svg)](https://github.com/langonrock/langonrock/actions/workflows/ci.yml)
![license](https://img.shields.io/badge/license-MIT-blue.svg)
![runtime](https://img.shields.io/badge/bun-%E2%89%A5%201.4.2-black.svg)

**A document database for what your agents know.** It stores Markdown with atomic commits, history and restore, and compiles every commit into a read model that costs an agent few tokens and few round trips.

There is no embedding model, no vector index, no SQL and no external database. One binary has everything.

**[Documentation](https://langonrock.com/docs)** · [Quickstart](https://langonrock.com/docs/getting-started/quickstart) · [Example](examples/team-knowledge) · [Benchmarks](https://langonrock.com/docs/architecture/benchmarks) · [Changelog](CHANGELOG.md)

## Why

A folder of Markdown is easy to write and expensive for an agent to read. The agent opens one file at a time, and each file costs a model turn. langonrock gives the agent a manifest, one row for each document with its summary and links. The agent picks what it needs from the rows, then gets all of it in one call.

Both columns answer the same twenty questions over the same 500 documents. The first follows the reference pattern of [Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog), a convention for Markdown with YAML frontmatter:

|                                         | OKF navigator | langonrock |
| --------------------------------------- | ------------: | ---------: |
| Tokens billed for a 20-question session |       116,357 | **64,355** |
| Tool calls                              |            30 |     **17** |
| Tokens for one concept read             |           594 |    **213** |

**The saving depends on your documents.** That corpus is a generated warehouse catalogue. On a set of RFCs the saving is 98 percent. On four novels it is 69 percent, and almost all of it comes from `find`, which returns a passage instead of a chapter. Without `find`, the novels save 2 percent. Token counts are estimates, characters divided by four. The [full record](docs/benchmarks/read-model.md) includes the cases where langonrock loses.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/langonrock/langonrock/main/install.sh | sh
```

The script covers macOS and Linux, on x64 and arm64. On Windows, download the `.exe` from the [releases page](https://github.com/langonrock/langonrock/releases). To build from source, see [Development](#development).

## Quickstart

Each folder inside the one that you import is a _bundle_. Each Markdown file is a document. Frontmatter is optional.

```sh
mkdir -p knowledge/sales
cat > knowledge/sales/orders.md <<'EOF'
---
type: Table
title: Orders
description: One row per completed customer order.
grain: order_id
---

# Schema

`order_id` is the primary key. `total` is in US dollars, after discounts.
EOF

export LANGONROCK_URL="okf://$PWD/data?tenant=acme"
langonrock import knowledge --data ./data --tenant acme
langonrock query manifest
```

```
# tenant: acme
# bundles: sales
id	bundle	kind	status	grain	summary	links
orders	sales	table	-	order_id	One row per completed customer order.	-
```

Read one section, write a document, and search for it:

```sh
langonrock query get orders --section schema

echo '# Refunds

A refund keeps the original order row.' | langonrock query write sales refunds.md --create

langonrock query search "original order"
```

Each write is a commit, and the next search already sees it. To undo it, restore the first revision. This uses [jq](https://jqlang.org):

```sh
FIRST=$(langonrock query history | jq -r '.revisions[-1].revision')
CURRENT=$(langonrock query history | jq -r '.revisions[0].revision')
langonrock query restore "$FIRST" --expected-revision "$CURRENT"
```

A restore is a new commit, so nothing disappears from the history. For a larger folder and a script to run, see the [example](examples/team-knowledge).

## Use it from an agent

```sh
claude mcp add langonrock -- langonrock mcp "okf:///abs/path/to/data?tenant=acme"
```

The path must be absolute, because the client starts the process in a folder of its own. Any MCP client that speaks stdio works in the same way.

The agent gets six tools: `manifest`, `search`, `get`, `snapshot`, `write` and `delete`. To replace a document, a write names the hash of the version that it read. Two agents therefore cannot overwrite each other without an error. Add `--database-tools` for `transact`, `history` and `restore`. See the [MCP guide](https://langonrock.com/docs/guides/mcp).

> [!TIP]
> The six tool definitions cost about 1,741 tokens in every session. If your agent needs this knowledge only sometimes, skip MCP. Tell it in its instructions that the `langonrock query` command exists.

## Connect

One connection string selects how you reach the data. The commands and the API stay the same.

| Connection string                      | Reaches                                         |
| -------------------------------------- | ----------------------------------------------- |
| `okf:///var/data?tenant=acme`          | A directory on this machine                     |
| `okf+unix:///tmp/okf.sock?tenant=acme` | A local daemon that keeps its indexes in memory |
| `langonrock://:TOKEN@host:7777/acme`   | A server, always with TLS outside this machine  |

Set `LANGONROCK_URL` and you can omit the string from `query`, `ping`, `mcp` and the library. It also keeps the token out of your shell history.

```sh
langonrock token --data ./data --tenant acme --write
langonrock serve --data ./data --port 7777
```

`token` prints a new token and records it in `data/tokens.json`, which the server reads when it starts. TCP always needs a token, and any address outside this machine also needs a TLS certificate. See [running a server](https://langonrock.com/docs/guides/running-a-server) and [tokens and TLS](https://langonrock.com/docs/guides/security).

### From code

`langonrock/client` runs on Node, Deno, Electron, the browser and Bun. It uses only `fetch`:

```ts
import { connect } from 'langonrock/client'

const knowledge = connect('langonrock://:TOKEN@localhost:7777/acme')

console.log(await knowledge.search('completed order'))

const orders = await knowledge.readSource('sales', 'orders.md')

if (orders !== undefined) {
  const edited = `${orders.content}\nReviewed.\n`

  await knowledge.writeSource('sales', 'orders.md', edited, orders.hash)
}
```

The package is not on a registry yet. In a source checkout, `bun pm pack` builds a tarball that you can install. On Bun, `open()` from `langonrock` also opens a directory without a server. See the [library guide](https://langonrock.com/docs/guides/library), the [HTTP API](https://langonrock.com/docs/guides/http-api) and [agent frameworks](https://langonrock.com/docs/guides/frameworks).

## Where it stops

- **One machine.** There is no replication, and network filesystems are not supported.
- **No query language.** The interface is a fixed set of operations, not SQL.
- **Search matches words, not meaning.** It uses BM25 and one hop over the links between documents.
- **A commit writes a complete snapshot.** Its cost and its disk use grow with the tenant. Put related edits in one transaction, and let `langonrock gc` remove old revisions.
- **Crash-tested, not power-tested.** The tests kill processes. They do not cut power.

## Learn more

| Topic                                 | Page                                                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Bundles, concepts and revisions       | [Concepts](https://langonrock.com/docs/getting-started/concepts)                                                           |
| Every command and flag                | [CLI](https://langonrock.com/docs/guides/cli)                                                                              |
| Batches, conflicts, history, restore  | [Transactions](https://langonrock.com/docs/database/transactions), [History](https://langonrock.com/docs/database/history) |
| Folders that stay in sync, and export | [Import, watch and export](https://langonrock.com/docs/database/folders)                                                   |
| Editors over the network              | [Editing](https://langonrock.com/docs/guides/editing)                                                                      |
| Thousands of documents                | [Large tenants](https://langonrock.com/docs/guides/large-tenants)                                                          |
| Files on disk, locks and recovery     | [Storage](https://langonrock.com/docs/architecture/storage), [Durability](https://langonrock.com/docs/database/durability) |
| Collection, backup and repair         | [Maintenance](https://langonrock.com/docs/database/maintenance), [database reference](docs/dbms.md)                        |
| Measurements                          | [Read model](docs/benchmarks/read-model.md), [engine](docs/benchmarks/dbms.md)                                             |

## Development

You need [Bun](https://bun.com) 1.4.2 or newer and a C compiler. On Windows, use an MSVC developer environment.

```sh
bun install
bun run build:native
bun src/cli.ts --help
bun run test
```

`bun run build` makes the standalone binary. The pre-push hook runs every static check and the test suite, as CI does on Linux, macOS and Windows. Read [AGENTS.md](AGENTS.md) before you change code.

## License

[MIT](LICENSE)
