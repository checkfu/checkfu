import {
	MAX_ARTIFACT_COLLECTION_DOCUMENTS,
	MAX_ARTIFACT_DATABASE_BYTES,
	MAX_ARTIFACT_DOCUMENT_BYTES,
	MAX_ARTIFACT_DOCUMENT_PAGE_BYTES,
} from "@checkfu/sdk/Limits"
import { MAX_ARTIFACT_COLLECTIONS } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export const DOCUMENT_TABLES = {
	documents:
		"CREATE TABLE IF NOT EXISTS documents (collection TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (collection, id))",
	order: "CREATE INDEX IF NOT EXISTS documents_in_order ON documents (collection, seq)",
	creates:
		"CREATE TABLE IF NOT EXISTS document_creates (collection TEXT NOT NULL, id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (collection, id))",
	collectionCounts:
		"CREATE TABLE IF NOT EXISTS collection_counts (collection TEXT PRIMARY KEY, documents INTEGER NOT NULL CHECK (documents > 0)) WITHOUT ROWID",
	totals:
		"CREATE TABLE IF NOT EXISTS totals (id INTEGER PRIMARY KEY CHECK (id = 1), next_seq INTEGER NOT NULL, bytes INTEGER NOT NULL, erased INTEGER NOT NULL)",
} as const

export interface DocumentsSql {
	readonly exec: (
		query: string,
		...bindings: ReadonlyArray<string | number | null>
	) => Iterable<object>
	readonly transaction: <A>(run: () => A) => A
}

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const StoredDocument = Schema.Struct({
	id: Schema.String,
	seq: Count,
	body: Schema.String,
	size: Count,
	created_at: Count,
	updated_at: Count,
})
export type StoredDocument = typeof StoredDocument.Type

export const WriteMode = Schema.Literals(["create", "replace"])
export type WriteMode = typeof WriteMode.Type

export const WriteRefusal = Schema.Literals([
	"erased",
	"exists",
	"idempotency_key_reused",
	"too_large",
	"collections",
	"documents",
	"bytes",
])
export type WriteRefusal = typeof WriteRefusal.Type

export const WriteOutcome = Schema.Union([
	Schema.Struct({
		refused: Schema.Null,
		document: StoredDocument,
		created: Schema.Boolean,
	}),
	Schema.Struct({ refused: WriteRefusal }),
])
export type WriteOutcome = typeof WriteOutcome.Type

export const DocumentPage = Schema.Struct({
	documents: Schema.Array(StoredDocument),
	next: Schema.NullOr(Count),
})
export type DocumentPage = typeof DocumentPage.Type

export const CollectionUsage = Schema.Struct({
	collection: Schema.String,
	documents: Count,
	bytes: Count,
})

export const DatabaseUsage = Schema.Struct({
	collections: Schema.Array(CollectionUsage),
	bytes: Count,
})
export type DatabaseUsage = typeof DatabaseUsage.Type

const Totals = Schema.Struct({ next_seq: Count, bytes: Count, erased: Count })
const Counted = Schema.Struct({ n: Count })
const CollectionCount = Schema.Struct({ documents: Schema.Int.check(Schema.isGreaterThan(0)) })

const decodeDocument = Schema.decodeUnknownOption(StoredDocument)
const decodeTotals = Schema.decodeUnknownOption(Totals)
const decodeCounted = Schema.decodeUnknownOption(Counted)
const decodeCollectionCount = Schema.decodeUnknownOption(CollectionCount)
const decodeUsage = Schema.decodeUnknownOption(CollectionUsage)

const utf8Encoder = new TextEncoder()

const COLUMNS = "id, seq, body, size, created_at, updated_at"

export const makeArtifactDocuments = (sql: DocumentsSql) => {
	const first = (query: string, ...bindings: ReadonlyArray<string | number>) => {
		for (const row of sql.exec(query, ...bindings)) {
			return row
		}
		return undefined
	}
	sql.transaction(() => {
		const alreadyCounted =
			first("SELECT 1 FROM sqlite_schema WHERE name = 'collection_counts'") !== undefined
		for (const table of Object.values(DOCUMENT_TABLES)) {
			sql.exec(table)
		}
		sql.exec("INSERT OR IGNORE INTO totals (id, next_seq, bytes, erased) VALUES (1, 1, 0, 0)")
		if (!alreadyCounted) {
			sql.exec(
				"INSERT INTO collection_counts (collection, documents) SELECT collection, COUNT(*) FROM documents GROUP BY collection",
			)
		}
	})
	const collectionCount = (collection: string): number | undefined => {
		const row = first("SELECT documents FROM collection_counts WHERE collection = ?", collection)
		if (row !== undefined) {
			return Option.getOrThrow(decodeCollectionCount(row)).documents
		}
		if (first("SELECT 1 FROM documents WHERE collection = ? LIMIT 1", collection) !== undefined) {
			throw new Error("The Artifact collection count is missing.")
		}
		return undefined
	}
	const atCollectionLimit = () =>
		Option.getOrThrow(decodeCounted(first("SELECT COUNT(*) AS n FROM collection_counts"))).n >=
		MAX_ARTIFACT_COLLECTIONS
	const totals = () =>
		Option.getOrThrow(decodeTotals(first("SELECT next_seq, bytes, erased FROM totals")))
	const held = (collection: string, id: string): StoredDocument | null => {
		const row = first(
			`SELECT ${COLUMNS} FROM documents WHERE collection = ? AND id = ?`,
			collection,
			id,
		)
		return row === undefined ? null : Option.getOrThrow(decodeDocument(row))
	}

	return {
		get: (collection: string, id: string): StoredDocument | null =>
			totals().erased === 1 ? null : held(collection, id),

		list: (collection: string, after: number, limit: number): DocumentPage => {
			if (totals().erased === 1) {
				return { documents: [], next: null }
			}
			const rows = sql.exec(
				`SELECT ${COLUMNS} FROM documents WHERE collection = ? AND seq > ? ORDER BY seq LIMIT ?`,
				collection,
				after,
				limit + 1,
			)
			const documents: Array<StoredDocument> = []
			let bytes = 0
			for (const row of rows) {
				const document = Option.getOrThrow(decodeDocument(row))
				const last = documents.at(-1)
				if (
					last !== undefined &&
					(documents.length >= limit || bytes + document.size > MAX_ARTIFACT_DOCUMENT_PAGE_BYTES)
				) {
					return { documents, next: last.seq }
				}
				documents.push(document)
				bytes += document.size
			}
			return { documents, next: null }
		},

		write: (
			collection: string,
			id: string,
			body: string,
			mode: WriteMode,
			now: number,
			createHash: string | null = null,
		): WriteOutcome =>
			sql.transaction((): WriteOutcome => {
				const size = utf8Encoder.encode(body).byteLength
				if (size > MAX_ARTIFACT_DOCUMENT_BYTES) {
					return { refused: "too_large" }
				}
				const current = totals()
				if (current.erased === 1) {
					return { refused: "erased" }
				}
				const existing = held(collection, id)
				if (existing !== null && mode === "create") {
					if (createHash === null) {
						return { refused: "exists" }
					}
					const same = first(
						"SELECT 1 FROM document_creates WHERE collection = ? AND id = ? AND hash = ?",
						collection,
						id,
						createHash,
					)
					return same === undefined
						? { refused: "idempotency_key_reused" }
						: { refused: null, document: existing, created: false }
				}
				if (existing === null) {
					const inCollection = collectionCount(collection)
					if (inCollection === undefined && atCollectionLimit()) {
						return { refused: "collections" }
					}
					if (inCollection !== undefined && inCollection >= MAX_ARTIFACT_COLLECTION_DOCUMENTS) {
						return { refused: "documents" }
					}
				}
				const bytes = current.bytes - (existing?.size ?? 0) + size
				if (bytes > MAX_ARTIFACT_DATABASE_BYTES) {
					return { refused: "bytes" }
				}
				const document: StoredDocument = {
					id,
					seq: existing?.seq ?? current.next_seq,
					body,
					size,
					created_at: existing?.created_at ?? now,
					updated_at: now,
				}
				sql.exec(
					"INSERT INTO documents (collection, id, seq, body, size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (collection, id) DO UPDATE SET body = excluded.body, size = excluded.size, updated_at = excluded.updated_at",
					collection,
					id,
					document.seq,
					body,
					size,
					document.created_at,
					now,
				)
				if (existing === null) {
					sql.exec(
						"INSERT INTO collection_counts (collection, documents) VALUES (?, 1) ON CONFLICT (collection) DO UPDATE SET documents = documents + 1",
						collection,
					)
				}
				if (createHash !== null && mode === "create") {
					sql.exec(
						"INSERT INTO document_creates (collection, id, hash) VALUES (?, ?, ?)",
						collection,
						id,
						createHash,
					)
				}
				sql.exec(
					"UPDATE totals SET bytes = ?, next_seq = ? WHERE id = 1",
					bytes,
					existing === null ? current.next_seq + 1 : current.next_seq,
				)
				return { refused: null, document, created: existing === null }
			}),

		remove: (collection: string, id: string): boolean =>
			sql.transaction(() => {
				const current = totals()
				const existing = current.erased === 1 ? null : held(collection, id)
				if (existing === null) {
					return false
				}
				const count = collectionCount(collection)
				if (count === undefined) {
					throw new Error("The Artifact collection count is missing.")
				}
				sql.exec("DELETE FROM documents WHERE collection = ? AND id = ?", collection, id)
				sql.exec("DELETE FROM document_creates WHERE collection = ? AND id = ?", collection, id)
				if (count === 1) {
					sql.exec("DELETE FROM collection_counts WHERE collection = ?", collection)
				} else {
					sql.exec(
						"UPDATE collection_counts SET documents = documents - 1 WHERE collection = ?",
						collection,
					)
				}
				sql.exec("UPDATE totals SET bytes = ? WHERE id = 1", current.bytes - existing.size)
				return true
			}),

		erase: (): void => {
			sql.transaction(() => {
				sql.exec("DELETE FROM documents")
				sql.exec("DELETE FROM document_creates")
				sql.exec("DELETE FROM collection_counts")
				sql.exec("UPDATE totals SET bytes = 0, erased = 1 WHERE id = 1")
			})
		},

		usage: (): DatabaseUsage => {
			const collections = Array.from(
				sql.exec(
					"SELECT collection, COUNT(*) AS documents, SUM(size) AS bytes FROM documents GROUP BY collection ORDER BY collection",
				),
				(row) => Option.getOrThrow(decodeUsage(row)),
			)
			return { collections, bytes: totals().bytes }
		},
	}
}

export type ArtifactDocuments = ReturnType<typeof makeArtifactDocuments>
