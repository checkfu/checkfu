import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { placedStub } from "../../src/Placement.ts"
import { LISTED } from "@checkfu/domain/Listing"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { makeSessionStore } from "../../src/Session/SessionStore.ts"
import { makeTenantStore } from "../../src/Tenant/TenantStore.ts"
import type { TenantListingFilter, TenantListingUpsertRow } from "../../src/Tenant/TenantStore.ts"
import { makeRepoStore, putStreamBuffered } from "../../src/Repo/RepoStore.ts"
import type { RepoR2Port } from "../../src/Repo/RepoStore.ts"
import { ALARM_JOBS_STATEMENTS, makeAlarmJobs } from "../../src/Sqlite/AlarmJobs.ts"
import { sqlAll, wrapDurableObjectSql } from "../../src/Sqlite/SqlStorage.ts"
import type { DoSql, SqlBinding } from "../../src/Sqlite/SqlStorage.ts"
import { makeAutomationRunStore } from "../../src/Workflow/AutomationStore.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

const TREE_ENTRIES = 20_000
const DISTINCT_BLOBS = 200
const REF = "refs/heads/main"
const PENDING_CLAIMS = 150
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

const NAME = `Report 50%_\\ OFF ${"x".repeat(235)} End`

const listingRow = (
	kind: string,
	id: string,
	values: Partial<TenantListingUpsertRow>,
): TenantListingUpsertRow => ({
	kind,
	id,
	workspace_id: DEFAULT_WORKSPACE_ID,
	created_at: 1,
	agent_id: null,
	status: LISTED,
	resource_created_at: null,
	resource_name_search: null,
	resource_name_version: null,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: null,
	file_session_id: null,
	deployment_id: null,
	run_trigger: null,
	run_has_error: null,
	run_status: null,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
	...values,
})

const ids = (page: { readonly data: ReadonlyArray<{ readonly id: string }> }) =>
	page.data.map(({ id }) => id)

/** Each list with a text filter, searched for all 256 characters of a stored name. */
const searchNames = (sql: DoSql) => {
	const store = makeTenantStore(sql)
	const workspace_id = DEFAULT_WORKSPACE_ID
	const named = { workspace_id, name: NAME, description: "", metadata_json: "{}" }
	store.createWorkspace({ ...named, id: "found" })
	store.createEnvironmentV2({ ...named, id: "found", config_json: "{}" })
	store.createMemoryStoreV2({ ...named, id: "found" })
	store.createAgentV2({
		...named,
		id: "found",
		version_id: "version",
		harness: "pi",
		replies_only: false,
		model_id: "model",
		provider_credential_id: "",
		model_effort: "",
		has_system: false,
		system: "",
		has_description: false,
		mcp_servers: "[]",
		tools: "[]",
		skills: "[]",
		skill_history: "[]",
		subagents: "[]",
	})
	const file = store.reserveFile({ id: "found", workspace_id })
	const artifact = store.reserveArtifactV2({ id: "found", workspace_id })
	if (file.status !== "reserved" || artifact.status !== "reserved") {
		throw new Error("fixture reservation refused")
	}
	store.createFile({
		id: "found",
		workspace_id,
		reservation: file.reservation,
		filename: NAME,
		content_type: "text/plain",
		size: 1,
		sha256: "0".repeat(64),
		origin_session_id: "",
		origin_turn: 0,
		origin_path: "",
		expires_in_seconds: 0,
		internal: false,
	})
	store.createArtifactV2({
		id: "found",
		workspace_id,
		reservation: artifact.reservation,
		name: NAME,
		manifest: "{}",
		capabilities: "{}",
		made_from: "{}",
		creation_request: "",
		file_count: 1,
		total_bytes: 1,
	})
	const key = NAME.toUpperCase()
	store.recordListingRows(
		[
			listingRow("automation", "found", { resource_name_search: key, resource_name_version: 1 }),
			listingRow("session", "found", { session_title_search: key }),
			listingRow("session", "untitled", {}),
			listingRow("file", "found", { file_name_search: key }),
		],
		[],
	)
	const name_contains = NAME.toLowerCase()
	const listed = (kind: string, filter: Partial<TenantListingFilter>) =>
		store
			.pageListingRows(
				{ kind, include_archived: false, agent_id: null, order: "asc", ...filter },
				undefined,
				10,
			)
			.map(({ id }) => id)
	return {
		length: NAME.length,
		workspaces: ids(store.listWorkspaces({ name_contains })),
		environments: ids(store.listEnvironmentsV2({ workspace_id, name_contains })),
		memoryStores: ids(store.listMemoryStoresV2({ workspace_id, name_contains })),
		agents: ids(store.listAgentsV2({ workspace_id, name_contains })),
		files: ids(store.listFiles({ workspace_id, filename_contains: name_contains })),
		artifacts: ids(store.listArtifactsV2({ workspace_id, name_contains })),
		listedAutomations: listed("automation", { name_contains: key }),
		listedSessions: listed("session", { title_contains: key }),
		listedFiles: listed("file", { filename_contains: key }),
	}
}

/** Turns of one workspace that start before any of their sessions is listed as running. */
const claimTurns = (sql: DoSql) => {
	const store = makeTenantStore(sql)
	const sessions = Array.from({ length: PENDING_CLAIMS }, (_, index) => `session_${index}`)
	store.recordListingRows(
		sessions.map((id) =>
			listingRow("session", id, { session_status: "idle", session_status_seq: 1 }),
		),
		[],
	)
	const claims = sessions.map((session_id) =>
		store.readTurnContext({
			workspace_id: DEFAULT_WORKSPACE_ID,
			agent_id: "agent",
			agent_version: 1,
			environment_id: "environment",
			include_workspace_paused: false,
			webhook_limit: null,
			claim_running: { session_id, seq: 2, limit: PENDING_CLAIMS - 1 },
			now_ms: 1000,
		}),
	)
	return {
		started: claims.filter((claim) => claim.running_claim_seq === 2).length,
		refused: claims.filter((claim) => claim.concurrency_limited !== null).length,
	}
}

const filterEvents = async (sql: DoSql) => {
	const store = makeSessionStore(sql)
	store.initSession({
		sessionId: "session",
		tenantId: "tenant",
		agentId: "agent",
		agentVersion: 1,
		environmentId: "environment",
		harness: "pi",
		model: "model",
	})
	await store.appendEvent({ eventId: "asked", turn: 1, type: "user.message", payload: {} })
	await store.appendEvent({ eventId: "answered", turn: 1, type: "agent.message", payload: {} })
	const types = Array.from({ length: 101 }, () => "agent.message")
	return store.listEvents({ types }).data.map(({ eventId }) => eventId)
}

/** Jobs on the object's own alarm: "first" schedules "second", already due, while the alarm runs. */
const makeJobs = (
	sql: DoSql,
	storage: Cloudflare.DurableObjectState["Service"]["raw"]["storage"],
) => {
	for (const statement of ALARM_JOBS_STATEMENTS) {
		sql.exec(statement)
	}
	sql.exec("CREATE TABLE IF NOT EXISTS ran (seq INTEGER PRIMARY KEY, job_id TEXT NOT NULL)")
	const jobs = makeAlarmJobs(sql, {
		setAlarm: (at) => storage.setAlarm(at),
		deleteAlarm: () => storage.deleteAlarm(),
	})
	const schedule = (jobId: string, dueAt: number) =>
		jobs.schedule({ jobId, kind: "record", dueAt, policy: "retry" })
	return {
		schedule,
		run: (nowMs: number) =>
			jobs.runDue(nowMs, {
				record: async ({ jobId }) => {
					sql.exec("INSERT INTO ran (job_id) VALUES (?)", jobId)
					if (jobId === "first") {
						await schedule("second", nowMs)
					}
				},
			}),
		state: async () => ({
			ran: sqlAll(sql, "SELECT job_id FROM ran ORDER BY seq").map(({ job_id }) => job_id),
			alarm: await storage.getAlarm(),
		}),
	}
}

class StorageLimitsObject extends Cloudflare.DurableObject<StorageLimitsObject>()(
	"StorageLimitsObject",
	Effect.map(Cloudflare.DurableObjectState, ({ raw }) =>
		Effect.sync(() => {
			const sql = wrapDurableObjectSql(raw.storage)
			const jobs = makeJobs(sql, raw.storage)
			return {
				alarm: () =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.asVoid(Effect.promise(() => jobs.run(nowMs))),
					),
				schedule: (jobId: string, delayMs: number) =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(() => jobs.schedule(jobId, nowMs + delayMs)),
					),
				jobs: () => Effect.promise(() => jobs.state()),
				nestTransactions: () => Effect.sync(() => nestTransactions(sql)),
				storedItems: () => Effect.sync(() => storedItems(sql)),
				keepProgress: () => Effect.sync(() => keepProgress(sql)),
				readProgress: () => Effect.sync(() => readProgress(sql)),
				storeTree: () => Effect.promise(() => storeTree(sql)),
				searchNames: () => Effect.sync(() => searchNames(sql)),
				claimTurns: () => Effect.sync(() => claimTurns(sql)),
				filterEvents: () => Effect.promise(() => filterEvents(sql)),
				readTree: () => Effect.promise(() => readTree(sql)),
			}
		}),
	),
) {}

export class StorageLimitsWorker extends Cloudflare.Worker<StorageLimitsWorker, WorkerFixture>()(
	"StorageLimitsWorker",
) {}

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
					case "/alarms/write":
						return HttpServerResponse.jsonUnsafe(
							yield* object("waiting-alarm").schedule("later", 3_600_000),
						)
					case "/alarms/start":
						return HttpServerResponse.jsonUnsafe(yield* object("busy-alarm").schedule("first", 100))
					case "/alarms/busy":
						return HttpServerResponse.jsonUnsafe(yield* object("busy-alarm").jobs())
					case "/alarms/waiting":
						return HttpServerResponse.jsonUnsafe(yield* object("waiting-alarm").jobs())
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
					case "/lists/search":
						return HttpServerResponse.jsonUnsafe(yield* object("lists").searchNames())
					case "/claims/start":
						return HttpServerResponse.jsonUnsafe(yield* object("claims").claimTurns())
					case "/events/filter":
						return HttpServerResponse.jsonUnsafe(yield* object("events").filterEvents())
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}).pipe(Effect.orDie),
		}
	}),
)
