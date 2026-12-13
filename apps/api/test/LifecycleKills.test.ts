import { ARCHIVED, DELETED } from "@checkfu/domain/Listing"
import { Harness, SessionId } from "@checkfu/domain/Session"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { LIFECYCLE_KILL_URL_ENV } from "../src/LifecycleBoundary.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeSessionObjectController } from "../src/Session/Session.do.ts"
import type { SessionObjectController, SessionTeardownService } from "../src/Session/Session.do.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import { SessionEventBusLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import type { SessionRunnerService } from "../src/Session/SessionRunner.ts"
import {
	MAX_INLINE_TOOL_RESULT_BYTES,
	sessionDepCacheArchiveKey,
	sessionDepCachePrefix,
} from "../src/Session/SessionStore.ts"
import type { SessionSpilloverR2Port } from "../src/Session/SessionStore.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"
import { startKillSwitch } from "./helpers/KillSwitch.ts"
import type { BoundaryTarget, KillSwitch } from "./helpers/KillSwitch.ts"

const WORKSPACE_ID = WorkspaceId.make("ws_kills")
const RUNTIME_JSON = JSON.stringify({
	harness: "pi",
	model: { id: "openai/gpt-4o-mini" },
	generation: 1,
})
const KEPT_REF = "refs/heads/kept"
const HOUR_MS = 3_600_000

interface Process {
	readonly runner: SessionRunnerService
	readonly sessions: SessionClientService
}

// Everything that outlives a process: each object's SQLite file, R2, platform alarms, and the
// remote runtime state (Pi conversations, running turns, workspaces) the teardown calls change.
const makeWorld = () => {
	let clock = 1_700_000_000_000
	const now = () => clock
	const files = new Map<string, ReturnType<typeof makeTestDoSql>>()
	const alarms = new Map<string, number>()
	const r2 = new Map<string, Uint8Array>()
	const tenants = makeTenantClientMemory(now)
	const repos = makeRepoClientMemory(now)
	const remote = {
		conversations: new Set<string>(),
		turns: new Set<string>(),
		workspaces: new Set<string>(),
	}
	const spillover: SessionSpilloverR2Port = {
		put: async (key, bytes) => {
			r2.set(key, new Uint8Array(bytes))
		},
		get: async (key) => r2.get(key) ?? null,
		delete: async (key) => {
			r2.delete(key)
		},
		list: async ({ prefix }) => ({
			keys: [...r2.keys()].filter((key) => key.startsWith(prefix)).toSorted(),
			truncated: false,
		}),
		deleteMany: async (keys) => {
			for (const key of keys) {
				r2.delete(key)
			}
		},
	}
	const teardown: SessionTeardownService = {
		interrupt: ({ session_id, turn }) =>
			Effect.sync(() => {
				remote.turns.delete(`${session_id}:${turn}`)
			}),
		eraseSession: ({ session_id, generation }) =>
			Effect.sync(() => {
				for (let index = 0; index <= generation; index += 1) {
					remote.conversations.delete(`${session_id}#${index}`)
				}
				remote.workspaces.delete(session_id)
			}),
		discardWorkspace: ({ session_id }) =>
			Effect.sync(() => {
				remote.workspaces.delete(session_id)
			}),
	}

	// A process: fresh objects and a fresh runner over the durable state above. A killed process
	// is dropped as is; its parked fiber never runs again and no finalizer of it ever runs.
	const boot = async (): Promise<Process> => {
		const controllers = new Map<string, SessionObjectController>()
		const sessions: SessionClientService = {
			forSession: (sessionId) => {
				let controller = controllers.get(sessionId)
				if (controller === undefined) {
					let file = files.get(sessionId)
					if (file === undefined) {
						file = makeTestDoSql()
						files.set(sessionId, file)
					}
					controller = makeSessionObjectController({
						sql: file.sql,
						alarmPlatform: {
							setAlarm: (at) => {
								alarms.set(sessionId, at)
							},
							deleteAlarm: () => {
								alarms.delete(sessionId)
							},
						},
						now,
						spillover,
						tenants: tenants.service,
						repos: repos.service,
						sessionClient: sessions,
						teardown,
						runEffect: run,
					})
					controllers.set(sessionId, controller)
				}
				return controller
			},
		}
		const services = await Effect.runPromise(
			Layer.buildWithScope(
				SessionRunnerLive.pipe(
					Layer.provide([
						Layer.succeed(SessionClient, sessions),
						tenants.layer,
						repos.layer,
						SessionEventBusLive,
						Layer.succeed(Harness, {
							runTurn: () => Effect.never,
							interrupt: () => Effect.void,
							storeRepositoryToken: () => Effect.void,
							discardWorkspace: () => Effect.void,
							eraseSession: () => Effect.void,
						}),
					]),
				),
				Scope.makeUnsafe(),
			),
		)
		return { runner: Context.get(services, SessionRunner), sessions }
	}

	// Runs every due alarm, an hour of retry backoff apart, until no object has one left.
	const drainAlarms = async (process: Process): Promise<void> => {
		for (let round = 0; round < 40 && alarms.size > 0; round += 1) {
			clock += 2 * HOUR_MS
			for (const sessionId of Array.from(alarms.keys())) {
				await (process.sessions.forSession(sessionId) as SessionObjectController).fireAlarm(clock)
			}
		}
		expect([...alarms.keys()], "objects still holding alarms").toEqual([])
	}

	const tableRows = (sessionId: string): Readonly<Record<string, number>> => {
		const file = files.get(sessionId)
		if (file === undefined) {
			return {}
		}
		const tables = file.db
			.prepare(
				"SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_meta'",
			)
			.all() as unknown as ReadonlyArray<{ readonly name: string }>
		return Object.fromEntries(
			tables
				.map(({ name }): readonly [string, number] => [
					name,
					(file.db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get() as { readonly c: number })
						.c,
				])
				.filter(([, count]) => count !== 0),
		)
	}

	return {
		now,
		advance: (ms: number) => {
			clock += ms
		},
		files,
		alarms,
		r2,
		tenants,
		repos,
		remote,
		boot,
		drainAlarms,
		tableRows,
	}
}

type World = ReturnType<typeof makeWorld>

// The kill switch reaches the code under test through its own config, never through process.env:
// the default provider reads the environment once per process, and other test files share it.
let killConfig = ConfigProvider.fromEnv({ env: {} })
const run = <A>(effect: Effect.Effect<A>) =>
	Effect.runPromise(effect.pipe(Effect.provideService(ConfigProvider.ConfigProvider, killConfig)))

// A session mid-turn on its second runtime generation, with work committed to its repo branch and
// harness home, a spilled event, a dependency archive, and live remote state to tear down.
const seedRunningSession = async (world: World, process: Process, sessionId: SessionId) => {
	await run(
		process.runner.openSession({
			session_id: sessionId,
			workspace_id: WORKSPACE_ID,
			agent_id: "agnt_kills",
			agent_version: 1,
			environment_id: "env_kills",
			harness: "pi",
			model: "openai/gpt-4o-mini",
			title: "Kill me",
			metadata_json: "{}",
			resources: [],
			mcp_server_credentials: [],
			machine_credentials: [],
			vault_ids: [],
		}),
	)
	const stub = process.sessions.forSession(sessionId)
	const meta = await run(stub.getMeta())
	const repo = world.repos.service.forLineage(meta.lineageId)
	await run(repo.init(WORKSPACE_ID, meta.lineageId))
	for (const ref of [meta.refName, meta.harnessHomeRef, KEPT_REF]) {
		await run(
			repo.applyFileChanges({
				refName: ref,
				author: "agent",
				message: ref,
				writes: [{ path: `${ref.replaceAll("/", "_")}.txt`, bytes: new TextEncoder().encode(ref) }],
			}),
		)
	}
	await run(stub.patchDetails({ runtime_json: RUNTIME_JSON }))
	await run(stub.applyAction({ type: "start_turn", runId: "run_kills_1" }))
	await run(
		stub.appendEvent({
			eventId: "evt_kills_big",
			turn: 1,
			type: "agent.tool_result",
			payload: { output: "z".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 1024) },
		}),
	)
	world.r2.set(sessionDepCacheArchiveKey(WORKSPACE_ID, sessionId), new Uint8Array([1]))
	world.r2.set(`${sessionDepCachePrefix(WORKSPACE_ID, sessionId)}layer`, new Uint8Array([2]))
	world.remote.conversations.add(`${sessionId}#0`)
	world.remote.conversations.add(`${sessionId}#1`)
	world.remote.turns.add(`${sessionId}:1`)
	world.remote.workspaces.add(sessionId)
	return meta
}

const remoteStateOf = (world: World, sessionId: string) => ({
	conversations: [...world.remote.conversations].filter((key) => key.startsWith(sessionId)),
	turns: [...world.remote.turns].filter((key) => key.startsWith(sessionId)),
	workspaces: [...world.remote.workspaces].filter((key) => key === sessionId),
})

const listingStatus = (world: World, sessionId: string) =>
	(
		world.tenants
			.dbFor(WORKSPACE_ID)
			.prepare("SELECT status FROM listing WHERE kind = 'session' AND id = ?")
			.get(sessionId) as { readonly status: number } | undefined
	)?.status

interface Operation {
	readonly name: "archive" | "delete"
	readonly act: (process: Process, sessionId: SessionId) => Effect.Effect<unknown>
	readonly assertConverged: (
		world: World,
		process: Process,
		sessionId: SessionId,
		meta: { readonly lineageId: string },
	) => Promise<void>
}

const operations: ReadonlyArray<Operation> = [
	{
		name: "archive",
		act: (process, sessionId) => process.runner.archiveSession(sessionId, WORKSPACE_ID),
		assertConverged: async (world, process, sessionId) => {
			const snapshot = await run(process.sessions.forSession(sessionId).getSnapshot())
			expect(snapshot?.details.archived).toBe(true)
			expect(snapshot?.state.status).toBe("terminated")
			const events = await run(process.sessions.forSession(sessionId).listEvents({ limit: 50 }))
			expect(events.data.map(({ type }) => type)).toContain("session.archived")
			expect(listingStatus(world, sessionId)).toBe(ARCHIVED)
			// Archiving keeps the conversations; it only stops the turn and frees the workspace.
			expect(remoteStateOf(world, sessionId)).toEqual({
				conversations: [`${sessionId}#0`, `${sessionId}#1`],
				turns: [],
				workspaces: [],
			})
		},
	},
	{
		name: "delete",
		act: (process, sessionId) => process.runner.deleteSession(sessionId, WORKSPACE_ID),
		assertConverged: async (world, process, sessionId, meta) => {
			expect(world.tableRows(sessionId), "rows left in the SessionDO").toEqual({})
			expect(await run(process.sessions.forSession(sessionId).getSnapshot())).toBeNull()
			expect(listingStatus(world, sessionId)).toBe(DELETED)
			expect(
				await run(world.tenants.service.directory.lookupSessionDirectory(sessionId)),
			).toBeNull()
			const refs = world.repos
				.storeFor(meta.lineageId)
				.listRefs()
				.map(({ refName }) => refName)
			expect(refs).toEqual([KEPT_REF])
			expect([...world.r2.keys()].filter((key) => key.includes(sessionId))).toEqual([])
			expect(remoteStateOf(world, sessionId)).toEqual({
				conversations: [],
				turns: [],
				workspaces: [],
			})
		},
	},
]

describe("lifecycle operations killed at every cross-object boundary", () => {
	let killSwitch: KillSwitch
	beforeAll(async () => {
		killSwitch = await startKillSwitch()
		killConfig = ConfigProvider.fromEnv({ env: { [LIFECYCLE_KILL_URL_ENV]: killSwitch.url } })
	})
	afterAll(async () => {
		await killSwitch.close()
	})

	// The boundaries an uninterrupted run reaches, each of which the kill matrix below cuts.
	const boundariesOf = async (operation: Operation) => {
		const world = makeWorld()
		const process = await world.boot()
		const sessionId = SessionId.make(`sesn_trace_${operation.name}`)
		const meta = await seedRunningSession(world, process, sessionId)
		killSwitch.reset()
		await run(operation.act(process, sessionId))
		const targets = killSwitch.targetsFor(sessionId)
		await world.drainAlarms(process)
		await operation.assertConverged(world, process, sessionId, meta)
		return targets
	}

	const expected = {
		archive: ["archive.webhook", "archive.tenant_index", "archive.interrupt", "archive.discard"],
		delete: [
			"delete.archive",
			"archive.webhook",
			"archive.tenant_index",
			"delete.interrupt",
			"delete.erase_runtime",
			"delete.automations",
			"delete.tenant_listing",
			"delete.tenant_directory",
			"delete.repo_refs",
			"delete.r2",
		],
	}

	for (const operation of operations) {
		it(`${operation.name} converges after a kill at each boundary`, async () => {
			const targets = await boundariesOf(operation)
			expect(targets.map(({ boundary }) => boundary)).toEqual(expected[operation.name])
			for (const [index, target] of targets.entries()) {
				const world = makeWorld()
				const first = await world.boot()
				const sessionId = SessionId.make(`sesn_kill_${operation.name}_${index}`)
				const meta = await seedRunningSession(world, first, sessionId)
				killSwitch.reset()
				const aimed: BoundaryTarget = { ...target, session_id: sessionId }
				const held = killSwitch.hold([aimed])
				const outcome = run(operation.act(first, sessionId)).then(
					() => "finished" as const,
					() => "failed" as const,
				)
				expect(await Promise.race([held.then(() => "held" as const), outcome])).toBe("held")
				killSwitch.reset()
				const second = await world.boot()
				await world.drainAlarms(second)
				await operation.assertConverged(world, second, sessionId, meta)
			}
		})
	}
})
