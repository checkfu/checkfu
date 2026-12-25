import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { getWorkerExport } from "alchemy/Workers/Worker"
import {
	dispatchAlarmCallbacks,
	initializeAlarmCallbacks,
} from "alchemy/Workers/Workerd/AlarmCallback"
import type * as Context from "effect/Context"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { ApiWorker } from "../src/Api.ts"
import { ConnectionLive } from "../src/Connection/Connection.do.ts"
import { CustodyCipher, plaintextCustodyCipher } from "../src/Connection/CustodyCipher.ts"
import { Sandboxes } from "../src/Sandbox/Sandboxes.ts"
import { SelfHostedSandboxes } from "../src/SelfHosted/SelfHostedSandboxes.ts"
import { makeNodeDoSql } from "../src/Sqlite/NodeSqlStorage.ts"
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
interface MockMounts {
	readonly "/workspace"?: {
		readonly writeFile: (
			rel: string,
			body: ReadableStream,
			options: Record<string, never>,
		) => Promise<void>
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

/** The workspace library over the test's own SQLite, in place of the real one. */
export class SqliteMockWorkspace {
	static opens = 0
	readonly #s: MockSql
	readonly fs
	constructor({ storage, mounts }: { readonly storage: MockSql; readonly mounts?: MockMounts }) {
		SqliteMockWorkspace.opens += 1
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
		const stat = async (raw: string) => {
			const n = this.#req(raw)
			return {
				size: bytesOf(n).byteLength,
				mtime: 0,
				mode: n.kind === "dir" ? 0o755 : 0o644,
				isFile: n.kind === "file",
				isDirectory: n.kind === "dir",
			}
		}
		this.fs = {
			stat,
			lstat: stat,
			mkdir: async (raw: string, _opts?: { readonly recursive?: boolean }) => mkdir(raw),
			writeFile: async (raw: string, content: string | Uint8Array) => {
				const p = norm(raw)
				const b = typeof content === "string" ? new TextEncoder().encode(content) : content
				const machine = mounts?.["/workspace"]
				if (machine !== undefined && p.startsWith("/workspace/")) {
					return machine.writeFile(
						p.slice("/workspace/".length),
						new Blob([b.slice()]).stream(),
						{},
					)
				}
				mkdir(p.slice(0, p.lastIndexOf("/")) || "/")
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

const dummyNs = {
	getByName: () => ({ fetch: () => Promise.resolve(new Response("ok")) }),
	newUniqueId: () => ({ toString: () => "id" }),
	idFromName: (name: string) => ({ name, toString: () => name }),
	idFromString: (id: string) => ({ toString: () => id }),
	get: () => ({ fetch: () => Promise.resolve(new Response("ok")) }),
	jurisdiction: () => dummyNs,
}
const cipherLayer = Layer.succeed(CustodyCipher, plaintextCustodyCipher)
interface TypedDoExport {
	readonly constructor: Effect.Effect<
		Effect.Effect<SessionWorkspaceShape, never, Cloudflare.DurableObjectState | RuntimeContext>,
		never,
		Cloudflare.DurableObjectState
	>
	readonly services: Context.Context<never>
}

const NO_SANDBOX: (typeof Sandboxes)["Service"] = {
	open: () => Effect.die(new Error("no sandbox")),
	remove: () => Effect.void,
}

// The library gives this effect no usable type: it runs whatever callbacks are registered.
const runDueCallbacks = dispatchAlarmCallbacks as unknown as (
	state: Parameters<typeof dispatchAlarmCallbacks>[0],
	hasLegacyHandler: boolean,
) => Effect.Effect<void>

interface BootedAlarms {
	runAlarms?: () => Promise<void>
}

/** The real session workspace object, over fake storage, and its real alarm scheduler. */
export const makeWorkspaceHarness = (
	sessionId: string,
	{
		sandboxes = NO_SANDBOX,
		selfHosted = NO_SANDBOX,
		api = {},
		repo,
	}: {
		readonly sandboxes?: (typeof Sandboxes)["Service"]
		/** The machines a self-hosted runner holds. */
		readonly selfHosted?: (typeof Sandboxes)["Service"]
		readonly api?: object
		/** The methods of the repository object that every lineage has. */
		readonly repo?: object
	} = {},
) => {
	const TestWorkspaceWorker = Cloudflare.Worker(
		"SessionWorkspaceTestWorker",
		{ main: import.meta.url },
		Effect.gen(function* () {
			yield* SessionWorkspace
			return { fetch: Effect.succeed(HttpServerResponse.empty()) }
		}).pipe(
			Effect.provide(
				SessionWorkspaceLive.pipe(
					Layer.provide(
						Layer.mergeAll(
							Layer.succeed(Sandboxes, sandboxes),
							Layer.succeed(SelfHostedSandboxes, () => Effect.succeed(selfHosted)),
							ConnectionLive.pipe(Layer.provide(cipherLayer)),
							cipherLayer,
						),
					),
				),
			),
		),
	)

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
				RepoLineageDO: repo === undefined ? dummyNs : { ...dummyNs, getByName: () => repo },
				[ApiWorker.LogicalId]: api,
				ArtifactBucket: { get: () => Promise.resolve(null), put: () => Promise.resolve(null) },
			}),
		},
	)
	const db = new DatabaseSync(":memory:")
	const kv = new Map<string, unknown>()
	const sqlQueries: Array<string> = []
	const kvPuts: Array<string> = []
	const storage = {
		sql: {
			exec: (query: string, ...bindings: ReadonlyArray<unknown>) => {
				sqlQueries.push(query)
				let rows: Array<SqlRow> = []
				let rowsWritten = 0
				if (bindings.length === 0 && query.trim().replace(/;$/u, "").includes(";")) {
					db.exec(query)
				} else {
					const stmt = db.prepare(query)
					const vals = bindings as ReadonlyArray<SQLInputValue>
					if (stmt.columns().length > 0) {
						rows = stmt.all(...vals)
					} else {
						rowsWritten = Number(stmt.run(...vals).changes)
					}
				}
				return {
					rowsWritten,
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
		transactionSync: makeNodeDoSql(db).transaction,
		transaction: async <A>(fn: (txn: unknown) => Promise<A>): Promise<A> =>
			fn({ ...storage, rollback: () => undefined }),
		getAlarm: async () => null,
		sync: async () => undefined,
		setAlarm: async () => undefined,
		deleteAlarm: async () => undefined,
	}
	const booted: BootedAlarms = {}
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
			booted.runAlarms = () => runWith(runDueCallbacks(rawState, false))
			return await runWith(await runWith(built.export.constructor))
		} finally {
			closeCallbacks()
		}
	}
	const hasVfsTable = () =>
		db
			.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vfs_nodes' LIMIT 1")
			.all().length > 0
	/** When the next alarm callback is due, if one is planned. */
	const nextAlarmAt = (): number | undefined => {
		const planned = db
			.prepare("SELECT 1 FROM sqlite_master WHERE name = 'alchemy_alarm_callbacks'")
			.all()
		const [next] =
			planned.length === 0
				? []
				: db.prepare("SELECT MIN(run_at) AS at FROM alchemy_alarm_callbacks").all()
		return typeof next?.["at"] === "number" ? next["at"] : undefined
	}
	const clearLogs = () => {
		sqlQueries.length = 0
		kvPuts.length = 0
	}
	/** The workspace's own tables that hold rows. */
	const filledTables = (): ReadonlyArray<string> =>
		db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'alchemy%'")
			.all()
			.flatMap(({ name }) =>
				db.prepare(`SELECT 1 FROM "${String(name)}" LIMIT 1`).all().length > 0
					? [String(name)]
					: [],
			)
	return {
		kv,
		filledTables,
		sqlQueries,
		kvPuts,
		storage,
		hasVfsTable,
		clearLogs,
		boot,
		nextAlarmAt,
		runAlarms: async () => booted.runAlarms?.(),
		[Symbol.dispose]: () => db.close(),
	}
}
