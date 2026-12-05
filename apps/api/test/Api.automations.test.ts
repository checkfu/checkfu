import { CREDENTIAL_FORMAT_HEADER } from "@checkfu/sdk/CredentialRepresentation"
import {
	AutomationCapacity,
	MAX_LIVE_AUTOMATIONS,
} from "@checkfu/domain/Automation/AutomationCapacity.aggregate"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import {
	ArchiveAgentIfCurrent,
	ArchiveAgentIfCurrentDecision,
	ArchiveEnvironmentIfCurrent,
	ArchiveEnvironmentIfCurrentDecision,
} from "@checkfu/domain/Automation/GuardedArchives"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { Internals } from "@alchemy.run/domain/Model"
import { Platform } from "@alchemy.run/domain/Platform"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import * as Effect from "effect/Effect"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { AutomationCapacityScope } from "../src/Http/AutomationCapacityScope.ts"
import { AUTOMATION_CAPACITY } from "@checkfu/domain/Automation/AutomationCapacity.id"
import { AutomationReadWaitTimeout } from "../src/Http/AutomationsHandlers.ts"
import { AutomationView } from "@checkfu/domain/Automation/AutomationView.view"
import { AutomationRunView } from "@checkfu/domain/Automation/AutomationRunView.view"
import type { AutomationSnapshot } from "@checkfu/domain/Automation/AutomationView.view"
import { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import { FireAutomation } from "@checkfu/domain/Automation/FireAutomation.command"
import { OpenAutomationSession } from "@checkfu/domain/Automation/OpenAutomationSession.command"
import { OpenAutomationSessionDecision } from "@checkfu/domain/Automation/OpenAutomationSession.decision"
import { BoundedAgentId, BoundedEnvironmentId } from "@checkfu/domain/Session/AdmitSession.command"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import { AutomationSlotReleased } from "@checkfu/domain/Automation/ReleaseAutomationSlot.command"
import * as Domain from "@alchemy.run/domain"
import * as Option from "effect/Option"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import {
	AUTH_HEADERS,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	never,
	HttpServerRequest.HttpServerRequest | RuntimeContext
>

interface AutomationBody {
	readonly id: string
	readonly type: string
	readonly name: string
	readonly description: string | null
	readonly updated_at: string
	readonly agent: { readonly id: string; readonly version: number | null }
	readonly environment_id: string
	readonly initial_events: ReadonlyArray<unknown>
	readonly schedule: {
		readonly type: string
		readonly expression: string
		readonly timezone: string
	}
	readonly status: string
	readonly pause_reason: string | null
	readonly revision: number
	readonly run_count: number
	readonly last_run_at: string | null
	readonly upcoming_runs_at: ReadonlyArray<string>
	readonly archived_at: string | null
}

interface RunBody {
	readonly id: string
	readonly type: string
	readonly automation_id: string
	readonly run: number
	readonly status: string
	readonly trigger: { readonly type: string }
	readonly agent: { readonly id: string; readonly version: number | null }
	readonly session_id: string | null
	readonly error: { readonly type: string; readonly message: string } | null
	readonly created_at?: string
	readonly first_turn?: { readonly status: string; readonly event_seq: number }
}

interface ErrorBody {
	readonly error: { readonly type: string; readonly message: string; readonly code?: string }
}

const weekdayMornings = { type: "cron", expression: "0 9 * * 1-5", timezone: "America/New_York" }
const message = (text: string) => [{ type: "user.message", content: [{ type: "text", text }] }]

let createKeys = 0

const call = <A>(
	apiFetch: ApiFetch,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
) =>
	Effect.gen(function* () {
		const keyed =
			method === "POST" && path === "/v1/automations" && !("idempotency-key" in headers)
				? { "idempotency-key": `test-create-${++createKeys}` }
				: {}
		const response = yield* sendRequest(apiFetch, {
			method,
			path,
			headers: { ...AUTH_HEADERS, [CREDENTIAL_FORMAT_HEADER]: "scoped", ...keyed, ...headers },
			...(body === undefined ? {} : { body }),
		})
		return {
			status: response.status,
			body: (yield* Effect.promise(() => response.json())) as A,
		}
	})

const prerequisites = (apiFetch: ApiFetch) =>
	Effect.gen(function* () {
		const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
			name: "Reporter",
			model: "gpt-4o-mini",
		})
		const environment = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
			name: "Cloud",
		})
		return { agentId: agent.body.id, environmentId: environment.body.id }
	})

const NOW = "2026-01-05T12:00:00.000Z"

const atNow = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
	Effect.clockWith((clock) =>
		Effect.provideService(effect, Clock.Clock, {
			currentTimeMillisUnsafe: () => Date.parse(NOW),
			currentTimeMillis: Effect.succeed(Date.parse(NOW)),
			currentTimeNanosUnsafe: () => BigInt(Date.parse(NOW)) * 1_000_000n,
			currentTimeNanos: Effect.succeed(BigInt(Date.parse(NOW)) * 1_000_000n),
			monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
			monotonicTimeNanos: clock.monotonicTimeNanos,
			sleep: (duration) => clock.sleep(duration),
		}),
	)

type Hosted = Layer.Success<ReturnType<typeof makePiDurableTestLayer>["layer"]>

const run = async <A>(
	body: (apiFetch: ApiFetch) => Effect.Effect<A, never, Hosted | Scope.Scope>,
	platform = InMemory.make({ now: () => Date.parse(NOW) }),
): Promise<A> => {
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model, context) =>
			makeAssistantReply(model, null, `Done: ${extractLastUserText(context)}`, 4, 2),
		{ platform: platform.layer },
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				return yield* body(apiFetch)
			}).pipe(atNow, Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

it("lists settled runs across automations and filters their committed history", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const runs: Array<{ readonly automation: string; readonly id: string }> = []
			for (const key of ["index-first", "index-second"]) {
				const automation = yield* call<{ readonly id: string }>(
					apiFetch,
					"POST",
					"/v1/automations",
					{
						name: key,
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the report."),
					},
					{ "idempotency-key": key },
				)
				expect(automation.status).toBe(201)
				const opening = yield* call<{ readonly id: string }>(
					apiFetch,
					"POST",
					`/v1/automations/${automation.body.id}/run`,
				)
				expect(opening.status).toBe(201)
				expect(
					(yield* call(apiFetch, "GET", `/v1/automation_runs/${opening.body.id}`)).status,
				).toBe(200)
				runs.push({ automation: automation.body.id, id: opening.body.id })
			}
			const collection = "/v1/automation_runs"
			const list = (query = "") =>
				call<{ readonly data: ReadonlyArray<{ id: string }>; readonly next_page: string | null }>(
					apiFetch,
					"GET",
					collection + query,
				)
			const gathered = yield* list().pipe(
				Effect.repeat({
					schedule: Schedule.spaced("5 millis"),
					times: 400,
					until: (page) => page.status === 200 && page.body.data.length === runs.length,
				}),
			)
			expect(gathered.status).toBe(200)
			const ordered = gathered.body.data.map(({ id }) => id)
			expect([...ordered].sort()).toEqual(runs.map(({ id }) => id).sort())
			const first = yield* list("?limit=1")
			expect(first.body.data.map(({ id }) => id)).toEqual(ordered.slice(0, 1))
			const next = yield* list(`?limit=1&page=${encodeURIComponent(first.body.next_page!)}`)
			expect(next.body.data.map(({ id }) => id)).toEqual(ordered.slice(1))
			expect(next.body.next_page).toBeNull()
			expect(
				(yield* list(
					`?page=${encodeURIComponent(first.body.next_page!)}&automation_id=auto_unknown`,
				)).status,
			).toBe(400)

			expect(
				(yield* list(
					`?automation_id=${runs[0]!.automation}&trigger_type=manual&has_error=false`,
				)).body.data.map(({ id }) => id),
			).toEqual([runs[0]!.id])
			expect((yield* list("?trigger_type=schedule")).body.data).toEqual([])
			expect((yield* list("?has_error=true")).body.data).toEqual([])
			expect((yield* list(`?created_at[gt]=${encodeURIComponent(NOW)}`)).body.data).toEqual([])
			const absent = yield* list("?automation_id=auto_unknown")
			expect(absent.status).toBe(200)
			expect(absent.body.data).toEqual([])
		}),
	))

it("keeps the original turn outcome across all run reads after a later turn and archive", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<{ id: string }>(apiFetch, "POST", "/v1/automations", {
				name: "Reading list review",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Summarize the reading list."),
			})
			expect(created.status).toBe(201)
			const automation = `/v1/automations/${created.body.id}`
			const run = yield* call<RunBody>(apiFetch, "POST", `${automation}/run`)
			expect(run.status).toBe(201)
			const session = run.body.session_id!
			yield* waitForSession(
				apiFetch,
				session,
				(state) => state.status === "idle" && state.turn === 1,
			)
			const ends = () =>
				call<{ data: ReadonlyArray<{ turn: number; seq: number; created_at: string }> }>(
					apiFetch,
					"GET",
					`/v1/sessions/${session}/events?types[]=session.status_idle`,
				)
			const first = (yield* ends()).body.data.find(({ turn }) => turn === 1)!
			const read = (path: string) => call<RunBody>(apiFetch, "GET", path)
			const expected = {
				status: "completed",
				stop_reason: "end_turn",
				event_seq: first.seq,
				updated_at: first.created_at,
			}
			const initial = yield* read(`${automation}/runs/${run.body.run}`)
			expect(initial.status).toBe(200)
			expect(initial.body.first_turn).toEqual(expected)

			yield* sendAndSettle(apiFetch, session, ["Sort the titles alphabetically."], 2)
			const later = (yield* ends()).body.data.find(({ turn }) => turn === 2)!
			expect(later.seq).toBeGreaterThan(first.seq)
			const archived = yield* call(apiFetch, "POST", `/v1/sessions/${session}/archive`)
			expect(archived.status).toBe(200)

			for (const path of [
				`${automation}/runs/${run.body.run}`,
				`/v1/automation_runs/${run.body.id}`,
			]) {
				const saved = yield* read(path)
				expect(saved.status).toBe(200)
				expect(saved.body).toMatchObject({
					id: run.body.id,
					status: "started",
					first_turn: expected,
				})
			}
			for (const path of [
				`${automation}/runs`,
				`/v1/automation_runs?automation_id=${created.body.id}`,
			]) {
				const list = yield* call<{ data: ReadonlyArray<RunBody> }>(apiFetch, "GET", path)
				expect(list.status).toBe(200)
				expect(list.body.data).toMatchObject([{ id: run.body.id, first_turn: expected }])
			}
		}),
	))

it("runs an on-demand automation and cancels its schedule without reviving stale alarms", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<{ id: string }>(
				apiFetch,
				"POST",
				"/v1/automations",
				{
					name: "On-demand reporter",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the report."),
				},
				{ "idempotency-key": "on-demand-reporter" },
			)
			expect(created.status).toBe(201)
			const { id } = created.body
			const path = `/v1/automations/${id}`
			expect(created.body).toMatchObject({ schedule: null, status: "active", revision: 1 })
			expect((yield* call(apiFetch, "GET", path)).status).toBe(200)
			const owner = yield* Automation
			const automation_id = AutomationId.make(id)
			const scheduled_at = Date.parse(NOW) + 60_000
			const idle = yield* owner.get(automation_id)
			expect(
				(yield* owner.send(
					new FireAutomation({ automation_id, activation: idle.activation, scheduled_at }),
				)).events,
			).toEqual([])
			const manualKey = { "idempotency-key": "manual-report" }
			const queued = yield* call<{ readonly id: string; readonly session_id: string }>(
				apiFetch,
				"POST",
				`${path}/run`,
				undefined,
				manualKey,
			)
			expect(queued.status).toBe(201)
			expect(queued.body).toMatchObject({
				type: "automation_run",
				automation_id: id,
				status: "queued",
				trigger: { type: "manual" },
				session_id: `sess_${id}_1`,
			})
			expect((yield* call(apiFetch, "POST", `${path}/run`, undefined, manualKey)).body).toEqual(
				queued.body,
			)
			const result = yield* call(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`)
			expect(result.status).toBe(200)
			expect(result.body).toMatchObject({
				id: queued.body.id,
				type: "automation_run",
				automation_id: id,
				status: "started",
				trigger: { type: "manual" },
				agent: { id: agentId, version: 1 },
				session_id: `sess_${id}_1`,
				error: null,
			})
			const scheduled = yield* call(apiFetch, "POST", path, {
				schedule: weekdayMornings,
				revision: 1,
			})
			expect(scheduled.status).toBe(200)
			expect(scheduled.body).toMatchObject({ schedule: weekdayMornings, revision: 2 })
			const active = yield* owner.get(automation_id)
			const unscheduled = yield* call(apiFetch, "POST", path, { schedule: null, revision: 2 })
			expect(unscheduled.status).toBe(200)
			expect(unscheduled.body).toMatchObject({ schedule: null, status: "active", revision: 3 })
			expect(
				(yield* owner.send(
					new FireAutomation({ automation_id, activation: active.activation, scheduled_at }),
				)).events,
			).toEqual([])
			expect((yield* owner.get(automation_id)).runs).toBe(1)
		}),
	))

it(
	"keeps capacity assignment through an idempotent create, guarded archive, and slot release",
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const standard = yield* prerequisites(apiFetch)
				const partitioned = yield* prerequisites(apiFetch)
				const unrelated = yield* prerequisites(apiFetch)
				const shared = yield* prerequisites(apiFetch)
				const idle = yield* prerequisites(apiFetch)
				const scope = (capacityId: string, ids: ReadonlyArray<AutomationId> | null) => ({
					capacityId,
					archiveInventory: Effect.succeed(ids),
				})
				const create = (key: string, capacityId: string, target = standard) =>
					call<AutomationBody>(
						apiFetch,
						"POST",
						"/v1/automations",
						{
							name: "Partitioned report",
							agent: target.agentId,
							environment_id: target.environmentId,
							initial_events: message("report"),
							schedule: weekdayMornings,
						},
						{ "idempotency-key": key },
					).pipe(Effect.provideService(AutomationCapacityScope, scope(capacityId, [])))
				const original = yield* create("default", AUTOMATION_CAPACITY)
				expect(original.status).toBe(201)
				const resumed = yield* create("default", "partition:one")
				expect(resumed.status).toBe(201)
				expect(resumed.body.id).toBe(original.body.id)

				const first = yield* create("scoped-one", "partition:one", partitioned)
				const second = yield* create("scoped-two", "partition:two", unrelated)
				const cotenant = yield* create("scoped-peer", "partition:one", shared)
				expect(first.status).toBe(201)
				expect(second.status).toBe(201)
				expect(cotenant.status).toBe(201)
				const capacity = yield* AutomationCapacity
				expect((yield* capacity.get(AUTOMATION_CAPACITY)).reserved).toBe(1)
				expect((yield* capacity.get("partition:one")).reserved).toBe(2)
				expect((yield* capacity.get("partition:two")).reserved).toBe(1)
				const firstId = AutomationId.make(first.body.id)
				const secondId = AutomationId.make(second.body.id)
				const partitionScope = scope("partition:one", [
					firstId,
					AutomationId.make(cotenant.body.id),
				])
				const archivePaths = (target: {
					readonly agentId: string
					readonly environmentId: string
				}) => [`/v1/agents/${target.agentId}`, `/v1/environments/${target.environmentId}`]
				for (const path of archivePaths(partitioned)) {
					const blocked = yield* call<ErrorBody>(
						apiFetch,
						"POST",
						`${path}/archive?version=1`,
					).pipe(Effect.provideService(AutomationCapacityScope, partitionScope))
					expect(blocked.status).toBe(409)
					expect(blocked.body.error.message).toContain(firstId)
					expect(
						(yield* call<{ archived_at: string | null }>(apiFetch, "GET", path)).body.archived_at,
					).toBeNull()
				}
				for (const path of archivePaths(idle)) {
					const archived = yield* call<{ archived_at: string | null }>(
						apiFetch,
						"POST",
						`${path}/archive?version=1`,
					).pipe(Effect.provideService(AutomationCapacityScope, partitionScope))
					expect(archived.status).toBe(200)
					expect(archived.body.archived_at).not.toBeNull()
				}
				const unavailableId = AutomationId.make("auto_ffffffffffffffffffffffffffffffff")
				for (const ids of [null, [], [unavailableId], [secondId], [firstId, firstId]]) {
					const incomplete = yield* call<ErrorBody>(
						apiFetch,
						"POST",
						`/v1/agents/${partitioned.agentId}/archive?version=1`,
					).pipe(Effect.provideService(AutomationCapacityScope, scope("partition:one", ids)))
					expect(incomplete.status).toBe(503)
					expect(incomplete.body.error.message).not.toContain(unavailableId)
					expect(incomplete.body.error.message).not.toContain(secondId)
				}
				const mixedOwners = scope("partition:one", [firstId, secondId])
				for (const path of archivePaths(unrelated)) {
					const refused = yield* call<ErrorBody>(
						apiFetch,
						"POST",
						`${path}/archive?version=1`,
					).pipe(Effect.provideService(AutomationCapacityScope, mixedOwners))
					expect(refused.status).toBe(503)
					expect(refused.body.error.message).not.toContain(secondId)
					expect(
						(yield* call<{ archived_at: string | null }>(apiFetch, "GET", path)).body.archived_at,
					).toBeNull()
				}
				for (const automation of [original, first]) {
					for (let retry = 0; retry < 2; retry++) {
						const archive = yield* call(
							apiFetch,
							"POST",
							`/v1/automations/${automation.body.id}/archive?revision=1`,
						)
						expect(archive.status).toBe(200)
					}
				}
				yield* Effect.gen(function* () {
					const unpartitioned = yield* capacity.get(AUTOMATION_CAPACITY)
					const one = yield* capacity.get("partition:one")
					if (unpartitioned.reserved !== 0 || one.reserved !== 1) {
						return yield* Effect.fail("slot release still queued")
					}
				}).pipe(Effect.retry({ times: 50, schedule: Schedule.spaced("20 millis") }), Effect.orDie)
				expect((yield* capacity.get("partition:two")).reserved).toBe(1)

				const hosted = yield* Internals
				const readEvents = hosted.aggregates.get(AutomationCapacity.aggregateName)?.events
				if (readEvents === undefined) {
					throw new Error("The fixture did not expose the capacity journal.")
				}
				const releases = (owner: string) =>
					Effect.gen(function* () {
						const history = yield* readEvents(owner)
						const decoded = yield* Effect.forEach(history, ({ event }) =>
							hosted.kernel.decodeEvent(event),
						)
						return decoded.filter(Schema.is(AutomationSlotReleased))
					})
				expect(yield* releases(AUTOMATION_CAPACITY)).toEqual([
					{ _tag: "automation_slot.released", automation_id: original.body.id },
				])
				expect(yield* releases("partition:one")).toEqual([
					{ _tag: "automation_slot.released", automation_id: first.body.id },
				])
				expect(yield* releases("partition:two")).toEqual([])
			}),
		),
	15_000,
)

interface ListBody {
	readonly data: ReadonlyArray<AutomationBody>
	readonly next_page: string | null
}

const listed = (apiFetch: ApiFetch, query: string, count: number) =>
	call<ListBody>(apiFetch, "GET", `/v1/automations${query}`).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 400,
			until: (page) => page.body.data.length === count,
		}),
	)

const settledRuns = (apiFetch: ApiFetch, automationId: string, count: number) =>
	call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
		apiFetch,
		"GET",
		`/v1/automations/${automationId}/runs?order=asc`,
	).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 400,
			until: (page) => page.body.data.length >= count,
		}),
	)

it("replays committed Automation creation after a saved input is removed", () => {
	const runtime = InMemory.make({ now: () => Date.parse(NOW) })
	const resolving = Deferred.makeUnsafe<void>()
	const release = Deferred.makeUnsafe<void>()
	let blockNextLookup = false
	const layer = Layer.effect(
		Platform,
		Effect.map(Platform, (platform) => ({
			...platform,
			model: (model) =>
				Effect.map(platform.model(model), (host) => ({
					...host,
					aggregate: (aggregate, kit) =>
						Effect.map(host.aggregate(aggregate, kit), (store) =>
							kit.name !== "MemoryStore"
								? store
								: {
										...store,
										state: (id) =>
											Effect.suspend(() => {
												if (!blockNextLookup) {
													return store.state(id)
												}
												blockNextLookup = false
												return Deferred.succeed(resolving, undefined).pipe(
													Effect.andThen(Deferred.await(release)),
													Effect.andThen(store.state(id)),
												)
											}),
									},
						),
				})),
		})),
	).pipe(Layer.provideMerge(runtime.layer))
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const memory = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/memory_stores", {
					name: "Saved notes",
				})
				expect(memory.status).toBe(201)
				const body = {
					name: "Saved report",
					agent: agentId,
					environment_id: environmentId,
					resources: [{ type: "memory_store", memory_store_id: memory.body.id }],
					initial_events: message("Write the report."),
					schedule: weekdayMornings,
				}
				const send = (key: string, inputs = body) =>
					call<AutomationBody>(apiFetch, "POST", "/v1/automations", inputs, {
						"idempotency-key": key,
					})
				blockNextLookup = true
				const inFlight = yield* Effect.forkChild(send("saved-input-replay"))
				yield* Deferred.await(resolving).pipe(Effect.timeout("3 seconds"), Effect.orDie)
				const created = yield* send("saved-input-replay")
				expect(created.status).toBe(201)
				const deleted = yield* call(apiFetch, "DELETE", `/v1/memory_stores/${memory.body.id}`)
				expect(deleted.status).toBe(200)
				yield* Deferred.succeed(release, undefined)
				const concurrent = yield* Fiber.join(inFlight)
				expect(concurrent.status).toBe(201)
				expect(concurrent.body.id).toBe(created.body.id)
				const replayed = yield* send("saved-input-replay")
				expect(replayed.status).toBe(201)
				expect(replayed.body.id).toBe(created.body.id)
				expect(
					(yield* send("saved-input-replay", { ...body, name: "Another report" })).status,
				).toBe(409)
				expect((yield* send("saved-input-different")).status).toBe(404)
			}).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
		{ ...runtime, layer },
	)
})

it("rejects an overlapping set of resolved mounts when saving Automation inputs", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const repositories = ["report", "notes"].map((name) => ({
				type: "github_repository",
				url: `https://github.com/acme/${name}`,
				mount_path: "/workspace/shared",
			}))
			const body = {
				name: "Overlapping mounts",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Write the report."),
				schedule: weekdayMornings,
			}
			const response = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
				...body,
				resources: repositories,
			})
			expect(response.status).toBe(400)
			const [repository] = repositories
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				...body,
				resources: [repository],
			})
			expect(created.status).toBe(201)
			const path = `/v1/automations/${created.body.id}`
			expect((yield* call(apiFetch, "POST", path, { resources: repositories })).status).toBe(400)
			const saved = yield* call<AutomationBody>(apiFetch, "GET", path)
			expect(saved.body).toMatchObject({ resources: [repository] })
		}),
	))

it.each([
	{ mounted: false, activePolicy: "StartAutomationRun" },
	{ mounted: true, activePolicy: "StartAutomationRun" },
	{ mounted: false, activePolicy: "EnsureAutomationRunStarted" },
	{ mounted: true, activePolicy: "EnsureAutomationRunStarted" },
])(
	"recovers committed opening when $activePolicy is redelivered with mounts $mounted",
	({ mounted, activePolicy }) => {
		const runtime = InMemory.make({ now: () => Date.parse(NOW) })
		const interrupted = Deferred.makeUnsafe<void>()
		const redelivery = Deferred.makeUnsafe<Effect.Effect<void>>()
		let stopFirstReport = true
		const layer = Layer.effect(
			Platform,
			Effect.map(Platform, (platform) => ({
				...platform,
				model: (model) =>
					Effect.map(platform.model(model), (host) => ({
						...host,
						aggregate: (aggregate, kit) =>
							Effect.map(host.aggregate(aggregate, kit), (store) =>
								kit.name !== "Automation"
									? store
									: {
											...store,
											send: (id, command, meta) =>
												Effect.suspend(() => {
													if (
														stopFirstReport &&
														Predicate.hasProperty(command, "_tag") &&
														command._tag === "RecordAutomationRunStarted"
													) {
														stopFirstReport = false
														return Deferred.succeed(interrupted, undefined).pipe(
															Effect.andThen(
																Effect.die(
																	new Error("Stopped after committing the automation session"),
																),
															),
														)
													}
													return store.send(id, command, meta)
												}),
										},
							),
						policy: (policy, kit) =>
							Effect.map(host.policy(policy, kit), (store) => {
								if (
									kit.name !== "StartAutomationRun" &&
									kit.name !== "EnsureAutomationRunStarted"
								) {
									return store
								}
								if (kit.name !== activePolicy) {
									return { ...store, receive: () => Effect.void }
								}
								return {
									...store,
									receive: (delivery) => {
										const receive = store.receive(delivery)
										return Deferred.succeed(redelivery, receive).pipe(Effect.andThen(receive))
									},
								}
							}),
					})),
			})),
		).pipe(Layer.provideMerge(runtime.layer))

		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const text = "Write the recovery report."
					const memory = mounted
						? yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/memory_stores", {
								name: "Recovery notes",
							})
						: undefined
					if (memory !== undefined) {
						expect(memory.status).toBe(201)
					}
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Recovery report",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message(text),
						schedule: weekdayMornings,
						...(memory === undefined
							? {}
							: {
									resources: [{ type: "memory_store", memory_store_id: memory.body.id }],
								}),
					})
					expect(created.status).toBe(201)
					const id = created.body.id
					const automation = yield* Automation
					const readAutomation = automation.get(AutomationId.make(id))
					const first = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
					const firstSession = `sess_${id}_1`
					expect(first.body).toMatchObject({ status: "queued", session_id: firstSession })
					yield* Deferred.await(interrupted).pipe(Effect.timeout("3 seconds"), Effect.orDie)
					expect(yield* readAutomation).toMatchObject({ runs: 1, reported: 0 })
					expect(
						runtime.control.commits
							.filter((commit) => commit.aggregate === "Session" && commit.id === firstSession)
							.slice(0, 3)
							.map((commit) => commit.index),
					).toEqual([0, 1, 2])
					expect((yield* call(apiFetch, "GET", `/v1/sessions/${firstSession}`)).status).toBe(200)
					if (memory !== undefined) {
						const deleted = yield* call(apiFetch, "DELETE", `/v1/memory_stores/${memory.body.id}`)
						expect(deleted.status).toBe(200)
					}

					yield* Effect.flatten(Deferred.await(redelivery))
					const recovered = yield* settledRuns(apiFetch, id, 1)
					expect(recovered.body.data).toEqual([
						expect.objectContaining({
							run: 1,
							status: "started",
							session_id: firstSession,
							error: null,
						}),
					])
					expect(yield* readAutomation).toMatchObject({ runs: 1, reported: 1 })
					if (memory !== undefined) {
						expect((yield* call(apiFetch, "GET", `/v1/sessions/${firstSession}`)).status).toBe(200)
						return
					}

					const second = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
					const secondSession = `sess_${id}_2`
					expect(second.body).toMatchObject({ status: "queued", session_id: secondSession })
					const settled = yield* settledRuns(apiFetch, id, 2)
					expect(
						settled.body.data.map((entry) => [
							entry.run,
							entry.status,
							entry.session_id,
							entry.error,
						]),
					).toEqual([
						[1, "started", firstSession, null],
						[2, "started", secondSession, null],
					])
					expect(yield* readAutomation).toMatchObject({ runs: 2, reported: 2 })
					expect(
						runtime.control.commits.filter(
							(commit) => commit.aggregate === "Automation" && commit.id === id,
						),
					).toHaveLength(5)
					expect(runtime.control.failures).toHaveLength(1)
					for (const session of [firstSession, secondSession]) {
						yield* waitForSession(
							apiFetch,
							session,
							(state) => state.status === "idle" && state.turn === 1,
						)
						const events = yield* call<{
							data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
						}>(apiFetch, "GET", `/v1/sessions/${session}/events`)
						expect(
							events.body.data
								.filter((event) => event.type === "user.message")
								.map((event) => event.content?.[0]?.text),
						).toEqual([text])
					}
					const discovered = yield* call<{ data: ReadonlyArray<{ id: string }> }>(
						apiFetch,
						"GET",
						`/v1/sessions?automation_id=${id}&statuses=idle&order=asc`,
					)
					expect(discovered.status).toBe(200)
					expect(discovered.body.data.map(({ id }) => id)).toEqual([firstSession, secondSession])
				}),
			{ ...runtime, layer },
		)
	},
)

it("keeps both Automation runs readable when the second opening reports first", () => {
	const runtime = InMemory.make({ now: () => Date.parse(NOW) })
	const firstDelivery = Deferred.makeUnsafe<Effect.Effect<void>>()
	const secondDelivery = Deferred.makeUnsafe<Effect.Effect<void>>()
	let first = true
	const layer = Layer.effect(
		Platform,
		Effect.map(Platform, (platform) => ({
			...platform,
			model: (model) =>
				Effect.map(platform.model(model), (host) => ({
					...host,
					policy: (policy, kit) =>
						Effect.map(host.policy(policy, kit), (store) => {
							if (kit.name === "StartAutomationRun") {
								return { ...store, receive: () => Effect.void }
							}
							if (kit.name !== "EnsureAutomationRunStarted") {
								return store
							}
							return {
								...store,
								receive: (delivery) =>
									Effect.suspend(() => {
										const waiting = first ? firstDelivery : secondDelivery
										first = false
										return Deferred.succeed(waiting, store.receive(delivery)).pipe(Effect.asVoid)
									}),
							}
						}),
				})),
		})),
	).pipe(Layer.provideMerge(runtime.layer))

	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Independent receipts",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the original report."),
				})
				expect(created.status).toBe(201)
				const id = created.body.id
				const first = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				const dispatchFirst = yield* Deferred.await(firstDelivery).pipe(
					Effect.timeout("3 seconds"),
					Effect.orDie,
				)
				const updated = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					revision: created.body.revision,
					initial_events: message("Write the revised report."),
				})
				expect(updated.status).toBe(200)
				const second = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				const dispatchSecond = yield* Deferred.await(secondDelivery).pipe(
					Effect.timeout("3 seconds"),
					Effect.orDie,
				)
				expect(first.body).toMatchObject({ run: 1, status: "queued", session_id: `sess_${id}_1` })
				expect(second.body).toMatchObject({ run: 2, status: "queued", session_id: `sess_${id}_2` })

				expect((yield* call(apiFetch, "GET", `/v1/sessions/${first.body.session_id}`)).status).toBe(
					404,
				)
				yield* dispatchSecond
				expect(
					(yield* call(apiFetch, "GET", `/v1/sessions/${second.body.session_id}`)).status,
				).toBe(200)
				yield* dispatchFirst

				const history = yield* settledRuns(apiFetch, id, 2)
				expect(
					history.body.data.map((record) => [record.run, record.status, record.session_id]),
				).toEqual([
					[1, "started", first.body.session_id],
					[2, "started", second.body.session_id],
				])
				for (const [receipt, text] of [
					[first.body, "Write the original report."],
					[second.body, "Write the revised report."],
				] as const) {
					const byNumber = yield* call<RunBody>(
						apiFetch,
						"GET",
						`/v1/automations/${id}/runs/${receipt.run}`,
					)
					const expected = {
						status: 200,
						body: {
							id: receipt.id,
							run: receipt.run,
							status: "started",
							session_id: receipt.session_id,
						},
					}
					expect(byNumber).toMatchObject(expected)
					expect(yield* call(apiFetch, "GET", `/v1/automation_runs/${receipt.id}`)).toMatchObject(
						expected,
					)
					const events = yield* call<{
						data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
					}>(apiFetch, "GET", `/v1/sessions/${receipt.session_id}/events`)
					expect(events.status).toBe(200)
					expect(events.body.data.filter((event) => event.type === "user.message")).toEqual([
						expect.objectContaining({ content: [{ type: "text", text }] }),
					])
				}
			}),
		{ ...runtime, layer },
	)
})

it("opens a missed firing with the configuration captured when it fired", () => {
	const runtime = InMemory.make({ now: () => Date.parse(NOW) })
	const waiting = Deferred.makeUnsafe<Effect.Effect<void>>()
	const layer = Layer.effect(
		Platform,
		Effect.map(Platform, (platform) => ({
			...platform,
			model: (model) =>
				Effect.map(platform.model(model), (host) => ({
					...host,
					policy: (policy, kit) =>
						Effect.map(host.policy(policy, kit), (store) => {
							if (kit.name === "StartAutomationRun") {
								return { ...store, receive: () => Effect.void }
							}
							if (kit.name !== "EnsureAutomationRunStarted") {
								return store
							}
							return {
								...store,
								receive: (delivery) =>
									Deferred.succeed(waiting, store.receive(delivery)).pipe(Effect.asVoid),
							}
						}),
				})),
		})),
	).pipe(Layer.provideMerge(runtime.layer))

	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Original report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Original prompt."),
					schedule: weekdayMornings,
				})
				expect(created.status).toBe(201)
				const path = `/v1/automations/${created.body.id}`
				const queued = yield* call<RunBody>(apiFetch, "POST", `${path}/run`)
				const delivery = yield* Deferred.await(waiting).pipe(
					Effect.timeout("3 seconds"),
					Effect.orDie,
				)
				const edited = yield* call<AutomationBody>(apiFetch, "POST", path, {
					revision: created.body.revision,
					initial_events: message("New prompt."),
				})
				expect(edited.status).toBe(200)
				yield* delivery
				const settled = yield* settledRuns(apiFetch, created.body.id, 1)
				expect(settled.body.data[0]).toMatchObject({ run: 1, status: "started" })
				const history = yield* call<{
					data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
				}>(apiFetch, "GET", `/v1/sessions/${queued.body.session_id}/events`)
				expect(history.body.data.find((event) => event.type === "user.message")?.content).toEqual([
					{ type: "text", text: "Original prompt." },
				])
			}),
		{ ...runtime, layer },
	)
})

describe("Automations API", () => {
	it("guards dependency archives against a missed create or an automation repoint", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const target = yield* prerequisites(apiFetch)
				const other = yield* prerequisites(apiFetch)
				const archiveAgent = yield* ArchiveAgentIfCurrentDecision
				const archiveEnvironment = yield* ArchiveEnvironmentIfCurrentDecision
				const agent = AgentId.make(target.agentId)
				const environment = EnvironmentId.make(target.environmentId)

				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: other.agentId,
					environment_id: other.environmentId,
					initial_events: message("Write the report."),
					schedule: weekdayMornings,
				})
				expect(created.status).toBe(201)
				const omitted = yield* Effect.result(
					archiveAgent.send(
						new ArchiveAgentIfCurrent({
							agent_id: agent,
							expected_version: 1,
							inventory: [],
							capacity_id: AUTOMATION_CAPACITY,
						}),
					),
				)
				expect(omitted).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "AutomationInventoryChanged" },
				})

				const id = AutomationId.make(created.body.id)
				const inventory = [
					{
						id,
						revision: created.body.revision,
						agent_id: AgentId.make(other.agentId),
						environment_id: EnvironmentId.make(other.environmentId),
					},
				]
				const url = `/v1/automations/${id}`
				const repointed = yield* call<AutomationBody>(apiFetch, "POST", url, {
					agent,
					environment_id: environment,
				})
				expect(repointed.status).toBe(200)
				const stale = yield* Effect.result(
					archiveEnvironment.send(
						new ArchiveEnvironmentIfCurrent({
							environment_id: environment,
							expected_version: 1,
							inventory,
							capacity_id: AUTOMATION_CAPACITY,
						}),
					),
				)
				expect(stale).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "AutomationInventoryChanged" },
				})
				const paused = yield* call<AutomationBody>(apiFetch, "POST", `${url}/pause`)
				expect(paused.body.status).toBe("paused")

				for (const path of [`/v1/agents/${agent}`, `/v1/environments/${environment}`]) {
					const staleArchive = yield* call<ErrorBody>(apiFetch, "POST", `${path}/archive?version=2`)
					expect(staleArchive.status).toBe(409)
					expect(staleArchive.body.error).not.toHaveProperty("automation_id")
					const refused = yield* call<ErrorBody>(apiFetch, "POST", `${path}/archive?version=1`)
					expect(refused.status).toBe(409)
					expect(refused.body.error).toEqual({
						type: "conflict_error",
						message: `Automation ${id} still references this resource.`,
						code: "automation_dependency_in_use",
						automation_id: id,
					})
					const live = yield* call<{ archived_at: string | null }>(apiFetch, "GET", path)
					expect(live.body.archived_at).toBeNull()
				}
			}),
		))

	it("creates an automation, reads it back, and shows when it will next fire", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const body = {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				}
				const key = { "idempotency-key": "create-morning-report-across-routes" }
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", body, key)
				expect(created.status).toBe(201)
				expect(created.body).toMatchObject({
					type: "automation",
					name: "Morning report",
					agent: { id: agentId, version: 1 },
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
					status: "active",
					pause_reason: null,
					run_count: 0,
					last_run_at: null,
					archived_at: null,
				})
				expect(created.body.id).toMatch(/^auto_[0-9a-f]{64}$/u)
				expect(created.body.upcoming_runs_at).toEqual([
					"2026-01-05T14:00:00.000Z",
					"2026-01-06T14:00:00.000Z",
					"2026-01-07T14:00:00.000Z",
					"2026-01-08T14:00:00.000Z",
					"2026-01-09T14:00:00.000Z",
				])
				expect(created.body).toMatchObject({ created_at: NOW, updated_at: NOW })

				const fetched = yield* call<AutomationBody>(
					apiFetch,
					"GET",
					`/v1/automations/${created.body.id}`,
				)
				expect(fetched.status).toBe(200)
				expect(fetched.body).toEqual(created.body)
				const replayed = yield* call(apiFetch, "POST", "/v1/automations", body, key)
				expect(replayed.status).toBe(201)
				expect(replayed.body).toMatchObject({
					id: created.body.id,
					type: "automation",
					revision: 1,
				})
				const automationPath = `/v1/automations/${created.body.id}`
				const updated = yield* call(apiFetch, "POST", automationPath, {
					name: "Morning summary",
					revision: 1,
				})
				expect(updated.status).toBe(200)
				expect(updated.body).toMatchObject({
					id: created.body.id,
					name: "Morning summary",
					revision: 2,
				})
				const afterUpdate = yield* call(apiFetch, "GET", `/v1/automations/${created.body.id}`)
				expect(afterUpdate.body).toMatchObject({
					id: created.body.id,
					name: "Morning summary",
					revision: 2,
				})

				const pinned = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Pinned",
					agent: { type: "agent", id: agentId, version: 1 },
					environment_id: environmentId,
					initial_events: message("Go."),
					schedule: { type: "cron", expression: "30 6 1 * *", timezone: "UTC" },
				})
				expect(pinned.status).toBe(201)
				expect(pinned.body.agent).toEqual({ id: agentId, version: 1 })
			}),
		))

	it("pins the agent version and only changes it when the agent is selected again", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const { body: automation } = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					{
						name: "Pinned report",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write a report."),
						schedule: weekdayMornings,
					},
				)
				const agent = yield* call(apiFetch, "POST", `/v1/agents/${agentId}`, {
					version: 1,
					system: "Use the current data.",
				})
				expect(agent.status).toBe(200)
				const path = `/v1/automations/${automation.id}`
				const renamed = yield* call<AutomationBody>(apiFetch, "POST", path, {
					name: "Updated report",
				})
				expect(renamed.body.agent.version).toBe(1)
				const repinned = yield* call<AutomationBody>(apiFetch, "POST", path, { agent: agentId })
				expect(repinned.body.agent.version).toBe(2)
				const unchanged = yield* call<AutomationBody>(apiFetch, "POST", path, { agent: agentId })
				expect(unchanged.body).toEqual(repinned.body)
			}),
		))

	it("opens its sessions whatever the network rules say or come to say, with no credentials", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const docs = "https://docs.mcp.example/mcp"
				const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
					name: "Reporter",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "docs", url: docs }],
				})
				const open = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
					name: "Open",
				})
				const forbidding = {
					type: "cloud",
					networking: {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: [],
					},
				}
				const closed = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
					name: "Closed",
					config: forbidding,
				})
				const automationIn = (environmentId: string) =>
					call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Docs digest",
						agent: agent.body.id,
						environment_id: environmentId,
						initial_events: message("Summarize the docs."),
						schedule: weekdayMornings,
					})

				const allowed = yield* automationIn(open.body.id)
				yield* call(apiFetch, "POST", `/v1/automations/${allowed.body.id}/run`)
				const started = yield* settledRuns(apiFetch, allowed.body.id, 1)
				expect(started.body.data[0]).toMatchObject({ status: "started", error: null })
				const session = yield* call<{ mcp_server_credentials: ReadonlyArray<unknown> }>(
					apiFetch,
					"GET",
					`/v1/sessions/sess_${allowed.body.id}_1`,
				)
				expect(session.body.mcp_server_credentials).toEqual([])

				const tightened = yield* call(apiFetch, "POST", `/v1/environments/${open.body.id}`, {
					version: 1,
					config: forbidding,
				})
				expect(tightened.status).toBe(200)
				yield* call(apiFetch, "POST", `/v1/automations/${allowed.body.id}/run`)
				const both = yield* settledRuns(apiFetch, allowed.body.id, 2)
				expect(both.body.data.map((fired) => [fired.status, fired.error])).toEqual([
					["started", null],
					["started", null],
				])
				const fromTheStart = yield* automationIn(closed.body.id)
				yield* call(apiFetch, "POST", `/v1/automations/${fromTheStart.body.id}/run`)
				const opened = yield* settledRuns(apiFetch, fromTheStart.body.id, 1)
				expect(opened.body.data[0]).toMatchObject({ status: "started", error: null })
			}),
		))

	it(
		"gives each run's session the automation's resources and vault credentials, and stores no repository token",
		{ tags: ["acceptance"], timeout: 30_000 },
		() =>
			run((apiFetch) =>
				Effect.gen(function* () {
					const docs = "https://docs.mcp.example/mcp"
					const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Reporter",
						model: "gpt-4o-mini",
						mcp_servers: [{ type: "url", name: "docs", url: docs }],
					})
					const environment = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
						name: "Open",
					})
					const store = yield* call<{ id: string }>(apiFetch, "POST", "/v1/memory_stores", {
						name: "Report history",
					})
					expect(store.status).toBe(201)
					const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
						display_name: "Reports",
					})
					expect(vault.status).toBe(201)
					const credential = yield* call<{ id: string }>(
						apiFetch,
						"POST",
						`/v1/vaults/${vault.body.id}/credentials`,
						{
							auth: {
								type: "static_secret",
								token: "docs-token",
								scope: { match: "exact", targets: [docs] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							},
						},
					)
					expect(credential.status).toBe(201)
					const fields = {
						name: "Daily report",
						agent: agent.body.id,
						environment_id: environment.body.id,
						initial_events: message("Write the next report."),
						schedule: weekdayMornings,
					}
					const withToken = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
						...fields,
						resources: [
							{
								type: "github_repository",
								url: "https://github.com/acme/reports",
								authorization_token: "ghp_secret",
							},
						],
					})
					expect(withToken.status).toBe(400)
					expect(withToken.body.error.message).toContain("authorization_token")
					expect(withToken.body.error.message).not.toContain("ghp_secret")
					const missingStore = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
						...fields,
						resources: [{ type: "memory_store", memory_store_id: "memstore_missing" }],
					})
					expect(missingStore.status).toBe(404)
					expect((yield* call<ListBody>(apiFetch, "GET", "/v1/automations")).body.data).toEqual([])

					const memory = { type: "memory_store", memory_store_id: store.body.id }
					const repository = { type: "github_repository", url: "https://github.com/acme/reports" }
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...fields,
						resources: [memory, repository],
						vault_ids: [vault.body.id],
						custom_tools: "wait",
					})
					expect(created.status).toBe(201)
					expect(created.body).toMatchObject({
						resources: [memory, repository],
						vault_ids: [vault.body.id],
						mcp_server_credentials: [],
						custom_tools: "wait",
					})
					const automation = created.body.id
					yield* call(apiFetch, "POST", `/v1/automations/${automation}/run`)
					const first = yield* settledRuns(apiFetch, automation, 1)
					expect(first.body.data[0]).toMatchObject({ status: "started", error: null })
					type SessionBody = {
						readonly resources: ReadonlyArray<{ readonly type: string }>
						readonly mcp_server_credentials: ReadonlyArray<unknown>
					}
					const session = yield* call<SessionBody>(
						apiFetch,
						"GET",
						`/v1/sessions/${first.body.data[0]?.session_id}`,
					)
					expect(session.status).toBe(200)
					expect(session.body.resources).toMatchObject([
						{ type: "memory_store", memory_store_id: store.body.id, name: "Report history" },
						{ type: "github_repository", url: repository.url, mount_path: "/workspace/reports" },
					])
					expect(session.body.mcp_server_credentials).toEqual([
						{ mcp_server_name: "docs", credential_id: credential.body.id, vault_id: vault.body.id },
					])

					const updated = yield* call<AutomationBody>(
						apiFetch,
						"POST",
						`/v1/automations/${automation}`,
						{ resources: [repository], vault_ids: [] },
					)
					expect(updated.status).toBe(200)
					expect(updated.body).toMatchObject({
						resources: [repository],
						vault_ids: [],
						custom_tools: "wait",
					})
					yield* call(apiFetch, "POST", `/v1/automations/${automation}/run`)
					const second = yield* settledRuns(apiFetch, automation, 2)
					const later = yield* call<SessionBody>(
						apiFetch,
						"GET",
						`/v1/sessions/${second.body.data[1]?.session_id}`,
					)
					expect(later.body.resources).toMatchObject([{ type: "github_repository" }])
					expect(later.body.mcp_server_credentials).toEqual([])
					const earlier = yield* call<SessionBody>(
						apiFetch,
						"GET",
						`/v1/sessions/${first.body.data[0]?.session_id}`,
					)
					expect(earlier.body.resources).toHaveLength(2)
				}),
			),
	)

	it("binds a prefix credential only when named for an in-scope Automation MCP server", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
					name: "Reporter",
					model: "gpt-4o-mini",
					mcp_servers: [
						{ type: "url", name: "docs", url: "https://docs.example.com/team/mcp" },
						{ type: "url", name: "other", url: "https://docs.example.com/teams/mcp" },
					],
				})
				const environment = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
					name: "Open",
				})
				const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
					display_name: "Reports",
				})
				const credential = yield* call<{ id: string }>(
					apiFetch,
					"POST",
					`/v1/vaults/${vault.body.id}/credentials`,
					{
						auth: {
							type: "static_secret",
							token: "reports-token",
							scope: { match: "prefix", targets: ["https://docs.example.com/team"] },
							send: { type: "header", name: "X-API-Key", value: "{token}" },
						},
					},
				)
				expect(credential.status).toBe(201)

				const input = {
					name: "Daily report",
					agent: agent.body.id,
					environment_id: environment.body.id,
					initial_events: message("Summarize the docs."),
					schedule: weekdayMornings,
					vault_ids: [vault.body.id],
				}
				const frozen = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", input)
				expect(frozen.status).toBe(201)
				const path = `/v1/automations/${frozen.body.id}`
				const binding = { credential_id: credential.body.id, mcp_server_name: "docs" }
				const rejected = yield* call<ErrorBody>(apiFetch, "POST", path, {
					mcp_server_credentials: [{ ...binding, mcp_server_name: "other" }],
				})
				expect(rejected.status).toBe(400)
				expect(rejected.body.error.code).toBe("mcp_server_credential_invalid")

				type SessionBody = { readonly mcp_server_credentials: ReadonlyArray<unknown> }
				const runSession = (count: number) =>
					Effect.gen(function* () {
						yield* call(apiFetch, "POST", `${path}/run`)
						const runs = yield* settledRuns(apiFetch, frozen.body.id, count)
						const started = runs.body.data[count - 1]
						expect(started?.status).toBe("started")
						const session = yield* call<SessionBody>(
							apiFetch,
							"GET",
							`/v1/sessions/${started?.session_id}`,
						)
						expect(session.status).toBe(200)
						return session.body.mcp_server_credentials
					})

				expect(yield* runSession(1)).toEqual([])
				const chosen = yield* call(apiFetch, "POST", path, {
					mcp_server_credentials: [binding],
				})
				expect(chosen.status).toBe(200)
				expect(yield* runSession(2)).toEqual([{ ...binding, vault_id: vault.body.id }])
			}),
		))

	it("binds the automation's machine credentials to each run's machine, and refuses ones it can't use", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
					name: "Releaser",
					model: "gpt-4o-mini",
				})
				const environment = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
					name: "Open",
				})
				const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
					display_name: "Release",
				})
				const elsewhere = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
					display_name: "Elsewhere",
				})
				const credentialIn = (vaultId: string) =>
					call<{ id: string }>(apiFetch, "POST", `/v1/vaults/${vaultId}/credentials`, {
						auth: {
							type: "static_secret",
							token: "release-token",
							scope: { match: "prefix", targets: ["https://api.github.com/"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
					})
				const cli = yield* credentialIn(vault.body.id)
				const outside = yield* credentialIn(elsewhere.body.id)
				const input = {
					name: "Nightly release",
					agent: agent.body.id,
					environment_id: environment.body.id,
					initial_events: message("Cut the release."),
					schedule: weekdayMornings,
					vault_ids: [vault.body.id],
				}
				const refused = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...input,
					machine_credentials: [{ credential_id: outside.body.id }],
				})
				expect(refused.status).toBe(400)
				expect(refused.body.error.code).toBe("machine_credential_invalid")
				const server = yield* call<{ id: string }>(
					apiFetch,
					"POST",
					`/v1/vaults/${vault.body.id}/credentials`,
					{
						auth: {
							type: "static_secret",
							token: "server-token",
							scope: { match: "exact", targets: ["https://docs.example.com/mcp"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
					},
				)
				const exact = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...input,
					machine_credentials: [{ credential_id: server.body.id }],
				})
				expect(exact.status).toBe(400)
				expect(exact.body.error.message).toContain("needs a prefix scope")

				const machine_credentials = [{ credential_id: cli.body.id, env: "GH_TOKEN" }]
				const created = yield* call<AutomationBody & { machine_credentials: unknown }>(
					apiFetch,
					"POST",
					"/v1/automations",
					{ ...input, machine_credentials },
				)
				expect(created.status).toBe(201)
				expect(created.body.machine_credentials).toEqual(machine_credentials)
				expect(JSON.stringify(created.body)).not.toContain("release-token")

				yield* call(apiFetch, "POST", `/v1/automations/${created.body.id}/run`)
				const runs = yield* settledRuns(apiFetch, created.body.id, 1)
				const started = runs.body.data[0]
				expect(started?.status).toBe("started")
				const session = yield* call<{ machine_credentials: unknown }>(
					apiFetch,
					"GET",
					`/v1/sessions/${started?.session_id}`,
				)
				expect(session.body.machine_credentials).toEqual([
					{ credential_id: cli.body.id, vault_id: vault.body.id, env: "GH_TOKEN" },
				])

				const cleared = yield* call<{ machine_credentials: unknown }>(
					apiFetch,
					"POST",
					`/v1/automations/${created.body.id}`,
					{ machine_credentials: [] },
				)
				expect(cleared.status).toBe(200)
				expect(cleared.body.machine_credentials).toEqual([])
			}),
		))

	it("runs on request in a new session that receives the automation's message", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id

				const first = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				expect(first.status).toBe(201)
				expect(first.body).toEqual({
					type: "automation_run",
					id: `arun_${id}_1`,
					automation_id: id,
					run: 1,
					status: "queued",
					trigger: { type: "manual" },
					session_id: `sess_${id}_1`,
				})

				const afterFirst = yield* settledRuns(apiFetch, id, 1)
				const recorded = afterFirst.body.data[0]
				if (recorded === undefined) {
					throw new Error("The first admitted run is missing from its history.")
				}
				expect(recorded).toMatchObject({
					run: 1,
					status: "started",
					trigger: { type: "manual" },
					agent: { id: agentId, version: 1 },
					session_id: `sess_${id}_1`,
					error: null,
				})
				const opening = yield* OpenAutomationSessionDecision
				const sessionId = SessionId.make(`sess_${id}_1`)
				const duplicate = yield* Effect.result(
					opening.send(
						new OpenAutomationSession({
							session_id: sessionId,
							automation_id: AutomationId.make(id),
							agent_id: BoundedAgentId.make(agentId),
							agent_version: 1,
							environment_id: BoundedEnvironmentId.make(environmentId),
							title: "Morning report",
							content: [{ type: "text", text: "Write the morning report." }],
						}),
						{ commandId: sessionId },
					),
				)
				expect(duplicate).toMatchObject({
					_tag: "Success",
					success: {
						events: [
							{ _tag: "session.created" },
							{ _tag: "user.message" },
							{ _tag: "session.status_running" },
						],
					},
				})
				for (const [path, status] of [
					[`/v1/automation_runs/arun_${id}_02`, 404],
					[`/v1/automation_runs/arun_${id}_2`, 404],
					[`/v1/automations/${id}/runs/2`, 404],
					[`/v1/automations/auto_missing/runs/1`, 404],
					[`/v1/automations/${id}/runs/0`, 400],
					[`/v1/automations/${id}/runs/1.5`, 400],
					[`/v1/automations/${id}/runs/1.00000000000000001`, 400],
					[`/v1/automations/${id}/runs/01`, 400],
				] as const) {
					const missing = yield* call<ErrorBody>(apiFetch, "GET", path)
					expect([path, missing.status]).toEqual([path, status])
				}
				yield* waitForSession(
					apiFetch,
					`sess_${id}_1`,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const firstHistory = yield* settledRuns(apiFetch, id, 1)
				const firstResult = firstHistory.body.data[0]
				expect(firstResult?.first_turn).toMatchObject({
					status: "completed",
					stop_reason: "end_turn",
				})
				const one = yield* call<RunBody>(apiFetch, "GET", `/v1/automations/${id}/runs/1`)
				expect([one.status, one.body]).toEqual([200, firstResult])
				const byId = yield* call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${first.body.id}`)
				expect([byId.status, byId.body]).toEqual([200, firstResult])
				const session = yield* call<{
					agent: { id: string; version: number }
					environment_id: string
					title: string
				}>(apiFetch, "GET", `/v1/sessions/sess_${id}_1`)
				expect(session.body).toMatchObject({
					agent: { id: agentId, version: 1 },
					environment_id: environmentId,
					title: "Morning report",
				})
				const events = yield* call<{
					data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
				}>(apiFetch, "GET", `/v1/sessions/sess_${id}_1/events`)
				expect(
					events.body.data
						.filter((event) => event.type === "user.message" || event.type === "agent.message")
						.map((event) => [event.type, event.content?.[0]?.text]),
				).toEqual([
					["user.message", "Write the morning report."],
					["agent.message", "Done: Write the morning report."],
				])

				yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				yield* waitForSession(
					apiFetch,
					`sess_${id}_2`,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const afterSecond = yield* settledRuns(apiFetch, id, 2)
				const second = yield* call<RunBody>(apiFetch, "GET", `/v1/automations/${id}/runs/2`)
				expect([second.status, second.body]).toEqual([200, afterSecond.body.data[1]])
				expect(afterSecond.body.data.map((entry) => [entry.run, entry.session_id])).toEqual([
					[1, `sess_${id}_1`],
					[2, `sess_${id}_2`],
				])
				const newestFirst = yield* call<{ data: ReadonlyArray<RunBody> }>(
					apiFetch,
					"GET",
					`/v1/automations/${id}/runs?order=desc`,
				)
				expect(newestFirst.body.data.map((entry) => entry.run)).toEqual([2, 1])
				const oldestFirst = yield* call<{
					data: ReadonlyArray<RunBody>
					next_page: string | null
				}>(apiFetch, "GET", `/v1/automations/${id}/runs?order=asc&limit=1`)
				expect(oldestFirst.body.data.map((entry) => entry.run)).toEqual([1])
				expect(oldestFirst.body.next_page).not.toBeNull()
				const rest = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
					apiFetch,
					"GET",
					`/v1/automations/${id}/runs?order=asc&limit=1&page=${oldestFirst.body.next_page}`,
				)
				expect(rest.body.data.map((entry) => entry.run)).toEqual([2])

				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body.run_count).toBe(2)
				expect(fetched.body.last_run_at).not.toBeNull()
			}),
		))

	it("shares an owner read within a global run page and keeps each run lookup bounded", () =>
		run(() =>
			Effect.gen(function* () {
				const automations = yield* Automation
				const runView = yield* AutomationRunView
				const ownerReads: Array<string> = []
				let waits = 0
				let runReads = 0
				const lag = { owner: undefined as string | undefined, run: undefined as number | undefined }
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(Automation, {
						...automations,
						get: (owner) => {
							const id = typeof owner === "string" ? owner : owner.id
							ownerReads.push(id)
							return automations.get(owner).pipe(
								Effect.map((state) => {
									if (lag.owner !== id) {
										return state
									}
									lag.owner = undefined
									return { ...state, runs: 0 }
								}),
							)
						},
					}),
					Effect.provideService(AutomationRunView, {
						...runView,
						waitFor: (...args) => {
							waits += 1
							return runView.waitFor(...args)
						},
						list: (ref, options) => {
							runReads += 1
							const result = runView.list(ref, options)
							return lag.run !== undefined && options?.after === lag.run - 1 && options.take === 1
								? result.pipe(Effect.map((page) => ({ ...page, entries: [] })))
								: result
						},
					}),
				)
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const ids: Array<string> = []
				for (const index of [0, 1, 2, 3]) {
					const made = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: `Report ${index}`,
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the report."),
						schedule: weekdayMornings,
					})
					expect(made.status).toBe(201)
					ids.push(made.body.id)
					const count = index === 0 ? 4 : 1
					for (let run = 0; run < count; run++) {
						const queued = yield* call<RunBody>(
							apiFetch,
							"POST",
							`/v1/automations/${made.body.id}/run`,
						)
						expect(queued.status).toBe(201)
					}
					yield* settledRuns(apiFetch, made.body.id, count)
				}
				const owner = ids[0]!
				const base = "/v1/automation_runs?trigger_type=manual&has_error=false"
				const oneOwner = `${base}&automation_id=${owner}`
				const read = Effect.fnUntraced(function* (path: string) {
					ownerReads.length = 0
					waits = 0
					runReads = 0
					const page = yield* call<{
						readonly data: ReadonlyArray<RunBody>
						readonly next_page: string | null
					}>(apiFetch, "GET", path)
					expect(page.status).toBe(200)
					return { ...page.body, owners: [...ownerReads], waits, runReads }
				})
				const first = yield* read(`${oneOwner}&limit=1`)
				expect(first.data.map(({ run }) => run)).toEqual([4])
				expect(first.owners).toEqual([owner])
				expect([first.waits, first.runReads]).toEqual([1, 1])
				expect(first.next_page).not.toBeNull()
				const rest = yield* read(`${oneOwner}&limit=4&page=${encodeURIComponent(first.next_page!)}`)
				expect(rest.data.map(({ run }) => run)).toEqual([3, 2, 1])
				expect(rest.owners).toEqual([owner])
				expect([rest.waits, rest.runReads]).toEqual([3, 3])
				expect(rest.next_page).toBeNull()
				const four = yield* read(`${oneOwner}&limit=4`)
				expect(four.data.map(({ run }) => run)).toEqual([4, 3, 2, 1])
				expect(four.owners).toEqual([owner])
				expect([four.waits, four.runReads]).toEqual([4, 4])
				const mixed = yield* read(`${base}&limit=7`)
				expect([...new Set(mixed.data.map(({ automation_id }) => automation_id))].sort()).toEqual(
					[...ids].sort(),
				)
				expect(mixed.owners.sort()).toEqual([...ids].sort())
				expect([mixed.waits, mixed.runReads]).toEqual([7, 7])
				expect(mixed.next_page).toBeNull()

				lag.owner = owner
				const refreshed = yield* read(`${oneOwner}&limit=4`)
				expect(refreshed.data).toEqual(four.data)
				expect(refreshed.owners.length).toBeGreaterThan(1)

				lag.run = 4
				const sparse = yield* read(`${oneOwner}&limit=2`)
				expect(sparse.data.map(({ run }) => run)).toEqual([3])
				expect(sparse.owners).toEqual([owner])
				expect([sparse.waits, sparse.runReads]).toEqual([2, 2])
				expect(sparse.next_page).not.toBeNull()
				const suffix = yield* read(`${oneOwner}&page=${encodeURIComponent(sparse.next_page!)}`)
				expect(suffix.data.map(({ run }) => run)).toEqual([2, 1])
				expect(suffix.next_page).toBeNull()

				const empty = yield* read(
					`/v1/automation_runs?automation_id=${owner}&trigger_type=schedule`,
				)
				expect(empty).toEqual({ data: [], next_page: null, owners: [], waits: 0, runReads: 0 })
			}),
		))

	it("waits for queued runs through either lookup and refuses unissued runs immediately", () =>
		run(() =>
			Effect.gen(function* () {
				const view = yield* AutomationRunView
				let lag = true
				let waits = 0
				let reads = 0
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(AutomationReadWaitTimeout, "50 millis"),
					Effect.provideService(AutomationRunView, {
						...view,
						list: (ref, options) => {
							reads += 1
							return view
								.list(ref, options)
								.pipe(Effect.map((page) => (lag ? { ...page, entries: [] } : page)))
						},
						waitFor: (ref, where, options) => {
							waits += 1
							if (!lag) {
								return view.waitFor(ref, where, options)
							}
							expect(where).toEqual({ recorded: { gte: 1 } })
							expect(options?.timeout).toBe("50 millis")
							return Effect.sleep("50 millis").pipe(
								Effect.andThen(
									Effect.fail(new Domain.WaitTimeout({ view: "AutomationRunView", key: ref.id })),
								),
							)
						},
					}),
				)
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const numbered = (automation: string, run: number) =>
					`/v1/automations/${automation}/runs/${run}`
				const byId = (run: string) => `/v1/automation_runs/${run}`
				const lookup = <B>(path: string) => call<B>(apiFetch, "GET", path)
				for (const path of [
					numbered("auto_missing", 1),
					byId("arun_auto_missing_1"),
					numbered(id, 2),
					byId(`arun_${id}_2`),
				]) {
					expect((yield* lookup<ErrorBody>(path)).status, path).toBe(404)
				}
				expect(waits).toBe(0)
				const key = { "idempotency-key": "test-run-read-retry" }
				const queued = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/run`,
					undefined,
					key,
				)
				expect(queued.body).toMatchObject({ status: "queued", run: 1, session_id: `sess_${id}_1` })
				for (const path of [numbered(id, queued.body.run), byId(queued.body.id)]) {
					const pending = yield* lookup<ErrorBody>(path)
					expect(pending.status, path).toBe(503)
					expect(pending.body.error.message).toContain("is still starting")
				}
				expect([waits, reads]).toEqual([2, 0])
				lag = false
				const started = yield* lookup<RunBody>(byId(queued.body.id))
				expect(started.body).toMatchObject({
					status: "started",
					session_id: queued.body.session_id,
				})
				expect(yield* lookup<RunBody>(numbered(id, queued.body.run))).toEqual(started)
				expect((yield* (yield* Automation).get(AutomationId.make(id))).runs).toBe(1)
			}),
		))

	it("replays the original run and session for the same key, including after later runs", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Idempotent report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const trigger = (key?: string) =>
					call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${id}/run`,
						undefined,
						key === undefined ? {} : { "idempotency-key": key },
					)
				const [first, duplicate] = yield* Effect.all([trigger("same-key"), trigger("same-key")], {
					concurrency: "unbounded",
				})
				expect(first.status).toBe(201)
				expect(first.body).toMatchObject({ run: 1, session_id: `sess_${id}_1` })
				expect(duplicate).toEqual(first)
				const afterFirst = yield* settledRuns(apiFetch, id, 1)
				expect(afterFirst.body.data.map((entry) => entry.session_id)).toEqual([
					first.body.session_id,
				])

				const unkeyed = yield* trigger()
				expect(unkeyed.body).toMatchObject({ run: 2, session_id: `sess_${id}_2` })
				expect(yield* trigger("same-key")).toEqual(first)
				const another = yield* trigger("another-key")
				expect(another.body).toMatchObject({ run: 3, session_id: `sess_${id}_3` })
				const history = yield* settledRuns(apiFetch, id, 3)
				expect(history.body.data.map((entry) => [entry.run, entry.session_id])).toEqual(
					[first, unkeyed, another].map(({ body }) => [body.run, body.session_id]),
				)
				type RunPage = {
					readonly data: ReadonlyArray<{ readonly id: string }>
					readonly next_page: string | null
				}
				const runs = `/v1/automation_runs?automation_id=${id}`
				const manual = `${runs}&has_error=false&trigger_type=manual`
				const page = yield* call<RunPage>(apiFetch, "GET", `${manual}&limit=1`)
				expect(page.status).toBe(200)
				expect(page.body.data.map(({ id }) => id)).toEqual([another.body.id])
				const rest = yield* call<RunPage>(
					apiFetch,
					"GET",
					`${manual}&page=${encodeURIComponent(page.body.next_page!)}`,
				)
				expect(rest.body.data.map(({ id }) => id)).toEqual([unkeyed.body.id, first.body.id])
				expect(rest.body.next_page).toBeNull()
				const schedule = yield* call<RunPage>(apiFetch, "GET", `${runs}&trigger_type=schedule`)
				expect(schedule.body).toEqual({ data: [], next_page: null })
				const wrongOwner = yield* call(apiFetch, "GET", `${runs}&page=arun_auto_another_1`)
				expect(wrongOwner.status).toBe(400)
			}),
		))

	it("gives each of several concurrent run requests its own run number", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const requested = yield* Effect.forEach(
					Array.from({ length: 25 }),
					() => call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`),
					{ concurrency: 25 },
				)
				expect(requested.map((entry) => entry.status)).toEqual(
					Array.from({ length: 25 }, () => 201),
				)
				const numbers = requested.map((entry) => entry.body.run).toSorted((a, b) => a - b)
				expect(numbers).toEqual(Array.from({ length: 25 }, (_, index) => index + 1))

				const settled = yield* settledRuns(apiFetch, id, 25)
				expect(
					settled.body.data.map((entry) => [entry.run, entry.status, entry.session_id]),
				).toEqual(numbers.map((number) => [number, "started", `sess_${id}_${number}`]))
			}),
		))

	it("accepts named GMT aliases and serves a sparse schedule's next firings without recomputing them", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const create = (expression: string, timezone: string) =>
					call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Morning report",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the morning report."),
						schedule: { type: "cron", expression, timezone },
					})
				for (const timezone of ["GMT+0", "GMT-0"]) {
					const created = yield* create("0 9 * * *", timezone)
					expect([timezone, created.status]).toEqual([timezone, 201])
				}
				const sparse = yield* create("59 23 29 2 */7", "America/New_York")
				expect(sparse.status).toBe(201)
				expect(sparse.body.upcoming_runs_at).toHaveLength(5)
				for (let read = 0; read < 20; read++) {
					const fetched = yield* call<AutomationBody>(
						apiFetch,
						"GET",
						`/v1/automations/${sparse.body.id}`,
					)
					expect(fetched.body.upcoming_runs_at).toEqual(sparse.body.upcoming_runs_at)
				}
			}),
		))

	it("answers a lifecycle request that changes nothing at once, after a run has been recorded", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				yield* call(apiFetch, "POST", `/v1/automations/${id}/run`)
				yield* settledRuns(apiFetch, id, 1)
				const unpaused = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/unpause`,
				)
				expect([unpaused.status, unpaused.body.status]).toEqual([200, "active"])

				yield* call(apiFetch, "POST", `/v1/automations/${id}/pause`)
				yield* call(apiFetch, "POST", `/v1/automations/${id}/run`)
				yield* settledRuns(apiFetch, id, 2)
				const pausedAgain = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/pause`,
				)
				expect([pausedAgain.status, pausedAgain.body.status]).toEqual([200, "paused"])
			}),
		))

	it("pauses, unpauses and archives, and refuses changes once archived", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id

				const paused = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}/pause`)
				expect(paused.status).toBe(200)
				expect(paused.body).toMatchObject({
					status: "paused",
					pause_reason: "manual",
					upcoming_runs_at: [],
				})
				const pausedAgain = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/pause`,
				)
				expect(pausedAgain.body.status).toBe("paused")

				const whilePaused = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				expect(whilePaused.status).toBe(201)
				expect(whilePaused.body.run).toBe(1)

				const unpaused = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/unpause`,
				)
				expect(unpaused.body).toMatchObject({ status: "active", pause_reason: null })
				expect(unpaused.body.upcoming_runs_at).toHaveLength(5)

				const archived = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/archive`,
				)
				expect(archived.body.status).toBe("archived")
				expect(archived.body.archived_at).not.toBeNull()
				expect(archived.body.upcoming_runs_at).toEqual([])
				const listed = yield* call(apiFetch, "GET", "/v1/automations?include_archived=true")
				expect(listed.body).toEqual({ data: [archived.body], next_page: null })

				for (const action of ["pause", "unpause", "run"]) {
					const refused = yield* call<ErrorBody>(
						apiFetch,
						"POST",
						`/v1/automations/${id}/${action}`,
					)
					expect([action, refused.status, refused.body.error.type]).toEqual([
						action,
						409,
						"conflict_error",
					])
				}
				const archivedAgain = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/archive`,
				)
				expect(archivedAgain.status).toBe(200)
			}),
		))

	it("lists automations a page at a time in either order, by agent, with or without archived ones", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const otherAgent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
					name: "Other",
					model: "gpt-4o-mini",
				})
				const empty = yield* call<ListBody>(apiFetch, "GET", "/v1/automations")
				expect(empty).toEqual({
					status: 200,
					body: { data: [], next_page: null },
				})
				const ids: Array<string> = []
				for (const [name, agent] of [
					["First", agentId],
					["Second", agentId],
					["Third", otherAgent.body.id],
				] as const) {
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name,
						agent,
						environment_id: environmentId,
						initial_events: message(`Run ${name}.`),
						schedule: weekdayMornings,
					})
					ids.push(created.body.id)
				}
				const all = yield* listed(apiFetch, "", 3)
				const order = all.body.data.map((automation) => automation.id)
				expect(order.toSorted()).toEqual(ids.toSorted())
				expect(all.body).toMatchObject({ next_page: null })
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${ids[0]}`)
				expect(all.body.data.find((automation) => automation.id === ids[0])).toEqual(fetched.body)

				const pages = (query: string) =>
					Effect.gen(function* () {
						const seen: Array<string> = []
						let token: string | null = null
						do {
							const cursor: string = token === null ? "" : `&page=${encodeURIComponent(token)}`
							const page = yield* call<ListBody>(
								apiFetch,
								"GET",
								`/v1/automations?limit=1${query}${cursor}`,
							)
							seen.push(...page.body.data.map((automation) => automation.id))
							token = page.body.next_page
						} while (token !== null)
						return seen
					})
				expect(yield* pages("")).toEqual(order)
				expect(yield* pages("&order=asc")).toEqual(order.toReversed())

				const byAgent = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/automations?agent_id=${agentId}`,
				)
				expect(byAgent.body.data.map((automation) => automation.id).toSorted()).toEqual(
					ids.slice(0, 2).toSorted(),
				)

				yield* call(apiFetch, "POST", `/v1/automations/${ids[1]}`, { agent: otherAgent.body.id })
				const stayed = yield* listed(apiFetch, `?agent_id=${agentId}`, 1)
				expect(stayed.body.data.map((automation) => automation.id)).toEqual([ids[0]])
				const moved = yield* listed(apiFetch, `?agent_id=${otherAgent.body.id}`, 2)
				expect(moved.body.data.map((automation) => automation.id).toSorted()).toEqual(
					ids.slice(1).toSorted(),
				)

				yield* call(apiFetch, "POST", `/v1/automations/${ids[1]}/pause`)
				yield* call(apiFetch, "POST", `/v1/automations/${ids[0]}/archive`)
				const remaining = yield* listed(apiFetch, "", 2)
				expect(
					Object.fromEntries(
						remaining.body.data.map((automation) => [automation.id, automation.status]),
					),
				).toEqual({ [String(ids[1])]: "paused", [String(ids[2])]: "active" })
				const withArchived = yield* call<ListBody>(
					apiFetch,
					"GET",
					"/v1/automations?include_archived=true",
				)
				expect(withArchived.body.data.map((automation) => automation.id)).toEqual(order)
				expect(withArchived.body.data.find((automation) => automation.id === ids[0])?.status).toBe(
					"archived",
				)
			}),
		))

	it("lists while the listing is ahead of an automation's own view: waits for it, answers 503 with no page, or leaves out what the view no longer matches", () =>
		run(() =>
			Effect.gen(function* () {
				const views = yield* AutomationView
				let lag: "off" | "missing" | "timeout" | "archived" | "moved" = "off"
				let waits = 0
				const lagging = {
					...views,
					get: (ref: Parameters<typeof views.get>[0], options?: Parameters<typeof views.get>[1]) =>
						lag === "off"
							? views.get(ref, options)
							: lag === "archived"
								? Effect.map(
										views.get(ref, options),
										Option.map((state) =>
											state === null
												? state
												: { ...state, status: "archived" as const, archived_at: state.updated_at },
										),
									)
								: lag === "moved"
									? Effect.map(
											views.get(ref, options),
											Option.map((state) =>
												state === null ? state : { ...state, agent_id: "agent_elsewhere" },
											),
										)
									: Effect.succeedNone,
					waitFor: (
						ref: Parameters<typeof views.waitFor>[0],
						where: Parameters<typeof views.waitFor>[1],
						options: Parameters<typeof views.waitFor>[2],
					) => {
						waits += 1
						return lag === "timeout"
							? Effect.fail(new Domain.WaitTimeout({ view: "AutomationView", key: ref.id }))
							: views.waitFor(ref, where, options)
					},
				} as unknown as typeof views
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(AutomationView, lagging),
					Effect.provideService(AutomationReadWaitTimeout, "50 millis"),
				)
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Lagging",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Report."),
					schedule: weekdayMornings,
				})
				yield* listed(apiFetch, "", 1)

				lag = "missing"
				const waited = yield* call<ListBody>(apiFetch, "GET", "/v1/automations?limit=1")
				expect([waited.status, waited.body.data.map((automation) => automation.id), waits]).toEqual(
					[200, [created.body.id], 1],
				)

				lag = "timeout"
				const unavailable = yield* call<ErrorBody & Partial<ListBody>>(
					apiFetch,
					"GET",
					"/v1/automations?limit=1",
				)
				expect([
					unavailable.status,
					unavailable.body.next_page,
					unavailable.body.data,
					waits,
				]).toEqual([503, undefined, undefined, 2])

				lag = "archived"
				const archived = yield* call<ListBody>(apiFetch, "GET", "/v1/automations?limit=1")
				expect([archived.status, archived.body.data, waits]).toEqual([200, [], 2])

				lag = "moved"
				const moved = yield* call<ListBody>(apiFetch, "GET", `/v1/automations?agent_id=${agentId}`)
				expect([moved.status, moved.body.data, waits]).toEqual([200, [], 2])
				const unfiltered = yield* call<ListBody>(apiFetch, "GET", "/v1/automations")
				expect(unfiltered.body.data.map((automation) => automation.agent.id)).toEqual([
					"agent_elsewhere",
				])
			}),
		))

	it("refuses list paging values it cannot use", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				for (const query of ["limit=0", "limit=101", "page=-1", "order=newest"]) {
					const refused = yield* call<ErrorBody>(apiFetch, "GET", `/v1/automations?${query}`)
					expect([query, refused.status]).toEqual([query, 400])
				}
			}),
		))

	it("keeps an automation's metadata and patches it key by key", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const body = {
					name: "Tagged report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the report."),
				}
				const plain = yield* call<{ metadata: unknown }>(apiFetch, "POST", "/v1/automations", body)
				expect(plain.body.metadata).toEqual({})
				const created = yield* call<{ id: string; revision: number; metadata: unknown }>(
					apiFetch,
					"POST",
					"/v1/automations",
					{ ...body, metadata: { a: "1", ticket: "OPS-1" } },
				)
				expect(created.status).toBe(201)
				expect(created.body.metadata).toEqual({ a: "1", ticket: "OPS-1" })
				const path = `/v1/automations/${created.body.id}`
				expect((yield* call<{ metadata: unknown }>(apiFetch, "GET", path)).body.metadata).toEqual({
					a: "1",
					ticket: "OPS-1",
				})

				const patched = yield* call<{ revision: number; metadata: unknown }>(
					apiFetch,
					"POST",
					path,
					{ metadata: { a: null, b: "2" } },
				)
				expect(patched.status).toBe(200)
				expect(patched.body.metadata).toEqual({ b: "2", ticket: "OPS-1" })
				expect(patched.body.revision).toBe(created.body.revision + 1)

				const tooMany = Object.fromEntries(
					Array.from({ length: 17 }, (_, index) => [`k${index}`, "v"]),
				)
				expect((yield* call(apiFetch, "POST", path, { metadata: tooMany })).status).toBe(400)

				const cleared = yield* call<{ metadata: unknown }>(apiFetch, "POST", path, {
					metadata: null,
				})
				expect(cleared.status).toBe(200)
				expect(cleared.body.metadata).toEqual({})
			}),
		))

	it("updates the fields it is given, keeps the rest, and runs later sessions with the update", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					description: "Every weekday morning.",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				expect(created.body.description).toBe("Every weekday morning.")

				const renamed = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "Weekday report",
				})
				expect(renamed.status).toBe(200)
				const views = yield* AutomationView
				const viewed = views.get(Automation.ref(AutomationId.make(id))).pipe(
					Effect.map((found) => Option.getOrNull(found)),
					Effect.orDie,
				)
				const activationOf = Effect.map(viewed, (found) => found?.activation)
				const revisionOf = Effect.map(viewed, (found) => found?.revision)
				expect(yield* activationOf).toBe(0)
				const again = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "Weekday report",
				})
				expect([again.status, again.body]).toEqual([200, renamed.body])
				expect(yield* revisionOf).toBe(2)
				expect(renamed.body).toEqual({
					...created.body,
					name: "Weekday report",
					revision: 2,
					updated_at: renamed.body.updated_at,
				})

				const stale = yield* call<ErrorBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					revision: created.body.revision,
					description: "Replace with a stale edit.",
				})
				expect(stale.status).toBe(409)
				expect(stale.body.error.message).toContain("automation changed")

				const noon = { type: "cron", expression: "0 13 * * *", timezone: "UTC" }
				const changed = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					revision: renamed.body.revision,
					description: null,
					agent: { type: "agent", id: agentId, version: 1 },
					initial_events: message("Write the noon report."),
					schedule: noon,
				})
				expect(changed.status).toBe(200)
				expect(changed.body).toMatchObject({
					name: "Weekday report",
					description: null,
					agent: { id: agentId, version: 1 },
					environment_id: environmentId,
					initial_events: message("Write the noon report."),
					schedule: noon,
					status: "active",
				})
				expect(changed.body.upcoming_runs_at).toEqual([
					"2026-01-05T13:00:00.000Z",
					"2026-01-06T13:00:00.000Z",
					"2026-01-07T13:00:00.000Z",
					"2026-01-08T13:00:00.000Z",
					"2026-01-09T13:00:00.000Z",
				])
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body).toEqual(changed.body)
				expect(yield* activationOf).toBe(1)

				yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				yield* settledRuns(apiFetch, id, 1)
				yield* waitForSession(
					apiFetch,
					`sess_${id}_1`,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const session = yield* call<{ title: string }>(apiFetch, "GET", `/v1/sessions/sess_${id}_1`)
				expect(session.body.title).toBe("Weekday report")
				const events = yield* call<{
					data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
				}>(apiFetch, "GET", `/v1/sessions/sess_${id}_1/events`)
				expect(
					events.body.data
						.filter((event) => event.type === "user.message")
						.map((event) => event.content?.[0]?.text),
				).toEqual(["Write the noon report."])
			}),
		))

	it("arms only the edited active schedule and commits each guarded edit at most once", () => {
		let now = Date.parse(NOW)
		const platform = InMemory.make({ now: () => now })
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const first = yield* prerequisites(apiFetch)
					const second = yield* prerequisites(apiFetch)
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Report",
						agent: first.agentId,
						environment_id: first.environmentId,
						initial_events: message("Write the report."),
						schedule: { type: "cron", expression: "0 15 * * *", timezone: "UTC" },
					})
					expect(created.status).toBe(201)
					const id = AutomationId.make(created.body.id)
					const path = `/v1/automations/${id}`
					const automations = yield* Automation
					const commitCount = () =>
						platform.control.commits.filter(
							(commit) => commit.aggregate === Automation.aggregateName && commit.id === id,
						).length
					const cases = [
						{ label: "name", body: { name: "Renamed" }, revision: 2, activation: 0 },
						{ label: "description", body: { description: "Daily" }, revision: 3, activation: 0 },
						{
							label: "environment",
							body: { environment_id: second.environmentId },
							revision: 4,
							activation: 0,
						},
						{
							label: "agent",
							body: { agent: second.agentId },
							revision: 5,
							activation: 0,
						},
						{
							label: "agent version",
							body: { agent: { type: "agent", id: second.agentId, version: 2 } },
							revision: 6,
							activation: 0,
						},
						{
							label: "timezone",
							body: { schedule: { timezone: "Europe/Paris" } },
							revision: 7,
							activation: 1,
						},
						{
							label: "expression",
							body: { schedule: { expression: "0 14 * * *" } },
							revision: 8,
							activation: 2,
						},
						{
							label: "unchanged schedule",
							body: { schedule: { expression: "0 14 * * *", timezone: "Europe/Paris" } },
							revision: 8,
							activation: 2,
						},
					] as const
					let revision = created.body.revision
					for (const expected of cases) {
						if (expected.label === "agent version") {
							const upgraded = yield* call(apiFetch, "POST", `/v1/agents/${second.agentId}`, {
								version: 1,
								system: "Use the current data.",
							})
							expect(upgraded.status).toBe(200)
						}
						const before = commitCount()
						const next = yield* call<AutomationBody>(apiFetch, "POST", path, {
							revision,
							...expected.body,
						})
						expect([next.status, next.body.revision], expected.label).toEqual([
							200,
							expected.revision,
						])
						expect(yield* automations.get(id), expected.label).toMatchObject({
							revision: expected.revision,
							activation: expected.activation,
						})
						expect(commitCount() - before, expected.label).toBe(expected.revision - revision)
						revision = expected.revision
					}
					const stale = yield* call(apiFetch, "POST", path, {
						revision: revision - 1,
						schedule: { expression: "0 16 * * *" },
					})
					expect(stale.status).toBe(409)
					expect(commitCount()).toBe(revision)
					yield* platform.control.drain
					now = Date.parse("2026-01-05T13:00:00.000Z")
					yield* platform.control.drain
					const runs = yield* settledRuns(apiFetch, id, 1)
					expect(runs.body.data).toMatchObject([
						{
							trigger: { type: "schedule", scheduled_at: "2026-01-05T13:00:00.000Z" },
							agent: { id: second.agentId, version: 2 },
						},
					])
					now = Date.parse("2026-01-05T15:00:00.000Z")
					yield* platform.control.drain
					expect((yield* automations.get(id)).runs).toBe(1)

					const paused = yield* call<AutomationBody>(apiFetch, "POST", `${path}/pause`)
					const pausedEdit = yield* call<AutomationBody>(apiFetch, "POST", path, {
						revision: paused.body.revision,
						schedule: { expression: "30 14 * * *" },
					})
					expect([
						pausedEdit.status,
						pausedEdit.body.status,
						pausedEdit.body.upcoming_runs_at,
					]).toEqual([200, "paused", []])
					now = Date.parse("2026-01-06T13:30:00.000Z")
					yield* platform.control.drain
					expect(yield* automations.get(id)).toMatchObject({
						revision: revision + 1,
						activation: 2,
						runs: 1,
					})
				}),
			platform,
		)
	})

	it("keeps both of two concurrent updates that change different fields", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const afternoon = { type: "cron", expression: "0 13 * * *", timezone: "UTC" }
				const [renamed, rescheduled] = yield* Effect.all(
					[
						call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, { name: "Renamed" }),
						call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
							schedule: afternoon,
						}),
					],
					{ concurrency: "unbounded" },
				)
				expect([renamed.status, rescheduled.status]).toEqual([200, 200])
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body).toMatchObject({ name: "Renamed", schedule: afternoon })
			}),
		))

	it("applies guarded and unguarded edits through view lag and refuses stale edits", () =>
		run(() =>
			Effect.gen(function* () {
				const views = yield* AutomationView
				let stale: AutomationSnapshot | undefined
				let timedOut = false
				const lagging = {
					...views,
					waitFor: (...args: Parameters<typeof views.waitFor>) =>
						timedOut
							? Effect.fail(new Domain.WaitTimeout({ view: "AutomationView", key: args[0].id }))
							: views.waitFor(...args),
					get: (
						ref: Parameters<typeof views.get>[0],
						options?: Parameters<typeof views.get>[1],
					) => {
						const once = stale
						stale = undefined
						return once === undefined ? views.get(ref, options) : Effect.succeedSome(once)
					},
				} as unknown as typeof views
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(AutomationView, lagging),
				)
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "A",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const ref = Automation.ref(AutomationId.make(id))
				const before = Option.getOrNull(yield* Effect.orDie(views.get(ref)))
				yield* call(apiFetch, "POST", `/v1/automations/${id}`, { name: "B" })

				const guarded = { revision: 2, description: "Changed at revision two" }
				stale = before ?? undefined
				timedOut = true
				expect((yield* call(apiFetch, "POST", `/v1/automations/${id}`, guarded)).status).toBe(503)
				timedOut = false
				stale = before ?? undefined
				const applied = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}`,
					guarded,
				)
				expect(applied.status).toBe(200)
				expect(applied.body).toMatchObject({
					revision: 3,
					name: "B",
					description: guarded.description,
				})
				stale = before ?? undefined
				expect(
					(yield* call(apiFetch, "POST", `/v1/automations/${id}`, { ...guarded, revision: 4 }))
						.status,
				).toBe(409)
				expect((yield* call(apiFetch, "POST", `/v1/automations/${id}`, guarded)).status).toBe(409)

				stale = before ?? undefined
				const back = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "A",
				})
				expect([back.status, back.body.name]).toEqual([200, "A"])
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body.name).toBe("A")

				yield* call(apiFetch, "POST", `/v1/automations/${id}/archive`)
				const archived = yield* call<ErrorBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "A",
				})
				expect([archived.status, archived.body.error.type]).toEqual([409, "conflict_error"])
			}),
		))

	it("reports the committed revision for both no-op and advancing edits with delayed projections", () =>
		run(() =>
			Effect.gen(function* () {
				const views = yield* AutomationView
				let delayRead = false
				let reads = 0
				const lagging = {
					...views,
					get: (...args: Parameters<typeof views.get>) => {
						if (delayRead && ++reads === 2) {
							return Effect.succeedNone
						}
						return views.get(...args)
					},
				}
				const { fetch } = yield* makeApiHandler.pipe(Effect.provideService(AutomationView, lagging))
				const { agentId, environmentId } = yield* prerequisites(fetch)
				const { body: created } = yield* call<AutomationBody>(fetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Report."),
					schedule: weekdayMornings,
				})
				const path = "/v1/automations/" + created.id
				for (const [name, revision] of [
					["Morning report", 1],
					["Afternoon report", 2],
				] as const) {
					reads = 0
					delayRead = true
					const result = yield* call(fetch, "POST", path, { name, revision: 1 })
					delayRead = false
					expect(result).toEqual({
						status: 202,
						body: { id: created.id, type: "automation", pending: true, revision },
					})
					expect((yield* call(fetch, "GET", path)).body).toMatchObject({ name, revision })
				}
				expect((yield* call(fetch, "POST", path, { revision: 1, name: "Stale edit" })).status).toBe(
					409,
				)
			}),
		))

	it("changes the cron expression and the timezone separately, keeping both of two concurrent edits", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const zoned = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					schedule: { timezone: "Europe/London" },
				})
				expect(zoned.body.schedule).toEqual({ ...weekdayMornings, timezone: "Europe/London" })
				yield* Effect.all(
					[
						call(apiFetch, "POST", `/v1/automations/${id}`, {
							schedule: { timezone: "Asia/Tokyo" },
						}),
						call(apiFetch, "POST", `/v1/automations/${id}`, {
							schedule: { expression: "0 13 * * *" },
						}),
					],
					{ concurrency: "unbounded" },
				)
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body.schedule).toEqual({
					type: "cron",
					expression: "0 13 * * *",
					timezone: "Asia/Tokyo",
				})
			}),
		))

	it("updates a paused automation without starting it, and refuses what it cannot update", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				yield* call(apiFetch, "POST", `/v1/automations/${id}/pause`)
				const noon = { type: "cron", expression: "0 13 * * *", timezone: "UTC" }
				const paused = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					schedule: noon,
				})
				expect(paused.body).toMatchObject({
					status: "paused",
					schedule: noon,
					upcoming_runs_at: [],
				})
				const unpaused = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/unpause`,
				)
				expect(unpaused.body.upcoming_runs_at[0]).toBe("2026-01-05T13:00:00.000Z")

				const refusals: ReadonlyArray<readonly [string, unknown, number]> = [
					["/v1/automations/auto_missing", { name: "x" }, 404],
					[
						`/v1/automations/${id}`,
						{ schedule: { type: "cron", expression: "* * * * *", timezone: "UTC" } },
						400,
					],
					[`/v1/automations/${id}`, { agent: "agent_missing" }, 404],
					[`/v1/automations/${id}`, { agent: { type: "agent", id: agentId, version: 9 } }, 404],
					[`/v1/automations/${id}`, { environment_id: "env_missing" }, 404],
					[`/v1/automations/${id}`, { initial_events: [] }, 400],
					[`/v1/automations/${id}`, { name: "" }, 400],
					[`/v1/automations/${id}`, { description: "x".repeat(2049) }, 400],
				]
				for (const [path, body, status] of refusals) {
					const refused = yield* call<ErrorBody>(apiFetch, "POST", path, body)
					expect([path, body, refused.status]).toEqual([path, body, status])
				}
				const unchanged = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(unchanged.body).toEqual(unpaused.body)

				yield* call(apiFetch, "POST", `/v1/automations/${id}/archive`)
				const archived = yield* call<ErrorBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "Too late",
				})
				expect([archived.status, archived.body.error.type]).toEqual([409, "conflict_error"])
				const unusable = yield* call<ErrorBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					schedule: { timezone: "Mars/Olympus" },
				})
				expect(unusable.status).toBe(400)
			}),
		))

	it("pauses itself when a run cannot start because its agent was archived", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				yield* call(apiFetch, "POST", `/v1/agents/${agentId}/archive`)
				const queued = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)

				const runs = yield* settledRuns(apiFetch, id, 1)
				expect(runs.body.data[0]).toMatchObject({
					run: 1,
					status: "failed",
					agent: { id: agentId, version: 1 },
					session_id: null,
					error: { type: "agent_unavailable" },
				})
				for (const path of [
					`/v1/automation_runs/${queued.body.id}`,
					`/v1/automations/${id}/runs/${queued.body.run}`,
				]) {
					const failed = yield* call<RunBody>(apiFetch, "GET", path)
					expect([failed.status, failed.body]).toEqual([200, runs.body.data[0]])
				}
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body).toMatchObject({
					status: "paused",
					pause_reason: "agent_unavailable",
				})
				const session = yield* call<ErrorBody>(apiFetch, "GET", `/v1/sessions/sess_${id}_1`)
				expect(session.status).toBe(404)
			}),
		))

	it("refuses schedules it cannot run and resources that are not available", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const base = {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				}
				const schedule = (expression: string, timezone = "UTC") => ({
					schedule: { type: "cron", expression, timezone },
				})

				const refusals = [
					["every minute", schedule("* * * * *"), 400],
					["every half hour", schedule("*/30 * * * *"), 400],
					["twice an hour", schedule("0,30 * * * *"), 400],
					["two firings in one minute", schedule("*/30 0 9 * * *"), 400],
					["four fields", schedule("0 9 * *"), 400],
					["macro", schedule("@daily"), 400],
					["hour out of range", schedule("0 24 * * *"), 400],
					["never fires", schedule("0 0 31 2 *"), 400],
					["unknown time zone", schedule("0 9 * * *", "Mars/Olympus"), 400],
					["offset time zone", schedule("0 9 * * *", "+02:00"), 400],
					["impossible offset", schedule("0 9 * * *", "+99:99"), 400],
					["hour-only offset", schedule("0 9 * * *", "+02"), 400],
					["negative zero offset", schedule("0 9 * * *", "-00"), 400],
					["empty time zone", schedule("0 9 * * *", ""), 400],
					["interval type", { schedule: { type: "interval", every: "1 hour" } }, 400],
					["two messages", { initial_events: [...message("a"), ...message("b")] }, 400],
					["no message", { initial_events: [] }, 400],
					["field the schema does not declare", { budget: { max: 1 } }, 400],
					["unknown agent", { agent: "agent_missing" }, 404],
					["agent reference that is not an id", { agent: "team/agent" }, 404],
					[
						"pinned agent reference that is not an id",
						{ agent: { type: "agent", id: "..", version: 1 } },
						404,
					],
					["environment reference that is not an id", { environment_id: "team/env" }, 404],
					["unknown agent version", { agent: { type: "agent", id: agentId, version: 9 } }, 404],
					["unknown environment", { environment_id: "env_missing" }, 404],
				] as const
				const everyMinute = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...base,
					...schedule("* * * * *"),
				})
				expect(everyMinute.body.error.message).toContain("fires at most once per clock hour")
				for (const [label, overrides, status] of refusals) {
					const refused = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
						...base,
						...overrides,
					})
					expect([label, refused.status]).toEqual([label, status])
				}

				const offset = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...base,
					...schedule("0 9 * * *", "+02:00"),
				})
				expect(offset.body.error.message).toContain("IANA time zone name")

				yield* call(apiFetch, "POST", `/v1/environments/${environmentId}/archive`)
				const archivedEnvironment = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					base,
				)
				expect(archivedEnvironment.status).toBe(409)

				for (const [method, path] of [
					["GET", "/v1/automations/auto_missing"],
					["GET", "/v1/automations/auto_missing/runs"],
					["POST", "/v1/automations/auto_missing/pause"],
					["POST", "/v1/automations/auto_missing/unpause"],
					["POST", "/v1/automations/auto_missing/archive"],
					["POST", "/v1/automations/auto_missing/run"],
				] as const) {
					const missing = yield* call<ErrorBody>(apiFetch, method, path)
					expect([path, missing.status]).toEqual([path, 404])
				}
			}),
		))

	it("returns the same automation for a retried create and refuses a changed one", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const body = {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				}
				const corrected = { "idempotency-key": "create-after-a-bad-schedule" }
				const unusable = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					{ ...body, schedule: { type: "cron", expression: "0 0 31 2 *", timezone: "UTC" } },
					corrected,
				)
				expect(unusable.status).toBe(400)
				expect(unusable.body.error.code).toBe("automation_schedule_unusable")
				const afterCorrection = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					body,
					corrected,
				)
				expect(afterCorrection.status).toBe(201)

				const unkeyed = yield* sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/automations",
					headers: AUTH_HEADERS,
					body,
				})
				expect(unkeyed.status).toBe(400)
				const key = { "idempotency-key": "create-morning-report" }
				const first = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", body, key)
				expect(first.status).toBe(201)
				const unusableUpdate = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					`/v1/automations/${first.body.id}`,
					{ schedule: { type: "cron", expression: "0 0 31 2 *", timezone: "UTC" } },
				)
				expect(unusableUpdate.status).toBe(400)
				expect(unusableUpdate.body.error).toEqual(unusable.body.error)
				yield* call(apiFetch, "POST", `/v1/agents/${agentId}/archive`)
				const retried = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", body, key)
				expect(retried.status).toBe(201)
				expect(retried.body.id).toBe(first.body.id)
				const changed = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					{ ...body, name: "Evening report" },
					key,
				)
				expect(changed.status).toBe(409)
				expect(changed.body.error.code).toBe("idempotency_key_reused")
				const unusableUnderTheSameKey = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					{
						...body,
						schedule: { type: "cron", expression: "0 9 * * *", timezone: "Mars/Olympus" },
					},
					key,
				)
				expect(unusableUnderTheSameKey.status).toBe(400)
				expect(unusableUnderTheSameKey.body.error).toEqual(unusable.body.error)
			}),
		))

	it(
		"lets exactly one of two competing creates take the last slot, and frees a slot on archive",
		() =>
			run((apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const body = {
						name: "Morning report",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the morning report."),
						schedule: weekdayMornings,
					}
					const create = call<AutomationBody>(apiFetch, "POST", "/v1/automations", body)
					const filled = yield* Effect.forEach(
						Array.from({ length: MAX_LIVE_AUTOMATIONS - 1 }),
						() => create,
						{ concurrency: 10 },
					)
					expect(filled.map((entry) => entry.status)).toEqual(
						Array.from({ length: MAX_LIVE_AUTOMATIONS - 1 }, () => 201),
					)

					const competing = yield* Effect.all([create, create], { concurrency: 2 })
					expect(competing.map((entry) => entry.status).toSorted((a, b) => a - b)).toEqual([
						201, 429,
					])
					const refused = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", body)
					expect(refused.status).toBe(429)
					expect(refused.body.error.type).toBe("rate_limit_error")

					const first = filled[0]
					if (first === undefined) {
						return yield* Effect.die(new Error("no automation was created"))
					}
					yield* call(apiFetch, "POST", `/v1/automations/${first.body.id}/archive`)
					const admitted = yield* create.pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 400,
							until: (response) => response.status === 201,
						}),
					)
					expect(admitted.status).toBe(201)
					expect((yield* create).status).toBe(429)
				}),
			),
		30_000,
	)
})
