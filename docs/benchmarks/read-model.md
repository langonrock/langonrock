# Read model and serving layer benchmarks

The tables below measure the read model and the serving layer. They were rerun on 2026-10-01 with Bun 1.4.2 on an Apple M1 Pro, and every timing is the median of three runs. Token counts do not vary between runs.

A second run on 2026-12-30 used version 0.3.1 with the date fix described below, the same Bun version and the same processor. Every token count and every retrieval score is the same. The timings move in both directions, as they do between two runs of the same code. The tables keep the first run.

Only the two edit rows at 5,000 concepts changed clearly. A sync after one edit takes 132 ms, not 167, and an edit is visible after 129 ms, not 172. The code of the first run now takes 124 and 127 ms, so the machine changed, not the code.

The native engine's comparison against the pre-conversion commit lives in the [DBMS performance report](dbms.md), with its [measurement protocol](../../bench/dbms/README.md) and [verification record](../../walkthrough.md). On Bun 1.3.12, thirty pairs per size left 109 metrics passing and five inconclusive. A ten-pair [capture on Bun 1.4.2](../../bench/results/dbms/bun-1.4.2.md) fails open latency at 500 and 5,000 concepts, 34 to 68 percent above the baseline. Both sides open faster on 1.4.2 than on 1.3.12, but the baseline gained more. Performance acceptance is still open. Every capture ran on macOS.

A [second capture on Bun 1.4.2](../../bench/results/dbms/bun-1.4.2-2026-12-30.md), from 2026-12-30, fails open latency at the same sizes, 41 to 115 percent above the baseline. It also fails import latency at 500 concepts, where the median is 30 percent above. The engine of the first capture now fails import by the same margin. The baseline became faster on this machine, and the engine did not.

The reference corpus is generated to match the shape of Google's OKF samples. Each concept has v0.2 frontmatter, prose written for people, `# Schema` and `# Joins` headings and links to other concepts, at about 2 KB. Twenty fixed questions have a stated ground truth, and the bench charges both paths for delivering the same concepts. The baseline is the OKF reference consumption pattern, which reads `index.md`, reads a concept and follows its links. It runs the same BM25 this project uses over the raw Markdown, and it navigates perfectly, never taking a wrong turn.

Run `bun bench/run.ts [profile] [bundles] [concepts per bundle]` to reproduce these. It prints one JSON line. `1 500` gives the token tables, `10 500` and `40 500` the scale rows, and a profile name [the other document shapes](#document-shape).

The generated concepts expire in 2099, so the date of a run does not change its result. In version 0.3.1 and earlier, they expired on 2026-12-01. If you run one of those versions after that date, a session costs 65,221 tokens, not 64,355. The [cost of expired concepts](#expired-concepts) gives the reason.

## Tokens, 500 concepts in one bundle

A session is twenty questions in one conversation. Content read once stays in context and costs the cache rate on every later call. Both paths pay under that same model.

| Path                               | Billed tokens |  Calls |
| ---------------------------------- | ------------: | -----: |
| OKF index navigator                |       116,357 |     30 |
| langonrock, manifest in the prompt |    **64,355** | **17** |
| langonrock, search first           |        56,928 |     36 |

The store has two strategies and the benchmark bills both. Keeping the manifest in the cached prefix costs the fewest round trips, which is what this project optimises for. Ranking first and fetching what ranked never reads the manifest at all. That is cheaper in tokens here and much cheaper on a large tenant, at one extra turn per question. [Document shape](#document-shape) has the crossover.

| What a read costs                    |  Tokens |
| ------------------------------------ | ------: |
| OKF `read_concept`, the whole file   |     594 |
| `get(id)`, frontmatter compiled away |     445 |
| `get(id, "schema")`                  | **213** |
| One search result, eight rows        |     731 |

| What can go in the prompt |  Tokens |
| ------------------------- | ------: |
| The bundle in full        | 264,744 |
| `index.md`                |  16,575 |
| `manifest.tsv`            |  20,549 |

> [!NOTE]
> The manifest is **larger** than a well-kept `index.md` here. The saving comes from batching and section addressing, not from density.

## Scale

| Concepts         |     500 |   5,000 |  20,000 |
| ---------------- | ------: | ------: | ------: |
| Whole manifest   |  20,549 | 205,851 | 835,922 |
| One bundle slice |  20,549 |  20,419 |  20,486 |
| Snapshot on disk | 0.56 MB |  5.6 MB | 22.6 MB |

## Latency, median milliseconds

| Operation                    |  500 | 5,000 | 20,000 |
| ---------------------------- | ---: | ----: | -----: |
| Compile and write a snapshot |   42 |   226 |    725 |
| Open a snapshot, cold        | 0.86 |  4.26 |   18.9 |
| Read the whole manifest      | 0.03 |  0.11 |   0.44 |
| Batched `get` of 3 sections  | 0.04 |  0.04 |   0.05 |
| Build the BM25 index         |   19 |   152 |    578 |
| BM25 query, with `pos`       | 0.22 |  0.55 |   1.65 |

`get` is flat. A batched fetch of three sections costs the same 0.04 ms on twenty thousand concepts as on five hundred. Compiling, indexing, search and the whole-manifest read grow with the corpus. None of it is where the time goes. One saved model round trip is worth about a second, three to four orders of magnitude more than any read in this table.

### Expired concepts

The table above has no expired concepts. After its `stale_after` date, a concept without an explicit status shows `stale` in the manifest. The snapshot does not change, so the reader writes this status again on each read. This table shows the cost when every concept is past its date.

| Whole manifest       |     500 |   5,000 |  20,000 |
| -------------------- | ------: | ------: | ------: |
| Read, none expired   | 0.03 ms | 0.11 ms | 0.44 ms |
| Read, all expired    | 0.21 ms | 1.95 ms |  8.8 ms |
| Tokens, none expired |  20,549 | 205,851 | 835,922 |
| Tokens, all expired  |  20,882 | 209,125 | 849,134 |

### Memory

Memory is not in the latency table. The store keeps one BM25 index in memory per snapshot. It takes 1.1 MB of heap at 500 concepts, 8.1 MB at 5,000 and 32 MB at 20,000. In the DBMS bench, a fresh process that opens 20,000 concepts, builds the index and searches peaks at 0.36 GB resident. The index build streams the bodies off a single read of the snapshot's blob region, and `serve` rebuilds the index right after each sync, so the first search after a save does not pay for it.

## Retrieval accuracy

Whether the concept that answers the question is in the top eight, over the same twenty questions on 500 concepts.

| Retrieval                                  | Hit rate |      MRR |
| ------------------------------------------ | -------: | -------: |
| OKF BM25 over raw Markdown                 |      70% |     0.43 |
| langonrock BM25                            |      70% |     0.43 |
| langonrock BM25 plus the one-hop expansion |  **75%** | **0.44** |

The last row is what you get without configuring anything. Expansion is on unless a caller passes `expand: false`, which is what the middle row measures. The CLI and the MCP tools offer no way to turn it off.

Queries that describe a concept rather than name it land at 95% on both sides.

> [!IMPORTANT]
> Compiling does not cost ranking. The frontmatter the compiler strips repeats the concept id in its `resource` and `sources` URLs, which helps a ranker that reads raw files. The store makes up for it by indexing the concept's own names, its id and its frontmatter `title`, weighted above the other cells. It matches raw Markdown on mean reciprocal rank and beats it on hit rate with the expansion on.

> [!NOTE]
> Everything above this point comes from a synthetic corpus and a deliberately crude `chars / 4` token estimate. The retrieval table covers a single scale only, because the generator reuses descriptions across bundles, which makes description queries measure the corpus rather than the index. Treat all of this as an order of magnitude and measure your own bundles.

## Document shape

Everything above describes a warehouse catalogue. To find out what the store does to documents that are not reference tables, the same harness runs over four real public-domain corpora, converted to OKF concepts mechanically. Frontmatter holds `type` and `title`, headings are the document's own, and the converter adds no link, table or section the source does not already have.

| Profile             | What it is                                                     | Concepts |
| ------------------- | -------------------------------------------------------------- | -------: |
| `reference`         | Generated warehouse catalogue, the corpus used above           |      500 |
| `scripture`         | The King James Bible, one concept per chapter                  |    1,189 |
| `scripture-coarse`  | The same text, one concept per book, chapters as headings      |       66 |
| `book`              | Four novels, one concept per chapter                           |      102 |
| `book-coarse`       | The same text, one concept per novel, chapters as headings     |        4 |
| `handbook`          | Mrs Beeton's _Book of Household Management_, one per recipe    |    1,281 |
| `handbook-untitled` | The same recipes with no `title` field, the name left as an H1 |    1,281 |
| `spec`              | Twenty-eight IETF RFCs, one concept per document               |       28 |

Each profile gets twenty questions with ground truth stated the same way, and every path pays for delivering the same concepts. `manifest` is the manifest-in-the-prompt strategy, `search` is search-first, and `find` is search-first with the fetch replaced by a located window. The store's cost is the cheapest of the three. `find` only applies where the twenty questions quote the text, because a natural-language question has nothing to locate. `n/a` marks the other profiles.

| Profile            |    Corpus | `manifest.tsv` | OKF billed | `manifest` |   `search` |     `find` | Saving |
| ------------------ | --------: | -------------: | ---------: | ---------: | ---------: | ---------: | -----: |
| `spec`             |   767,143 |          1,176 |    756,168 | **13,995** |     52,862 |        n/a |    98% |
| `scripture-coarse` | 1,067,694 |          2,028 |  1,278,420 | **39,395** |     67,740 |     45,695 |    97% |
| `book-coarse`      |   343,265 |            113 |    338,296 |    122,236 |    186,850 | **37,736** |    89% |
| `handbook`         |   613,230 |         26,198 |    125,798 |     71,797 | **19,551** |        n/a |    84% |
| `book`             |   344,540 |          1,772 |    130,101 |    127,077 |    188,730 | **39,862** |    69% |
| `scripture`        | 1,076,465 |         38,283 |    159,174 |    148,029 |     75,625 | **53,801** |    66% |
| `reference`        |   264,744 |         20,549 |    116,357 |     64,355 | **56,928** |        n/a |    51% |

Round trips are left out of that table because they barely vary. The manifest strategy spends 16 to 21 calls, and search-first and `find` spend 35 to 40. Both buy tokens with one extra turn per question, and this project treats a turn as the expensive resource.

| Profile     | OKF `read_concept` | `get(id)` | `get(id, section)` | `get(id, find)` |
| ----------- | -----------------: | --------: | -----------------: | --------------: |
| `spec`      |             23,439 |    23,321 |            **388** |             n/a |
| `book`      |              3,261 |     3,244 |              3,244 |         **513** |
| `scripture` |                852 |       841 |                841 |         **476** |
| `reference` |                594 |       445 |            **213** |             n/a |
| `handbook`  |                292 |       279 |             **87** |             n/a |

The ordering follows how much structure the document already carries, not corpus size. Two things pay off.

- **Headings.** `get(id, section)` can only return a slice if the document names its slices. An RFC numbers every subsection, so a question about one costs 388 tokens instead of 23,439. A Bible chapter and a novel chapter have no headings, so a section read returns the whole chapter. `find` closes that gap. A located window costs 476 to 513 tokens where the whole document costs 841 to 3,244.
- **Links.** Batching saves a round trip only when the manifest knows which concepts belong together. Mrs Beeton's "No. 105" cross-references and the RFC citation graph both compile into the `links` column. The Bible and the novels have none, so the store spends exactly as many turns as the navigator.

When a corpus has neither, what is left is the frontmatter the compiler strips, and on real prose that is almost nothing. It is 17 tokens per chapter on the novels and 11 on the Bible, against the 149 a full OKF sample header costs.

### Locating instead of reading

Without `find`, the novels save 2 percent. They have no headings to address and no links to batch. `find` changes the unit of retrieval instead of the format. Search names the chapter, `get` with a literal phrase returns a window around the first occurrence plus the offset of every other one, and the chapter never enters the context. On these profiles the twenty questions are passages to locate.

| Profile            | OKF billed | Store, without `find` | Store, `find` windows | Saving |
| ------------------ | ---------: | --------------------: | --------------------: | -----: |
| `book`             |    130,101 |               127,077 |            **39,862** |    69% |
| `book-coarse`      |    338,296 |               122,236 |            **37,736** |    89% |
| `scripture`        |    159,174 |                75,625 |            **53,801** |    66% |
| `scripture-coarse` |  1,278,420 |            **39,395** |                45,695 |    97% |

All twenty questions located on every row. `scripture-coarse` is the loss. Its 66-row manifest, paid once and cached for the session, still beats paying for a search on every question, so `find` wins where the manifest or the documents are large, not everywhere. On the other rows the novels go from a 2 percent saving to 69, and the chapter-grain Bible drops from 148,029 tokens to 53,801 with nothing changed on disk.

Every `find` and `search` figure here includes the `pos` column described below, so the tables show its cost rather than a version without it.

Locating costs about what fetching does. A `find` sweeps the decompressed body with `indexOf`, and its median over the bench corpora is 0.03 to 0.3 ms. That is the same as `get` on the same document, and three to four orders of magnitude below the model turn it feeds.

`find` needs a quote, and `pos` removes that requirement. Every direct search hit ends in a `pos` column with the offset where the query's words cluster densest in the body, so the second hop can be `get(id, { offset: pos, limit: 2000 })` even when the question describes a passage instead of quoting it. The next table asks the same twenty questions as summaries rather than quotes, and compares capped document reads with `pos` windows.

| Profile            | Capped reads | `pos` windows | Window held the passage |
| ------------------ | -----------: | ------------: | ----------------------: |
| `scripture-coarse` |      220,967 |    **47,541** |                 20 / 20 |
| `spec`             |      155,996 |    **58,416** |                   5 / 7 |
| `book`             |      180,625 |   **125,911** |                  8 / 20 |
| `scripture`        |       76,173 |    **56,780** |                 19 / 20 |
| `book-coarse`      |   **33,115** |        38,336 |                 20 / 20 |

The bench checks the last column. A hit means the wanted concept's window contained the passage the question pointed at, which held in 113 of 135 locatable cases across the eight profiles. The `book` misses come from ranking, not from the window. Described queries reach the top eight only 40 percent of the time on prose without headings, and the window answered every question that ranking did place. `book-coarse` loses for the opposite reason. Four documents spread their capped reads over twenty questions at the cache rate, and twenty fresh windows cannot match that. The column itself costs six to sixteen tokens per search result.

Over MCP, `get` also caps a naive read. It returns at most 15,000 characters per concept by default, frames a partial slice as `@@ id [start..end of total]`, and continues it with `offset`. The library and the HTTP API stay unbounded by default, because their callers are programs rather than prompts. Here is the largest single concept of each corpus.

| Largest concept in     | Naive `get` | Through the MCP cap |
| ---------------------- | ----------: | ------------------: |
| `book-coarse`, a novel |     172,994 |           **3,758** |
| `spec`, RFC 9110       |     122,797 |           **3,758** |
| `handbook`             |      76,221 |           **3,759** |
| `book`, one chapter    |      11,406 |           **3,760** |

The most an MCP client pays for one concept is a constant, about 3,760 tokens, whatever the size of the document.

> [!IMPORTANT]
> On prose with no headings and no links, whole-document reads save about two percent, and `find` is what makes the store worth using there. Links still cannot be invented. On a corpus with no link graph the store spends exactly as many turns as the navigator.

### Which strategy, and when

You pay for the manifest once and spread it over the session, and you pay for a search on every question. That puts the crossover at a fixed ratio rather than a corpus size.

| Profile            | `manifest.tsv` | One search result | Ratio | Cheaper  |
| ------------------ | -------------: | ----------------: | ----: | -------- |
| `handbook`         |         26,198 |               259 |   101 | search   |
| `scripture`        |         38,283 |               434 |    88 | search   |
| `reference`        |         20,549 |               731 |    28 | search   |
| `book`             |          1,772 |               175 |    10 | manifest |
| `scripture-coarse` |          2,028 |               299 |     7 | manifest |
| `spec`             |          1,176 |               665 |     2 | manifest |

Over twenty questions the crossover lands near a ratio of twenty. Below it, keep the manifest in the prompt and pay for it once. Above it, never read the manifest and rank instead. The store makes that call itself. At startup the MCP server measures the manifest, estimates one search result from the manifest's own row lengths, and adds one sentence to the manifest tool's description. Past a ratio of twenty it says to prefer search, and below it to read the manifest whole. The rule classifies all eight bench profiles the way the measured sessions came out, and the same manifest always gets the same advice.

Questions that quote the text add a third strategy, search then locate, whose fetch is a flat window of about 500 tokens whatever the document size. It wins on three of the four quote-shaped profiles. On `scripture-coarse` the manifest stays ahead because it is small. For questions that do not quote, the ratio above still decides between manifest and search.

### Concept grain is a corpus decision with a large price

`scripture` and `scripture-coarse` are the same 1,189 chapters of the same text. The only difference is whether a chapter is a concept or a heading inside a concept.

| Bible, manifest strategy | Manifest | 20 reads | Manifest re-read at cache rate |      Total |
| ------------------------ | -------: | -------: | -----------------------------: | ---------: |
| One concept per chapter  |   38,283 |   16,820 |                        ~93,000 |    148,029 |
| One concept per book     |    2,028 |   16,900 |                        ~20,500 | **39,395** |

That is 73 percent cheaper for the same text. The manifest re-read on every turn went from 1,189 rows to 66, while a read stayed one chapter, 845 tokens against 841, because chapters became addressable sections. Nearly two thirds of the original bill was re-reading the manifest.

It does not carry over to the novels. Going from `book` to `book-coarse` saves 4 percent, because their manifest was only 1,772 tokens and the cost is the 3,244-token chapter itself. Coarsening helps a corpus whose manifest is large, not one whose documents are large. The novels need an addressable unit smaller than a chapter, which is what `find` provides in [Locating instead of reading](#locating-instead-of-reading).

> [!NOTE]
> The OKF column moves too. At book grain `read_concept` returns a whole book of the Bible, 34,430 tokens, so the baseline's bill goes from 159,174 to 1,278,420. Compare a grain change store against store.

Retrieval over the same questions, top eight:

| Profile     | OKF raw Markdown | langonrock |  plus expansion |
| ----------- | ---------------: | ---------: | --------------: |
| `spec`      |       95% / 0.74 | 95% / 0.80 | **100% / 0.81** |
| `handbook`  |       90% / 0.71 | 95% / 0.83 | **100% / 0.83** |
| `scripture` |       90% / 0.80 | 90% / 0.80 |      90% / 0.80 |
| `reference` |       70% / 0.43 | 70% / 0.43 |  **75% / 0.44** |
| `book`      |       80% / 0.72 | 80% / 0.69 |      80% / 0.69 |

The store matches or beats the raw files everywhere except MRR on the novels, 0.69 against 0.72. Prose with no headings and no links gives the compiler nothing to work with.

There is no stemming, and that is a measured decision. A minimal plural fold lifted the identifier-heavy `reference` corpus by five points of hit rate and 0.12 of MRR, and cost rank quality on every prose corpus. `handbook` lost five points and 0.06 of MRR, and `scripture-coarse` lost 0.08 of MRR. Those numbers are why the fold was reverted.

Titles get special treatment because of `handbook`. Mrs Beeton numbers her recipes, so the id is `recipe_181` and the words "rabbit soup" live only in the `title` the compiler strips. Before the index folded titles in, the store hit 50 percent on `handbook` against the baseline's 90. The index now puts every concept's title next to its id, weighted above the other fields, and the store hits 95.

`handbook-untitled` is the same bundle with the title moved out of the frontmatter into the body as an H1, which is how a downloaded document usually looks. It is the control that shows the title fold works.

| Where the title lives      | langonrock | plus expansion |  MRR |
| -------------------------- | ---------: | -------------: | ---: |
| `title:` frontmatter       |    **95%** |       **100%** | 0.83 |
| An H1 in the body          |        85% |            90% | 0.71 |
| Raw Markdown, the baseline |        90% |            n/a | 0.71 |

Indexing the title costs zero prompt tokens and no manifest width. It rides in the snapshot directory, never in a row the agent pays for on every turn.

> [!NOTE]
> The harness downloads the real corpora on first run and caches them in `bench/.cache`, so only the first run needs a network. Parsers written against one edition of each text convert them, and the harness fails loudly if an edition stops matching rather than benchmarking a corpus it silently mangled.

## The serving layer

Run `bun bench/ops.ts [profile] [bundles] [concepts per bundle]` to reproduce these. Disk figures cover the complete native tenant, including source archives, revisions and import metadata.

|                                | 500 concepts | 1,189, `scripture` | 5,000 concepts |
| ------------------------------ | -----------: | -----------------: | -------------: |
| Snapshot on disk               |      0.56 MB |            2.17 MB |        5.63 MB |
| Sync an unchanged tree         |       9.5 ms |            32.3 ms |        84.3 ms |
| Sync after editing one concept |      27.6 ms |            56.8 ms |       166.6 ms |
| Edit on disk, read to visible  |      26.0 ms |            57.5 ms |       171.5 ms |
| Index heap per tenant          |      1.07 MB |             7.6 MB |         8.1 MB |

One query, by how you reach it. Cold is a fresh embedded invocation that builds the index first. Warm is the same question against an index already in memory in the same process. The socket row is a real `serve` over a unix socket, so it includes serialisation and IPC.

|                                   | 500 concepts | 1,189, `scripture` | 5,000 concepts |
| --------------------------------- | -----------: | -----------------: | -------------: |
| Cold: open, index, one query      |      17.2 ms |           157.2 ms |       148.2 ms |
| Warm, in process                  |     0.183 ms |           0.437 ms |       0.483 ms |
| Over a unix socket, a real daemon |     0.312 ms |           0.564 ms |       0.639 ms |
| Over a socket, read the manifest  |     0.112 ms |           0.113 ms |       0.129 ms |
| Over a socket, batched `get`      |     0.152 ms |           0.178 ms |       0.108 ms |
| Through MCP, the same search      |     0.397 ms |           0.630 ms |       0.773 ms |
| The same search, no MCP layer     |     0.271 ms |           0.486 ms |       0.553 ms |

**A daemon is 55 to 279 times faster.** Compare cold with the socket row, which is the fair pair: 17.2 ms against 0.31, 157 against 0.56, 148 against 0.64. An embedded invocation rebuilds the BM25 index from nothing before it can answer anything, and that is the whole of the difference.

**Transport is a fixed cost, not a proportional one.** The socket adds 0.13 to 0.16 ms over the in-process figure, and the MCP layer adds another 0.13 to 0.22 ms. Neither grows much with the corpus. The query itself does. Warm search runs 0.18 to 0.48 ms here because it decompresses and scans the top hits' bodies to compute `pos`, and it reaches 14 ms when the hits are whole novels. That is still about two orders of magnitude below the model turn it feeds.

The write path, through the HTTP source routes where the precondition lives:

|                                      | 500 concepts | 1,189, `scripture` | 5,000 concepts |
| ------------------------------------ | -----------: | -----------------: | -------------: |
| Read, then write naming its hash     |      14.1 ms |            18.2 ms |        44.2 ms |
| A write naming a stale hash, refused |      1.01 ms |            2.22 ms |        4.18 ms |
| Stale writes actually refused        |        5 / 5 |              5 / 5 |          5 / 5 |

**Losing a write race is cheap to discover.** A write that names the version it replaces costs 14 to 44 ms end to end, because the engine syncs every new artifact to disk before it publishes the commit. A write that names a stale version is refused in 1 to 4 ms, because nothing gets written. The server refused every stale write in every run rather than merging it.

**Immutability is paid in disk, linearly in edits.** A snapshot is one file named by its own hash, and two snapshots share nothing, so a one-line change writes a full copy. Ten edits leave eleven snapshots and eleven times the tenant on disk at every scale tested, which is 125 MB from an 11.4 MB tenant at 5,000 concepts. Rollback is free and a backup is a directory copy, but `gc` is what keeps the design affordable. It keeps ten committed revisions by default and removes the rest.

**A no-op sync is cheaper than an edit, but not free.** A sync that changes nothing costs a third to a half of one that changes something: 9.5 ms against 27.6 at 500 concepts, 84 against 167 at 5,000. The store detects the no-op and writes nothing, but only after reading the whole tree. That is the watcher's steady cost per burst of filesystem events, and at 5,000 concepts it is 84 ms of work to conclude that nothing happened.

**Determinism holds.** Identical input compiled twice produces the same snapshot hash and the writer reuses it, at every size tested. That is what keeps the manifest in the client's prompt cache across a rebuild.

**Memory is mostly the index.** A tenant's BM25 index takes 1.4 to 3.5 times its snapshot size in heap after a full collection, 8.1 MB for 5,000 concepts. Resident memory per tenant is too noisy to report on Bun 1.4. Across runs it moved between 0.2 and 8.9 MB per 5,000-concept tenant, because the allocator reuses pages that earlier index builds freed.

| Registering the MCP server          | Tokens |
| ----------------------------------- | -----: |
| The four read tools, every session  |  1,122 |
| `write` on top of them              |    412 |
| `delete` on top of that             |    207 |
| Six tool definitions, every session |  1,741 |

That is the entry fee, paid in the client's system prompt whether or not the model ever asks about knowledge, and it does not change with corpus size. The schemas of `get`'s four slicing parameters are 131 tokens of it, repaid the first time one window replaces one chapter. Another 156 explain the `pos` column, the `stale` status and the tenant's strategy advice, at 78, 55 and 23 tokens. One avoided capped read of 3,758 tokens repays them 24 times over. The fee is worth it when the model consults knowledge often, which is what the tip in [Use it from an agent](../../README.md#use-it-from-an-agent) concludes too.

The write side is 619 of those tokens, 55 percent on top of the read tools. `write` alone ties `get` as the most expensive definition in the set, 412 tokens against 413. Seventy of them are the paragraph that teaches a model to recover from a refused precondition, which is cheaper than shipping a separate read-the-hash tool with a definition of its own. `delete` is half the size because it refers to that lesson instead of restating it.

A deployment that only ever reads pays all 619 for nothing. That is the argument for a flag that omits both tools, and no such flag exists yet.
