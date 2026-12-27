import type { Transport } from './client/dsn.ts'
import type { Diagnostic } from './okf/types.ts'

export type { Diagnostic } from './okf/types.ts'

/**
 * The contract shared by every transport, kept free of any runtime import so a
 * client can be built against it without pulling the store, and therefore
 * without needing Bun. Everything here is types only.
 */
export interface SearchOptions {
  k?: number
  expand?: boolean
  bundle?: string
}

export interface GetOptions {
  /** A named section to address instead of the whole document. */
  section?: string
  /** Character offset into the addressed text to start the slice at. */
  offset?: number
  /** Maximum characters to return; absent means the whole addressed text. */
  limit?: number
  /**
   * A literal, case-insensitive phrase to locate. The slice becomes a window
   * around the first occurrence and every occurrence's offset is reported, so
   * a caller can pinpoint a passage without paying for the document. When set,
   * `offset` is ignored; revisit other occurrences by passing their offsets.
   */
  find?: string
}

/**
 * Every read returns a slice, even a whole-document one, so a caller always
 * knows how much text exists beyond what it received. Offsets count characters
 * within the addressed text: the section when one was named, the document
 * otherwise.
 */
export interface ConceptSlice {
  text: string
  start: number
  end: number
  total: number
  /** Offsets of `find` occurrences, capped; present only when `find` was set. */
  matches?: number[]
  /** Full occurrence count, uncapped; present only when `find` was set. */
  matchCount?: number
}

export interface SourceEntry {
  bundle: string
  path: string
  bytes: number
  hash: string
  /**
   * The id this file compiles to, absent only for navigation files like
   * index.md, which never become concepts. Ids are the shortest unambiguous
   * form of a path, so this is the only reliable way to join a file an editor
   * is showing to the manifest row that describes it, and it moves with the
   * tree: adding a sibling can change it.
   */
  id?: string
}

export interface SourceFile {
  content: string
  hash: string
}

export interface SyncResult {
  snapshot: string
  concepts: number
  bundles: string[]
  /**
   * What the compiler noticed while building this snapshot: a missing `type`,
   * a link that resolves to nothing, a file skipped for having no frontmatter.
   * It is the lint an editor should show, and it is produced whether or not
   * anyone asks for it.
   */
  diagnostics: Diagnostic[]
}

/**
 * The same four verbs for reading, plus the source side an editor needs. A
 * write names the version it replaces, or nothing at all to create, so losing
 * someone else's edit takes deliberate effort rather than a forgotten header.
 */
export interface Connection {
  readonly transport: Transport
  /**
   * Resolves when the store answers and accepts this connection's token. It
   * does not need the tenant to exist, so it works before the first write.
   */
  ping: () => Promise<void>
  snapshot: () => Promise<string>
  manifest: (bundle?: string) => Promise<string>
  get: (
    ids: string[],
    options?: GetOptions
  ) => Promise<Map<string, ConceptSlice>>
  search: (query: string, options?: SearchOptions) => Promise<string>
  listSource: () => Promise<SourceEntry[]>
  readSource: (bundle: string, path: string) => Promise<SourceFile | undefined>
  writeSource: (
    bundle: string,
    path: string,
    content: string,
    replaces?: string
  ) => Promise<string>
  deleteSource: (
    bundle: string,
    path: string,
    replaces: string
  ) => Promise<void>
  deleteBundle: (bundle: string) => Promise<void>
  sync: () => Promise<SyncResult>
  close: () => Promise<void>
}

export type DocumentChange =
  | {
      operation: 'write'
      bundle: string
      path: string
      content: string
      replaces?: string
    }
  | { operation: 'delete'; bundle: string; path: string; replaces: string }

export interface TransactionRequest {
  changes: DocumentChange[]
  expectedRevision?: string
}

export interface RevisionResult extends SyncResult {
  revision: string
}

export interface RevisionInfo {
  revision: string
  parent: string | null
  snapshot: string
  created: string
  concepts: number
  bundles: string[]
}

export interface HistoryOptions {
  before?: string
  limit?: number
}

export interface RevisionPage {
  revisions: RevisionInfo[]
  next?: string
}

export interface RestoreRequest {
  revision: string
  expectedRevision: string
}

export interface DatabaseConnection extends Connection {
  transact: (request: TransactionRequest) => Promise<RevisionResult>
  history: (options?: HistoryOptions) => Promise<RevisionPage>
  restore: (request: RestoreRequest) => Promise<RevisionResult>
}
