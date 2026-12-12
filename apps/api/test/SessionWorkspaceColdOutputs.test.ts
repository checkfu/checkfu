import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { getWorkerExport } from "alchemy/Workers/Worker"
import { initializeAlarmCallbacks } from "alchemy/Workers/Workerd/AlarmCallback"
import type * as Context from "effect/Context"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { vi } from "vitest"
import { ApiWorker } from "../src/Api.ts"
import { ConnectionLive } from "../src/Connection/Connection.do.ts"
import { CustodyCipher, plaintextCustodyCipher } from "../src/Connection/CustodyCipher.ts"
import { Sandboxes } from "../src/Sandbox/Sandboxes.ts"
import type { SqlRow } from "../src/Sqlite/SqlStorage.ts"
import { SessionWorkspace, SessionWorkspaceLive } from "../src/Workspace/SessionWorkspace.do.ts"
import type { SessionWorkspaceShape } from "../src/Workspace/SessionWorkspace.do.ts"

interface MockSql {
	readonly sql: {
		readonly exec: (
			query: string,
			...bindings: ReadonlyArray<unknown>
		) => { readonly toArray: () => ReadonlyArray<SqlRow> }
	}
}
interface VfsNode {
	readonly path: string
	readonly kind: "dir" | "file"
	readonly content: Uint8Array | null
}

const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
const norm = (raw: string): string => raw.replace(/\/+$/u, "") || "/"
const bytesOf = (n: VfsNode): Uint8Array => n.content ?? new Uint8Array(0)
let workspaceOpens = 0

class SqliteMockWorkspace {
	readonly #s: MockSql
	readonly fs
	constructor({ storage }: { readonly storage: MockSql }) {
		workspaceOpens += 1
		this.#s = storage
		this.#s.sql.exec(
			"CREATE TABLE IF NOT EXISTS vfs_nodes (path TEXT PRIMARY KEY, kind TEXT NOT NULL, content BLOB); INSERT OR IGNORE INTO vfs_nodes VALUES ('/', 'dir', NULL);",
		)
		const mkdir = (dir: string) => {
			let cur = ""
			for (const part of norm(dir).split("/").filter(Boolean)) {
				cur += `/${part}`
				this.#s.sql.exec("INSERT OR IGNORE INTO vfs_nodes VALUES (?, 'dir', NULL)", cur)
			}
		}
		this.fs = {
			stat: async (raw: string) => {
				const n = this.#req(raw)
				return {
					size: bytesOf(n).byteLength,
					mtime: 0,
					mode: n.kind === "dir" ? 0o755 : 0o644,
					isFile: n.kind === "file",
					isDirectory: n.kind === "dir",
				}
			},
			mkdir: async (raw: string, _opts?: { readonly recursive?: boolean }) => mkdir(raw),
			writeFile: async (raw: string, content: string | Uint8Array) => {
				const p = norm(raw)
				mkdir(p.slice(0, p.lastIndexOf("/")) || "/")
				const b = typeof content === "string" ? new TextEncoder().encode(content) : content
				this.#s.sql.exec("INSERT OR REPLACE INTO vfs_nodes VALUES (?, 'file', ?)", p, b)
			},
			readFile: async (raw: string) =>
				new Blob([Uint8Array.from(bytesOf(this.#req(raw, "file")))]).stream(),
			readdir: async (raw: string) =>
				this.#children(raw).map(({ name, type }) => ({
					name,
					isFile: type === "file",
					isDirectory: type === "dir",
					isSymbolicLink: false,
				})),
			rm: async (raw: string) =>
				void this.#s.sql.exec("DELETE FROM vfs_nodes WHERE path = ?", norm(raw)),
			find: async () => [] as ReadonlyArray<string>,
			grep: async () => [] as ReadonlyArray<unknown>,
		}
	}
	#req(raw: string, kind?: "dir" | "file"): VfsNode {
		const n = this.#s.sql
			.exec("SELECT path, kind, content FROM vfs_nodes WHERE path = ?", norm(raw))
			.toArray()[0] as unknown as VfsNode | undefined
		if (n === undefined || (kind !== undefined && n.kind !== kind)) {
			throw enoent(raw)
		}
		return n
	}
	#children(raw: string): ReadonlyArray<{ readonly name: string; readonly type: string }> {
		const dir = norm(raw)
		this.#req(dir, "dir")
		const prefix = dir === "/" ? "/" : `${dir}/`
		return this.#s.sql
			.exec("SELECT path, kind FROM vfs_nodes WHERE path LIKE ?", `${prefix}%`)
			.toArray()
			.flatMap((row) => {
				const rest = String(row["path"]).slice(prefix.length)
				return rest.length === 0 || rest.includes("/")
					? []
					: [{ name: rest, type: String(row["kind"]) }]
			})
	}
	provider() {
		return {
			lstatSync: (raw: string) => {
				const n = this.#req(raw)
				return {
					isDirectory: () => n.kind === "dir",
					isFile: () => n.kind === "file",
					nlink: 1,
					size: bytesOf(n).byteLength,
				}
			},
			readdirEntriesSync: (raw: string) => this.#children(raw),
			readRangeSync: (raw: string, offset: number, length: number) =>
				bytesOf(this.#req(raw, "file")).subarray(offset, offset + length),
		}
	}
}

vi.mock("@cloudflare/computer", () => ({
	Workspace: SqliteMockWorkspace,
	PASSTHROUGH_WALK_LIMIT: 1000,
}))

const dummyNs = {
	getByName: () => ({ fetch: () => Promise.resolve(new Response("ok")) }),
	newUniqueId: () => ({ toString: () => "id" }),
	idFromName: (name: string) => ({ name, toString: () => name }),
	idFromString: (id: string) => ({ toString: () => id }),
	get: () => ({ fetch: () => Promise.resolve(new Response("ok")) }),
	jurisdiction: () => dummyNs,
}
const cipherLayer = Layer.succeed(CustodyCipher, plaintextCustodyCipher)
const TestWorkspaceWorker = Cloudflare.Worker(
	"SessionWorkspaceColdOutputsTestWorker",
	{ main: import.meta.url },
	Effect.gen(function* () {
		yield* SessionWorkspace
		return { fetch: Effect.succeed(HttpServerResponse.empty()) }
	}).pipe(
		Effect.provide(
			SessionWorkspaceLive.pipe(
				Layer.provide(
					Layer.mergeAll(
						Layer.succeed(Sandboxes, {
							open: () => Effect.die(new Error("no sandbox")),
							remove: () => Effect.void,
						}),
						ConnectionLive.pipe(Layer.provide(cipherLayer)),
						cipherLayer,
					),
				),
			),
		),
	),
)

interface TypedDoExport {
	readonly constructor: Effect.Effect<
		Effect.Effect<SessionWorkspaceShape, never, Cloudflare.DurableObjectState | RuntimeContext>,
		never,
		Cloudflare.DurableObjectState
	>
	readonly services: Context.Context<never>
}

const workerExport = getWorkerExport<TypedDoExport>(
	{
		entrypoint: TestWorkspaceWorker,
		stack: { name: "test", stage: "test" },
		exportName: "SessionWorkspace",
	},
	{
		platform: Layer.mergeAll(SecureRandom.layerWebCrypto, Logger.layer([])),
		env: Effect.succeed({
			SessionWorkspace: dummyNs,
			Connection: dummyNs,
			RepoLineageDO: dummyNs,
			[ApiWorker.LogicalId]: {},
			ArtifactBucket: { get: () => Promise.resolve(null), put: () => Promise.resolve(null) },
		}),
	},
)

const makeHarness = (sessionId: string) => {
	const db = new DatabaseSync(":memory:")
	const kv = new Map<string, unknown>()
	const sqlQueries: Array<string> = []
	const kvPuts: Array<string> = []
	const storage = {
		sql: {
			exec: (query: string, ...bindings: ReadonlyArray<unknown>) => {
				sqlQueries.push(query)
				let rows: Array<SqlRow> = []
				if (bindings.length === 0 && query.trim().replace(/;$/u, "").includes(";")) {
					db.exec(query)
				} else {
					const stmt = db.prepare(query)
					const vals = bindings as ReadonlyArray<SQLInputValue>
					rows = stmt.columns().length > 0 ? stmt.all(...vals) : (stmt.run(...vals), [])
				}
				return {
					toArray: () => rows,
					one: () => rows[0],
					[Symbol.iterator]: () => rows[Symbol.iterator](),
				}
			},
		},
		kv: {
			get: <A>(k: string): A | undefined =>
				kv.has(k) ? (structuredClone(kv.get(k)) as A) : undefined,
			put: (k: string, v: unknown): void => {
				kvPuts.push(k)
				kv.set(k, structuredClone(v))
			},
			delete: (k: string): boolean => kv.delete(k),
			list: <A = unknown>(opts?: { readonly prefix?: string }): Array<readonly [string, A]> =>
				[...kv.entries()].flatMap(([k, v]) =>
					opts?.prefix === undefined || k.startsWith(opts.prefix)
						? ([[k, structuredClone(v) as A]] as const)
						: [],
				),
		},
		transactionSync: <A>(fn: () => A): A => {
			db.exec("BEGIN")
			try {
				const out = fn()
				db.exec("COMMIT")
				return out
			} catch (error) {
				db.exec("ROLLBACK")
				throw error
			}
		},
		transaction: async <A>(fn: (txn: unknown) => Promise<A>): Promise<A> =>
			fn({ ...storage, rollback: () => undefined }),
		getAlarm: async () => null,
		setAlarm: async () => undefined,
		deleteAlarm: async () => undefined,
	}
	const boot = async (): Promise<SessionWorkspaceShape> => {
		const built = await workerExport.build(() => undefined)
		const rawState = {
			id: { name: sessionId, toString: () => sessionId },
			storage,
			waitUntil: () => undefined,
			blockConcurrencyWhile: <A>(fn: () => Promise<A>) => fn(),
			exports: {},
		} as unknown as Parameters<typeof initializeAlarmCallbacks>[0]
		const closeCallbacks = initializeAlarmCallbacks(rawState)
		try {
			const doState = Cloudflare.fromDurableObjectState(rawState)
			const runWith = <A>(
				effect: Effect.Effect<A, never, Cloudflare.DurableObjectState | RuntimeContext>,
			) =>
				Effect.runPromise(
					effect.pipe(
						Effect.provideService(Cloudflare.DurableObjectState, doState),
						Effect.provideService(RuntimeContext, built.runtimeContext),
						Effect.provideContext(built.export.services),
						Effect.provideContext(built.context),
					),
				)
			return await runWith(await runWith(built.export.constructor))
		} finally {
			closeCallbacks()
		}
	}
	const hasVfsTable = () =>
		db
			.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vfs_nodes' LIMIT 1")
			.all().length > 0
	const clearLogs = () => {
		sqlQueries.length = 0
		kvPuts.length = 0
	}
	return {
		kv,
		sqlQueries,
		kvPuts,
		storage,
		hasVfsTable,
		clearLogs,
		boot,
		[Symbol.dispose]: () => db.close(),
	}
}

const lsWorkspace = (ws: SessionWorkspaceShape, turn = 1) =>
	Effect.runPromise(
		ws.runTool({ id: "call-ls", name: "ls", arguments: { path: "/workspace" } }, { turn }, 1),
	)

describe("SessionWorkspace cold listOutputs fast-path", () => {
	it("returns empty outputs on an unused cold workspace without creating vfs_nodes or writing local-writes KV", async () => {
		using h = makeHarness("sess_cold_unused")
		const ws = await h.boot()
		const opensBefore = workspaceOpens
		h.clearLogs()
		expect(await Effect.runPromise(ws.listOutputs(1))).toEqual({ ok: true, files: [], skipped: [] })
		expect(workspaceOpens).toBe(opensBefore)
		expect(h.hasVfsTable()).toBe(false)
		expect(h.kv.has("local-writes")).toBe(false)
		expect(h.kvPuts).not.toContain("local-writes")
	})

	it("keeps listOutputs fast-pathed after read-only tools and script outputs both before and after DO restart", async () => {
		using h = makeHarness("sess_readonly_tool")
		const ws1 = await h.boot()
		expect((await lsWorkspace(ws1)).isError).toBe(false)
		expect(
			await Effect.runPromise(
				ws1.writeScriptOutput("/workspace/.scripts/run.sh", "echo hi", { turn: 1 }, "script:1"),
			),
		).toBeUndefined()
		expect(h.hasVfsTable()).toBe(true)
		expect(h.kv.get("local-writes")).toBe(false)
		for (const [ws, turn] of [
			[ws1, 1],
			[await h.boot(), 2],
		] as const) {
			const opensBefore = workspaceOpens
			h.clearLogs()
			expect(await Effect.runPromise(ws.listOutputs(turn))).toEqual({
				ok: true,
				files: [],
				skipped: [],
			})
			expect(workspaceOpens).toBe(opensBefore)
			expect(h.sqlQueries).toEqual([])
		}
	})

	it("scans outputs after a mutating write tool immediately and after DO restart, and resets on discard", async () => {
		using h = makeHarness("sess_mutating_write")
		const ws1 = await h.boot()
		const writeRes = await Effect.runPromise(
			ws1.runTool(
				{
					id: "call-write",
					name: "write",
					arguments: { path: "/mnt/session/outputs/out.txt", content: "hello output" },
				},
				{ turn: 1 },
				1,
			),
		)
		expect(writeRes.isError).toBe(false)
		expect(h.kv.get("local-writes")).toBe(true)
		for (const [ws, turn] of [
			[ws1, 1],
			[await h.boot(), 2],
		] as const) {
			expect(await Effect.runPromise(ws.listOutputs(turn))).toMatchObject({
				ok: true,
				files: [{ path: "out.txt", size: 12 }],
				skipped: [],
			})
		}
		await Effect.runPromise(ws1.discard("sess_mutating_write"))
		expect(h.kv.has("local-writes")).toBe(false)
		const opensBefore = workspaceOpens
		h.clearLogs()
		expect(await Effect.runPromise(ws1.listOutputs(3))).toEqual({
			ok: true,
			files: [],
			skipped: [],
		})
		expect(workspaceOpens).toBe(opensBefore)
		expect(h.sqlQueries).toEqual([])
	})

	it("falls back to scanning outputs on a legacy pre-deploy DO with vfs_nodes and no local-writes KV key", async () => {
		for (const readFirst of [false, true]) {
			using h = makeHarness(`sess_legacy_${readFirst}`)
			const legacy = new SqliteMockWorkspace({ storage: h.storage })
			await legacy.fs.mkdir("/mnt/session/outputs", { recursive: true })
			await legacy.fs.writeFile("/mnt/session/outputs/legacy.txt", "from-legacy")
			expect(h.hasVfsTable()).toBe(true)
			expect(h.kv.has("local-writes")).toBe(false)
			const ws = await h.boot()
			if (readFirst) {
				expect((await lsWorkspace(ws)).isError).toBe(false)
				expect(h.kv.get("local-writes")).toBe(true)
			}
			expect(await Effect.runPromise(ws.listOutputs(1))).toMatchObject({
				ok: true,
				files: [{ path: "legacy.txt", size: 11 }],
				skipped: [],
			})
		}
	})

	it("returns null for superseded or interrupted turns even on a cold workspace", async () => {
		for (const [id, interrupt, checkTurn] of [
			["sess_superseded", false, 1],
			["sess_interrupted", true, 2],
		] as const) {
			using h = makeHarness(id)
			const ws = await h.boot()
			expect(await Effect.runPromise(ws.enter({ turn: 2 }))).toBe(true)
			if (interrupt) {
				await Effect.runPromise(ws.interrupt({ turn: 2 }))
			}
			const opensBefore = workspaceOpens
			expect(await Effect.runPromise(ws.listOutputs(checkTurn))).toBeNull()
			expect(workspaceOpens).toBe(opensBefore)
			expect(h.hasVfsTable()).toBe(false)
		}
	})
})
