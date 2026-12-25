import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { placedStub } from "../../src/Placement.ts"
import { makeRepoStore, putStreamBuffered } from "../../src/Repo/RepoStore.ts"
import type { RepoR2Port } from "../../src/Repo/RepoStore.ts"
import { sqlAll, wrapDurableObjectSql } from "../../src/Sqlite/SqlStorage.ts"
import type { DoSql, SqlBinding } from "../../src/Sqlite/SqlStorage.ts"
import { makeAutomationRunStore } from "../../src/Workflow/AutomationStore.ts"

const TREE_ENTRIES = 20_000
const DISTINCT_BLOBS = 200
const REF = "refs/heads/main"
const utf8 = new TextEncoder()

const treePath = (index: number) =>
	`packages/some-package/node_modules/dependency/lib/file-${String(index).padStart(8, "0")}.js`

const refuses = (sql: DoSql, query: string, ...bindings: ReadonlyArray<SqlBinding>) => {
	try {
		sql.exec(query, ...bindings)
		return false
	} catch {
		return true
	}
}

/** Nothing here leaves the object: every blob is small enough to stay in its own cache. */
const unusedR2: RepoR2Port = {
	put: () => Promise.resolve(),
	putStream: putStreamBuffered(() => Promise.resolve()),
	get: () => Promise.resolve(null),
	deleteMany: () => Promise.resolve(),
}

const nestTransactions = (sql: DoSql) => {
	sql.exec("CREATE TABLE items (id TEXT PRIMARY KEY)")
	const add = (id: string) => {
		sql.exec("INSERT INTO items (id) VALUES (?)", id)
	}
	const rolledBack = (run: () => void) => {
		try {
			sql.transaction(() => {
				run()
				throw new Error("fixture rollback")
			})
		} catch {
			return true
		}
		return false
	}
	let inner = false
	sql.transaction(() => {
		add("a-before")
		inner = rolledBack(() => add("b-inner"))
		sql.transaction(() => add("c-second"))
		add("d-after")
	})
	const outer = rolledBack(() => sql.transaction(() => add("e-inner-of-failed")))
	sql.transaction(() => add("f-later"))
	return { inner, outer }
}

const storedItems = (sql: DoSql) =>
	sqlAll(sql, "SELECT id FROM items ORDER BY id").map(({ id }) => id)

// Past any size one value may have, in three-byte characters with a surrogate pair at a chunk's edge.
const largeProgress = () =>
	JSON.stringify({
		steps: [
			{ node: "large", output: "\u0800".repeat(6 * 512 * 1024 - 1) + "\u{1F600}".repeat(300_000) },
		],
	})

const keepProgress = (sql: DoSql) => {
	const run = makeAutomationRunStore(sql)
	const progress = largeProgress()
	sql.exec("CREATE TABLE one_value (value TEXT)")
	const refusedInOneValue = refuses(sql, "INSERT INTO one_value (value) VALUES (?)", progress)
	run.patchDetails({ progress_json: progress, position_json: '{"public_status":"running"}' })
	return { refusedInOneValue, kept: run.getDetails().progress_json === progress }
}

const readProgress = (sql: DoSql) => {
	const run = makeAutomationRunStore(sql)
	const kept = run.getDetails().progress_json === largeProgress()
	run.eraseAll()
	return { kept, erased: run.getDetails().progress_json }
}

const storeTree = async (sql: DoSql) => {
	const store = makeRepoStore(sql, unusedR2)
	store.ensureLineage("t_acme", "lin_wide")
	const blobs: Array<{ readonly sha256: string; readonly size: number }> = []
	for (let index = 0; index < DISTINCT_BLOBS; index += 1) {
		blobs.push(await store.putBlob(utf8.encode(`blob ${index}`)))
	}
	const treeId = await store.createTree(
		Array.from({ length: TREE_ENTRIES }, (_, index) => {
			const blob = blobs[index % DISTINCT_BLOBS]
			if (blob === undefined) {
				throw new Error("fixture blob missing")
			}
			return { path: treePath(index), sha256: blob.sha256, size: blob.size, mode: 0o644 }
		}),
	)
	await store.commitRef({ refName: REF, treeId, author: "agent", message: "wide" })
	const names = blobs.map(({ sha256 }) => sha256)
	return {
		refusedInOneStatement: refuses(
			sql,
			`SELECT sha256 FROM blobs_cache WHERE sha256 IN (${names.map(() => "?").join(", ")})`,
			...names,
		),
		missing: store.hasBlobs([...names, "0".repeat(64)]),
	}
}

const readTree = async (sql: DoSql) => {
	const store = makeRepoStore(sql, unusedR2)
	const entries = store.entriesOfRef(REF)
	const file = await store.readFileAtRef(REF, treePath(12_345))
	return {
		entries: entries.length,
		inOrder: entries.every(({ path }, index) => path === treePath(index)),
		file: file === null ? null : new TextDecoder().decode(file.bytes),
	}
}

class StorageLimitsObject extends Cloudflare.DurableObject<StorageLimitsObject>()(
	"StorageLimitsObject",
	Effect.map(Cloudflare.DurableObjectState, ({ raw }) => {
		const sql = wrapDurableObjectSql(raw.storage)
		return Effect.succeed({
			nestTransactions: () => Effect.sync(() => nestTransactions(sql)),
			storedItems: () => Effect.sync(() => storedItems(sql)),
			keepProgress: () => Effect.sync(() => keepProgress(sql)),
			readProgress: () => Effect.sync(() => readProgress(sql)),
			storeTree: () => Effect.promise(() => storeTree(sql)),
			readTree: () => Effect.promise(() => readTree(sql)),
		})
	}),
) {}

export class StorageLimitsWorker extends Cloudflare.Worker<
	StorageLimitsWorker,
	Record<never, never>
>()("StorageLimitsWorker") {}

export default StorageLimitsWorker.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE },
		dev: { port: 17_505 },
	},
	Effect.gen(function* () {
		const object = placedStub(yield* StorageLimitsObject, {})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				switch (new URL(request.url, "http://fixture.test").pathname) {
					case "/health":
						return HttpServerResponse.empty({ status: 200 })
					case "/transactions/write":
						return HttpServerResponse.jsonUnsafe(yield* object("transactions").nestTransactions())
					case "/transactions/read":
						return HttpServerResponse.jsonUnsafe(yield* object("transactions").storedItems())
					case "/progress/write":
						return HttpServerResponse.jsonUnsafe(yield* object("progress").keepProgress())
					case "/progress/read":
						return HttpServerResponse.jsonUnsafe(yield* object("progress").readProgress())
					case "/tree/write":
						return HttpServerResponse.jsonUnsafe(yield* object("tree").storeTree())
					case "/tree/read":
						return HttpServerResponse.jsonUnsafe(yield* object("tree").readTree())
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}).pipe(Effect.orDie),
		}
	}),
)
