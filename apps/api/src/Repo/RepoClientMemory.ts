import { DatabaseSync } from "node:sqlite"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { makeNodeDoSql } from "../Sqlite/NodeSqlStorage.ts"
import { LineageBlobs, RepoClient, makeRepoClientFromStores } from "./RepoClient.ts"
import { lineageBlobKey, makeRepoStore, putStreamBuffered } from "./RepoStore.ts"
import type { RepoR2Port, RepoStore } from "./RepoStore.ts"

const makeNodeMemoryDoSql = () => {
	const db = new DatabaseSync(":memory:")
	return { sql: makeNodeDoSql(db), db }
}

/** A `RepoR2Port` over a map of objects. */
export const makeMemoryR2 = (objects: Map<string, Uint8Array>): RepoR2Port => {
	const put: RepoR2Port["put"] = async (key, bytes) => {
		objects.set(key, Uint8Array.from(bytes))
	}
	return {
		put,
		putStream: putStreamBuffered(put),
		get: async (key) => {
			const existing = objects.get(key)
			return existing === undefined ? null : Uint8Array.from(existing)
		},
		deleteMany: async (keys) => {
			for (const key of keys) {
				objects.delete(key)
			}
		},
	}
}

/**
 * In-memory `RepoClient` backed by real `node:sqlite` `:memory:` databases (one per lineageId)
 * and a shared in-memory `RepoR2Port` map, executing the exact same `REPO_MIGRATIONS` and
 * `makeRepoStore` SQL as `RepoLineageDO` in workerd.
 */
export const makeRepoClientMemory = (now: () => number = Date.now) => {
	const stores = new Map<string, { readonly store: RepoStore; readonly db: DatabaseSync }>()
	const r2Objects = new Map<string, Uint8Array>()

	const r2 = makeMemoryR2(r2Objects)

	const entryFor = (lineageId: string) => {
		let entry = stores.get(lineageId)
		if (entry === undefined) {
			const { sql, db } = makeNodeMemoryDoSql()
			entry = { store: makeRepoStore(sql, r2, { now }), db }
			stores.set(lineageId, entry)
		}
		return entry
	}

	const service = makeRepoClientFromStores((lineageId) => entryFor(lineageId).store)

	const blobs = Layer.succeed(LineageBlobs, {
		read: ({ tenantId, lineageId, sha256 }, range) =>
			Effect.sync(() => {
				const bytes = r2Objects.get(lineageBlobKey(tenantId, lineageId, sha256))
				return bytes === undefined
					? null
					: Stream.succeed(bytes.slice(range?.offset, range && range.offset + range.length))
			}),
	})

	return {
		service,
		layer: Layer.merge(Layer.succeed(RepoClient, service), blobs),
		r2Objects,
		storeFor: (lineageId: string): RepoStore => entryFor(lineageId).store,
		dbFor: (lineageId: string): DatabaseSync => entryFor(lineageId).db,
		close: () => {
			for (const entry of stores.values()) {
				entry.db.close()
			}
			stores.clear()
		},
	}
}
