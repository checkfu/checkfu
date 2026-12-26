import { ARCHIVED, DELETED, LISTED } from "@checkfu/domain/Listing"
import { Harness, SessionId } from "@checkfu/domain/Session"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { LIFECYCLE_KILL_URL_ENV } from "../src/LifecycleBoundary.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeSessionObjectController } from "../src/Session/Session.do.ts"
import type { SessionObjectController, SessionTeardownService } from "../src/Session/Session.do.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import { SessionEventBusRemoteLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import type { SessionRunnerService } from "../src/Session/SessionRunner.ts"
import { sessionDepCacheArchiveKey, sessionDepCachePrefix } from "../src/Session/SessionDepCache.ts"
import {
	MAX_INLINE_TOOL_RESULT_BYTES,
	sessionSpilloverPrefix,
} from "../src/Session/SessionStore.ts"
import type { SessionSpilloverR2Port } from "../src/Session/SessionStore.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import type { WorkspaceModelUnset } from "../src/Workspaces/WorkspaceModels.ts"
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
// How often the fanout refuses a webhook: always from the request, and the first N times from the
// session object's own retries.
interface WebhookFaults {
	readonly fromRequest: boolean
	fromObject: number
}

const makeWorld = (faults: WebhookFaults = { fromRequest: false, fromObject: 0 }) => {
	let clock = 1_700_000_000_000
	const now = () => clock
	const files = new Map<string, ReturnType<typeof makeTestDoSql>>()
	const alarms = new Map<string, number>()
	const r2 = new Map<string, Uint8Array>()
	const tenants = makeTenantClientMemory(now)
	const repos = makeRepoClientMemory(now)
	// Webhook deliveries the fanout accepted, by event id; like the remote objects, they outlive kills.
	const webhooks = new Map<
		string,
		{ readonly type: string; readonly resource: string; readonly turn: number | undefined }
	>()
	const published: Array<string> = []
	const fanout = (failing: () => boolean): WebhookEvents["Service"] => ({
		publish: (event) =>
			Effect.suspend(() => {
				if (failing()) {
					return Effect.die(new Error("The webhook fanout is unavailable."))
				}
				published.push(event.event_id)
				webhooks.set(event.event_id, {
					type: event.event_type,
					resource: event.resource_id,
					turn: event.turn,
				})
				return Effect.void
			}),
	})
	const requestFanout = fanout(() => faults.fromRequest)
	const objectFanout = fanout(() => {
		if (faults.fromObject > 0) {
			faults.fromObject -= 1
			return true
		}
		return false
	})
	const remote = {
		conversations: new Set<string>(),
		turns: new Set<string>(),
		workspaces: new Set<string>(),
		interruptHangs: false,
		machineReachable: true,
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
			Effect.suspend(() => {
				if (remote.interruptHangs) {
					return Effect.never
				}
				remote.turns.delete(`${session_id}:${turn}`)
				return Effect.void
			}),
		eraseSession: ({ session_id, generation }) =>
			Effect.sync(() => {
				for (let index = 0; index <= generation; index += 1) {
					remote.conversations.delete(`${session_id}#${index}`)
				}
			}),
		discardWorkspace: ({ session_id }) =>
			Effect.suspend(() => {
				if (!remote.machineReachable) {
					return Effect.die(new Error("No runner is polling."))
				}
				remote.workspaces.delete(session_id)
				return Effect.void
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
						webhookEvents: objectFanout,
						runEffect: run,
					})
					void controller.resume(now())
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
						SessionEventBusRemoteLive.pipe(Layer.provide(Layer.succeed(SessionClient, sessions))),
						Layer.succeed(WebhookEvents, requestFanout),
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
		webhooks,
		published,
		boot,
		drainAlarms,
		tableRows,
	}
}

type World = ReturnType<typeof makeWorld>

// The kill switch reaches the code under test through its own config, never through process.env:
// the default provider reads the environment once per process, and other test files share it.
let killConfig = ConfigProvider.fromEnv({ env: {} })
const run = <A, E>(effect: Effect.Effect<A, E>) =>
	Effect.runPromise(effect.pipe(Effect.provideService(ConfigProvider.ConfigProvider, killConfig)))

// A session mid-turn on its second runtime generation, with work committed to its repo branch and
// harness home, a spilled event, a dependency archive, and live remote state to tear down.
const openInput = (sessionId: SessionId) => ({
	session_id: sessionId,
	workspace_id: WORKSPACE_ID,
	agent_id: "agnt_kills",
	agent_version: 1,
	environment_id: "env_kills",
	harness: "pi",
	agent_default_model_spend_limit_micro_usd: null,
	model: "openai/gpt-4o-mini",
	title: "Kill me",
	metadata_json: "{}",
	resources: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	vault_ids: [],
})

const imageOf = (sessionId: SessionId) => `file_image_${sessionId}`

const seedRunningSession = async (world: World, process: Process, sessionId: SessionId) => {
	await run(process.runner.openSession(openInput(sessionId)))
	const stub = process.sessions.forSession(sessionId)
	const meta = await run(stub.getMeta())
	const repo = world.repos.service.forLineage(meta.lineageId)
	await run(repo.init(WORKSPACE_ID, meta.lineageId))
	let headCommitId: string | null = null
	for (const ref of [meta.refName, meta.harnessHomeRef, KEPT_REF]) {
		const applied = await run(
			repo.applyFileChanges({
				refName: ref,
				author: "agent",
				message: ref,
				writes: [{ path: `${ref.replaceAll("/", "_")}.txt`, bytes: new TextEncoder().encode(ref) }],
			}),
		)
		if (ref === meta.refName) {
			headCommitId = applied.commit.commitId
		}
	}
	await run(stub.patchDetails({ runtime_json: RUNTIME_JSON }))
	await run(stub.applyAction({ type: "start_turn", runId: "run_kills_1" }))
	await run(
		stub.appendEvent({
			eventId: "evt_kills_big",
			turn: 1,
			type: "agent.tool_result",
			payload: { output: "z".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 1024) },
			commitId: headCommitId,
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

const refsOf = (world: World, lineageId: string) =>
	world.repos
		.storeFor(lineageId)
		.listRefs()
		.map(({ refName }) => refName)
		.toSorted()

const directoryOf = (world: World, sessionId: string) =>
	run(world.tenants.service.directory.lookupSessionDirectory(sessionId))

const sourceOf = (sessionId: SessionId) => SessionId.make(`${sessionId}_src`)
const forkRefOf = (sessionId: SessionId) => `refs/heads/fork/${sessionId}`

interface Prepared {
	readonly lineageId: string
}

interface Operation {
	readonly name: "archive" | "create" | "delete" | "fork"
	readonly prepare: (world: World, process: Process, sessionId: SessionId) => Promise<Prepared>
	readonly act: (
		process: Process,
		sessionId: SessionId,
	) => Effect.Effect<unknown, WorkspaceModelUnset>
	// `killedAt` is the boundary the operation died at, or undefined for an uninterrupted run.
	readonly assertConverged: (
		world: World,
		process: Process,
		sessionId: SessionId,
		prepared: Prepared,
		killedAt: string | undefined,
	) => Promise<void>
}

const terminatedWebhooksOf = (world: World, sessionId: string) =>
	[...world.webhooks.values()].filter(
		({ type, resource }) => type === "session.status_terminated" && resource === sessionId,
	).length

const expectPublished = async (world: World, process: Process, sessionId: SessionId) => {
	const snapshot = await run(process.sessions.forSession(sessionId).getSnapshot())
	expect(snapshot?.details.title).toBe("Kill me")
	expect(listingStatus(world, sessionId)).toBe(LISTED)
	expect(await directoryOf(world, sessionId)).toMatchObject({ workspace_id: WORKSPACE_ID })
	expect([...world.alarms.keys()]).not.toContain(sessionId)
}

// A fork lives until its own object switches it to publishing; killed before that it is undone.
const PUBLISHING = new Set(["create.directory", "create.listing"])

const forkInput = (sessionId: SessionId) => ({
	source_session_id: sourceOf(sessionId),
	new_session_id: sessionId,
	workspace_id: WORKSPACE_ID,
	title: "Kill me",
})

const operations: ReadonlyArray<Operation> = [
	{
		name: "create",
		prepare: async (_world, _process, sessionId) => ({ lineageId: sessionId }),
		act: (process, sessionId) => process.runner.openSession(openInput(sessionId)),
		assertConverged: async (world, process, sessionId, _prepared, killedAt) => {
			if (killedAt !== "create.publish") {
				await expectPublished(world, process, sessionId)
				return
			}
			expect(world.tableRows(sessionId), "rows left in the undone session").toEqual({})
			expect(await directoryOf(world, sessionId)).toBeNull()
			// the request that was cut off can be sent again
			await run(process.runner.openSession(openInput(sessionId)))
			await world.drainAlarms(process)
			await expectPublished(world, process, sessionId)
		},
	},
	{
		name: "fork",
		prepare: async (world, process, sessionId) => {
			const source = sourceOf(sessionId)
			const meta = await seedRunningSession(world, process, source)
			// Forked between turns, so nothing but the fork keeps an alarm.
			await run(
				process.sessions
					.forSession(source)
					.applyAction({ type: "complete_turn", stopReason: "end_turn" }),
			)
			return { lineageId: meta.lineageId }
		},
		act: (process, sessionId) => process.runner.forkSession(forkInput(sessionId)),
		assertConverged: async (world, process, sessionId, prepared, killedAt) => {
			const source = sourceOf(sessionId)
			const sourceRefs = [KEPT_REF, `refs/harness-home/${source}`, "refs/heads/main"].toSorted()
			const sourceSpill = sessionSpilloverPrefix(WORKSPACE_ID, source)
			expect([...world.r2.keys()].some((key) => key.startsWith(sourceSpill))).toBe(true)
			expect(await run(process.sessions.forSession(source).getSnapshot())).not.toBeNull()
			const targetSpill = [...world.r2.keys()].filter((key) =>
				key.startsWith(sessionSpilloverPrefix(WORKSPACE_ID, sessionId)),
			)
			if (killedAt === undefined || PUBLISHING.has(killedAt)) {
				await expectPublished(world, process, sessionId)
				expect(world.files.get(sessionId)?.db).toBeDefined()
				expect((await run(process.sessions.forSession(sessionId).getLatestSeq())) > 0).toBe(true)
				expect(refsOf(world, prepared.lineageId)).toEqual(
					[...sourceRefs, forkRefOf(sessionId)].toSorted(),
				)
				expect(targetSpill).toHaveLength(1)
				return
			}
			expect(world.tableRows(sessionId), "rows left in the undone fork").toEqual({})
			expect(await run(process.sessions.forSession(sessionId).getSnapshot())).toBeNull()
			expect(listingStatus(world, sessionId)).toBeUndefined()
			expect(await directoryOf(world, sessionId)).toBeNull()
			expect(refsOf(world, prepared.lineageId)).toEqual(sourceRefs)
			expect(targetSpill).toEqual([])
			// The request that was cut off can be sent again, and its session is like any other.
			await run(process.runner.forkSession(forkInput(sessionId)))
			await world.drainAlarms(process)
			await expectPublished(world, process, sessionId)
			const tenant = world.tenants.service.forTenant(WORKSPACE_ID)
			const id = `file_output_${sessionId}`
			const reserved = await run(tenant.reserveFile({ id, workspace_id: WORKSPACE_ID }))
			const output = await run(
				tenant.createFile({
					id,
					workspace_id: WORKSPACE_ID,
					reservation: reserved.status === "reserved" ? reserved.reservation : 0,
					filename: "a.txt",
					content_type: "text/plain",
					size: 1,
					sha256: "0".repeat(64),
					origin_session_id: sessionId,
					origin_turn: 1,
					origin_path: "a.txt",
					expires_in_seconds: 0,
					internal: false,
				}),
			)
			expect(output.status).toBe("created")
		},
	},
	{
		name: "archive",
		prepare: async (world, process, sessionId) => seedRunningSession(world, process, sessionId),
		act: (process, sessionId) => process.runner.archiveSession(sessionId, WORKSPACE_ID),
		assertConverged: async (world, process, sessionId) => {
			const snapshot = await run(process.sessions.forSession(sessionId).getSnapshot())
			expect(snapshot?.details.archived).toBe(true)
			expect(snapshot?.state.status).toBe("terminated")
			const events = await run(process.sessions.forSession(sessionId).listEvents({ limit: 50 }))
			expect(events.data.map(({ type }) => type)).toContain("session.archived")
			expect(listingStatus(world, sessionId)).toBe(ARCHIVED)
			expect(terminatedWebhooksOf(world, sessionId)).toBe(1)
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
		prepare: async (world, process, sessionId) => {
			const tenant = world.tenants.service.forTenant(WORKSPACE_ID)
			const id = imageOf(sessionId)
			const reserved = await run(tenant.reserveFile({ id, workspace_id: WORKSPACE_ID }))
			await run(
				tenant.createFile({
					id,
					workspace_id: WORKSPACE_ID,
					reservation: reserved.status === "reserved" ? reserved.reservation : 0,
					filename: "image-1.png",
					content_type: "image/png",
					size: 1,
					sha256: "0".repeat(64),
					origin_session_id: "",
					origin_turn: 0,
					origin_path: "",
					expires_in_seconds: 0,
					internal: false,
					image_of_session: sessionId,
				}),
			)
			return seedRunningSession(world, process, sessionId)
		},
		act: (process, sessionId) => process.runner.deleteSession(sessionId, WORKSPACE_ID),
		assertConverged: async (world, process, sessionId, prepared, killedAt) => {
			// A deleted session leaves only the tombstone that keeps its ID from being used again.
			expect(world.tableRows(sessionId), "rows left in the SessionDO").toEqual({
				session_tombstone: 1,
			})
			// Killed before it archived, the session never terminated, so there is nothing to announce.
			expect(terminatedWebhooksOf(world, sessionId)).toBe(killedAt === "delete.archive" ? 0 : 1)
			const image = await run(
				world.tenants.service.forTenant(WORKSPACE_ID).getFile(imageOf(sessionId)),
			)
			expect(image?.status).toBe("deleted")
			expect(await run(process.sessions.forSession(sessionId).getSnapshot())).toBeNull()
			expect(listingStatus(world, sessionId)).toBe(DELETED)
			expect(await directoryOf(world, sessionId)).toBeNull()
			expect(refsOf(world, prepared.lineageId)).toEqual([KEPT_REF])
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
		const prepared = await operation.prepare(world, process, sessionId)
		killSwitch.reset()
		await run(operation.act(process, sessionId))
		const targets = killSwitch.targetsFor(sessionId)
		await world.drainAlarms(process)
		await operation.assertConverged(world, process, sessionId, prepared, undefined)
		return targets
	}

	const expected = {
		create: ["create.publish", "create.directory", "create.listing"],
		fork: [
			"fork.init",
			"fork.ref",
			"fork.import",
			"fork.publish",
			"create.directory",
			"create.listing",
		],
		archive: ["archive.webhook", "archive.tenant_index", "archive.interrupt", "archive.discard"],
		delete: [
			"delete.archive",
			"archive.webhook",
			"archive.tenant_index",
			"delete.interrupt",
			"delete.erase_runtime",
			"delete.automations",
			"delete.tenant_listing",
			"delete.tenant_images",
			"delete.tenant_directory",
			"delete.machine",
			"delete.repo_refs",
			"delete.r2",
			"delete.outbox",
		],
	}

	for (const operation of operations) {
		// Each boundary boots two processes over fresh objects, which a loaded runner takes seconds over.
		it(
			`${operation.name} converges after a kill at each boundary`,
			{ timeout: 60_000 },
			async () => {
				const targets = await boundariesOf(operation)
				expect(targets.map(({ boundary }) => boundary)).toEqual(expected[operation.name])
				for (const [index, target] of targets.entries()) {
					const world = makeWorld()
					const first = await world.boot()
					const sessionId = SessionId.make(`sesn_kill_${operation.name}_${index}`)
					const prepared = await operation.prepare(world, first, sessionId)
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
					await operation.assertConverged(world, second, sessionId, prepared, target.boundary)
				}
			},
		)
	}

	it("deletes what a session stored while its machine is out of reach, and ends once the machine is gone", async () => {
		const world = makeWorld()
		const first = await world.boot()
		const sessionId = SessionId.make("sesn_machine_offline")
		const deletion = operations.find(({ name }) => name === "delete")
		if (deletion === undefined) {
			throw new Error("There is no delete operation.")
		}
		const prepared = await deletion.prepare(world, first, sessionId)
		killSwitch.reset()
		world.remote.machineReachable = false
		await run(deletion.act(first, sessionId))
		const tenant = world.tenants.service.forTenant(WORKSPACE_ID)
		const expectOnlyTheMachineLeft = async () => {
			expect((await run(tenant.getFile(imageOf(sessionId))))?.status).toBe("deleted")
			expect(listingStatus(world, sessionId)).toBe(DELETED)
			expect(await directoryOf(world, sessionId)).toBeNull()
			expect(refsOf(world, prepared.lineageId)).toEqual([KEPT_REF])
			expect([...world.r2.keys()].filter((key) => key.includes(sessionId))).toEqual([])
			expect(remoteStateOf(world, sessionId)).toEqual({
				conversations: [],
				turns: [],
				workspaces: [sessionId],
			})
		}
		await expectOnlyTheMachineLeft()

		const second = await world.boot()
		for (let round = 0; round < 3; round += 1) {
			world.advance(2 * HOUR_MS)
			await (second.sessions.forSession(sessionId) as SessionObjectController).fireAlarm(
				world.now(),
			)
			await expectOnlyTheMachineLeft()
			expect([...world.alarms.keys()]).toContain(sessionId)
		}

		// The machine's last work comes back after everything else is gone.
		const id = `file_late_${sessionId}`
		const reserved = await run(tenant.reserveFile({ id, workspace_id: WORKSPACE_ID }))
		const late = await run(
			tenant.createFile({
				id,
				workspace_id: WORKSPACE_ID,
				reservation: reserved.status === "reserved" ? reserved.reservation : 0,
				filename: "a.txt",
				content_type: "text/plain",
				size: 1,
				sha256: "0".repeat(64),
				origin_session_id: sessionId,
				origin_turn: 1,
				origin_path: "a.txt",
				expires_in_seconds: 0,
				internal: false,
			}),
		)
		expect(late.status).toBe("session_deleted")
		world.r2.set(`${sessionSpilloverPrefix(WORKSPACE_ID, sessionId)}late.json`, new Uint8Array(1))
		await run(
			world.repos.service.forLineage(prepared.lineageId).applyFileChanges({
				refName: `refs/harness-home/${sessionId}`,
				author: "agent",
				message: "late",
				writes: [{ path: "late.txt", bytes: new Uint8Array(1) }],
			}),
		)

		world.remote.machineReachable = true
		const third = await world.boot()
		await world.drainAlarms(third)
		await deletion.assertConverged(world, third, sessionId, prepared, undefined)
		expect(world.published).toHaveLength(new Set(world.published).size)
	})

	it("keeps the listing of a fork that is sent again while the cut one is being cleaned up", async () => {
		const world = makeWorld()
		const first = await world.boot()
		const fork = SessionId.make("sesn_fork_again")
		await seedRunningSession(world, first, sourceOf(fork))
		await run(
			first.sessions
				.forSession(sourceOf(fork))
				.applyAction({ type: "complete_turn", stopReason: "end_turn" }),
		)
		killSwitch.reset()
		const held = killSwitch.hold([{ boundary: "fork.publish", session_id: fork, occurrence: 1 }])
		void run(first.runner.forkSession(forkInput(fork))).catch(() => {})
		await held
		killSwitch.reset()

		const second = await world.boot()
		const again = () =>
			run(second.runner.forkSession(forkInput(fork))).then(
				() => true,
				() => false,
			)
		const { service } = world.tenants
		const { forTenant } = service
		const duringConfirm: Array<boolean> = []
		const confirming = vi.spyOn(service, "forTenant").mockImplementation((id) => {
			const tenant = forTenant(id)
			return {
				...tenant,
				confirmSessionCleanup: (...input) =>
					Effect.andThen(
						Effect.promise(async () => {
							duringConfirm.push(await again())
						}),
						tenant.confirmSessionCleanup(...input),
					),
			}
		})
		await world.drainAlarms(second)
		confirming.mockRestore()
		expect(duringConfirm).toEqual([false])
		expect(await again()).toBe(true)
		await world.drainAlarms(second)
		await expectPublished(world, second, fork)
	})

	it("starts a subagent on the retry after its session was cut before it was published", async () => {
		const world = makeWorld()
		const parent = SessionId.make("sesn_kill_parent")
		const start = (process: Process) =>
			run(
				sessionSubagent(
					parent,
					1,
					0,
					JSON.stringify({ op: "start", task: "List the files." }),
				).pipe(
					Effect.provide([
						Layer.succeed(SessionClient, process.sessions),
						Layer.succeed(SessionRunner, process.runner),
						world.tenants.layer,
					]),
				),
			)
		const first = await world.boot()
		await run(first.runner.openSession(openInput(parent)))
		await run(
			first.sessions.forSession(parent).applyAction({ type: "start_turn", runId: "run_parent" }),
		)
		killSwitch.reset()
		const cut = Promise.withResolvers<SessionId>()
		void start({
			...first,
			runner: {
				...first.runner,
				openSession: (input) =>
					Effect.andThen(
						Effect.promise(async () => {
							void killSwitch
								.hold([{ boundary: "create.publish", session_id: input.session_id, occurrence: 1 }])
								.then(() => cut.resolve(input.session_id))
						}),
						first.runner.openSession(input),
					),
			},
		}).catch(() => {})
		const child = await cut.promise
		killSwitch.reset()

		const second = await world.boot()
		expect(JSON.stringify(await start(second))).toContain(child)
		world.advance(600_000)
		await (second.sessions.forSession(child) as SessionObjectController).fireAlarm(world.now())
		const events = await run(second.sessions.forSession(child).listEvents({ limit: 10 }))
		expect(events.data.map(({ type }) => type)).toContain("user.message")
		expect(listingStatus(world, child)).toBe(LISTED)
	})

	type ParentEnd = "archived" | "deleted" | "interrupted"
	const endParent = async (process: Process, parent: SessionId, end: ParentEnd): Promise<void> => {
		switch (end) {
			case "archived":
				await run(process.runner.archiveSession(parent, WORKSPACE_ID))
				return
			case "deleted":
				await run(process.runner.deleteSession(parent, WORKSPACE_ID))
				return
			case "interrupted":
				await run(
					process.runner.sendUserInterrupt({ session_id: parent, workspace_id: WORKSPACE_ID }),
				)
		}
	}
	const startSubagentWith = (world: World, process: Process, parent: SessionId) =>
		run(
			sessionSubagent(parent, 1, 0, JSON.stringify({ op: "start", task: "List the files." })).pipe(
				Effect.provide([
					Layer.succeed(SessionClient, process.sessions),
					Layer.succeed(SessionRunner, process.runner),
					world.tenants.layer,
				]),
			),
		)
	const bootParent = async (name: string) => {
		const world = makeWorld()
		const process = await world.boot()
		const parent = SessionId.make(`sesn_parent_${name}`)
		await run(process.runner.openSession(openInput(parent)))
		await run(
			process.sessions.forSession(parent).applyAction({ type: "start_turn", runId: "run_parent" }),
		)
		return { world, process, parent }
	}

	it.each(["archived", "deleted", "interrupted"] as const)(
		"gives a subagent no task when its parent is %s before the subagent opens",
		async (end) => {
			const { world, process, parent } = await bootParent(end)
			let child: SessionId | undefined
			const reply = await startSubagentWith(
				world,
				{
					...process,
					runner: {
						...process.runner,
						openSession: (input) => {
							child = input.session_id
							return Effect.andThen(
								Effect.promise(() => endParent(process, parent, end)),
								process.runner.openSession(input),
							)
						},
					},
				},
				parent,
			)
			if (child === undefined) {
				throw new Error("No subagent was opened")
			}
			const stub = process.sessions.forSession(child)
			const events = await run(stub.listEvents({ limit: 10 }))
			expect(events.data.map(({ type }) => type)).not.toContain("user.message")
			expect(await run(stub.getSnapshot())).toMatchObject({
				details: { archived: true },
				state: { status: "terminated", turn: 0 },
			})
			expect(reply).toMatchObject({ is_error: true })
		},
	)

	it("leaves a subagent that has its task running when a repeated start finds the parent interrupted", async () => {
		const { world, process, parent } = await bootParent("repeat")
		const { subagent_session_id: started } = await startSubagentWith(world, process, parent)
		const child = SessionId.make(started ?? "")
		await startSubagentWith(
			world,
			{
				...process,
				runner: {
					...process.runner,
					getSession: (id, workspaceId) =>
						Effect.andThen(
							id === child
								? Effect.promise(() => endParent(process, parent, "interrupted"))
								: Effect.void,
							process.runner.getSession(id, workspaceId),
						),
				},
			},
			parent,
		)
		expect(await run(process.sessions.forSession(child).getSnapshot())).toMatchObject({
			details: { archived: false },
			state: { turn: 1 },
		})
	})

	it("lists a session as archived while the call that stops its turn hangs", async () => {
		const world = makeWorld()
		const first = await world.boot()
		const sessionId = SessionId.make("sesn_kill_hanging_interrupt")
		await seedRunningSession(world, first, sessionId)
		killSwitch.reset()
		const held = killSwitch.hold([
			{ boundary: "archive.tenant_index", session_id: sessionId, occurrence: 1 },
		])
		void run(first.runner.archiveSession(sessionId, WORKSPACE_ID)).catch(() => {})
		await held
		killSwitch.reset()

		world.remote.interruptHangs = true
		const second = await world.boot()
		world.advance(HOUR_MS)
		void (second.sessions.forSession(sessionId) as SessionObjectController).fireAlarm(world.now())
		await expect.poll(() => listingStatus(world, sessionId)).toBe(ARCHIVED)
	})

	for (const operation of operations.filter(
		({ name }) => name === "archive" || name === "delete",
	)) {
		it(`${operation.name} retries its terminated webhook until the fanout takes it`, async () => {
			const world = makeWorld({ fromRequest: true, fromObject: 2 })
			const process = await world.boot()
			const sessionId = SessionId.make(`sesn_webhook_${operation.name}`)
			const prepared = await operation.prepare(world, process, sessionId)
			await run(operation.act(process, sessionId))
			expect(terminatedWebhooksOf(world, sessionId)).toBe(0)
			await world.drainAlarms(process)
			await operation.assertConverged(world, process, sessionId, prepared, undefined)
			// An archive is a person's act, also in the middle of a turn that an Automation asked for.
			expect(
				[...world.webhooks.values()].find(({ type }) => type === "session.status_terminated")?.turn,
			).toBeUndefined()
		})
	}
})
