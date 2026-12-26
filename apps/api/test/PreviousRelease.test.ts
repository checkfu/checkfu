import * as Cloudflare from "@alchemy.run/cloudflare"
import { AutomationId, automationRunId } from "@checkfu/domain/Automation"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { RpcCallError } from "alchemy/Rpc"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { describe, expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { ObjectUpdating } from "../src/Placement.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { AutomationClient, AutomationClientLive } from "../src/Workflow/AutomationClient.ts"
import type { makeAutomationClientMemory } from "../src/Workflow/AutomationClientMemory.ts"
import { makeAutomationRunExecutor } from "../src/Workflow/AutomationRunExecutor.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import type { PlatformPage } from "../src/Workflow/PlatformDispatch.ts"
import {
	commitAutomationUserState,
	readAutomationStats,
	readAutomationUserState,
	resetAutomationUserState,
} from "../src/Workflow/AutomationRunRecords.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { channelIn, inWorld, openWorkspace } from "./helpers/ChannelWorld.ts"

// During a rollout an object answers in the shape of the release it still runs.
const answers = <A>(value: unknown) => value as A

const without = <A extends object>(value: A, ...keys: ReadonlyArray<string>): A =>
	answers(Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))))

const WORKSPACE_SETTINGS = ["queue_when_full", "default_model", "default_fast_model"]

const CACHED = ["cache_read_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens"]

/** Which objects still run the release before. */
interface Lagging {
	readonly automations?: boolean
	readonly runs?: (id: string) => boolean
	/** the connection to a run object breaks once its run has ended */
	readonly breaks?: boolean
}

/** What the run objects did, in order. */
interface RunCalls {
	/** the runs that ended */
	readonly ended: Array<string>
	/** the runs a wait of which was answered */
	readonly answered: Array<string>
	/** the methods a run object lacked */
	readonly refused: Array<string>
}

const AGENT_SETTINGS = ["model_fallbacks", "max_tool_calls_per_turn"]

// The client's answer for a method the object lacks.
const lacks = (method: string) => ({
	[method]: () => Effect.die(new ObjectUpdating({ method })),
})

// The words the platform refuses a call with when the object's class lacks the method.
const lacking = (methods: ReadonlyArray<string>, refused: Array<string> = []) =>
	Object.fromEntries(
		methods.map((method) => [
			method,
			() =>
				Effect.suspend(() => {
					refused.push(method)
					return Effect.fail(
						new RpcCallError({
							method,
							cause: new TypeError(`The RPC receiver does not implement the method "${method}".`),
						}),
					)
				}),
		]),
	)

// The client a Worker has, over objects of either release.
const liveAutomations = (
	memory: ReturnType<typeof makeAutomationClientMemory>,
	lagging: () => Lagging,
	{ ended, answered, refused }: RunCalls,
) => {
	const automationObject = (id: string) => {
		const object = memory.service.forAutomation(id)
		return lagging().automations !== true
			? { ...object, dispatchPlatform: () => Effect.void, dispatchProduced: () => Effect.void }
			: {
					...object,
					admitRun: (input: Parameters<typeof object.admitRun>[0]) =>
						Effect.map(object.admitRun(input), (admission) => without(admission, "unchecked")),
					releaseRun: (...args: Parameters<typeof object.releaseRun>) =>
						Effect.asVoid(object.releaseRun(...args)),
					...lacking([
						"archive",
						"changeDraft",
						"countRun",
						"dispatchPlatform",
						"dispatchProduced",
						"forgetRunInput",
						"getRecord",
						"pauseAfterRun",
						"publishRevision",
						"recordRunEnd",
						"replaceState",
					]),
				}
	}
	const runObject = (id: string) => {
		const object = memory.service.forRun(id)
		const resolveWait = (...args: Parameters<typeof object.resolveWait>) =>
			Effect.tap(object.resolveWait(...args), (won) =>
				Effect.sync(() => {
					if (won) {
						answered.push(id)
					}
				}),
			)
		return lagging().runs?.(id) !== true
			? {
					...object,
					resolveWait,
					endRun: (finish: Parameters<typeof object.endRun>[0]) =>
						Effect.tap(object.endRun(finish), (won) =>
							Effect.sync(() => {
								if (won) {
									ended.push(id)
								}
							}),
						),
					...lacking(["finishRun"], refused),
				}
			: {
					...object,
					resolveWait,
					initRun: (input: Parameters<typeof object.initRun>[0]) =>
						object.initRun(without(input, "details")),
					// v0.0.9 takes three values, and writes them over an end the run already had.
					finishRun: (
						status: "completed" | "failed" | "cancelled",
						...rest: [string, string | null]
					) =>
						Effect.sync(() => {
							const [outputsJson, error] = rest
							if (typeof status !== "string") {
								throw new TypeError("Unknown named parameter 'status'")
							}
							const store = memory.runStoreFor(id)
							const positionJson = store.getDetails().position_json
							store.finishRun({ status, outputsJson, error, positionJson })
							ended.push(id)
						}),
					patchDetails: (patch: Parameters<typeof object.patchDetails>[0]) =>
						lagging().breaks === true && ended.includes(id)
							? Effect.fail(
									new RpcCallError({
										method: "patchDetails",
										cause: new Error("Network connection lost."),
									}),
								)
							: object.patchDetails(patch),
					...lacking(["getRecord"]),
					...lacking(
						["endRun", "settled", "eraseWithBranches", "eraseContents", "announced"],
						refused,
					),
				}
	}
	const objects = Layer.mergeAll(
		Layer.succeed(Context.Service<unknown, unknown>("AutomationDO"), {
			getByName: automationObject,
		}),
		Layer.succeed(Context.Service<unknown, unknown>("AutomationRunDO"), { getByName: runObject }),
		Layer.succeed(Cloudflare.Worker.Self, answers({})),
	)
	return Effect.map(
		Layer.build(
			AutomationClientLive.pipe(
				Layer.provide(answers<Layer.Layer<Layer.Services<typeof AutomationClientLive>>>(objects)),
			),
		),
		(context) => Context.get(context, AutomationClient),
	)
}

const previousTenants = (client: TenantClient["Service"]): TenantClient["Service"] => ({
	...client,
	directory: {
		...client.directory,
		ensureDefaultWorkspace: () =>
			Effect.map(client.directory.ensureDefaultWorkspace(), (row) =>
				without(row, ...WORKSPACE_SETTINGS),
			),
		getWorkspace: (id) =>
			Effect.map(client.directory.getWorkspace(id), (row) =>
				row === null ? null : without(row, ...WORKSPACE_SETTINGS),
			),
		updateWorkspace: ({ limits, ...input }) =>
			Effect.map(
				client.directory.updateWorkspace({
					...without(input, ...WORKSPACE_SETTINGS),
					...(limits === undefined ? {} : { limits: without(limits, "when_full") }),
				}),
				(update) =>
					update.ok
						? { ...update, workspace: without(update.workspace, ...WORKSPACE_SETTINGS) }
						: update,
			),
	},
	forTenant: (id) => {
		const object = client.forTenant(id)
		return {
			...object,
			...lacks("getFiles"),
			createAgentV2: (input) =>
				Effect.map(object.createAgentV2(without(input, ...AGENT_SETTINGS)), (created) =>
					"agent" in created
						? { ...created, agent: without(created.agent, ...AGENT_SETTINGS) }
						: created,
				),
			updateAgentV2: (input) =>
				Effect.map(object.updateAgentV2(without(input, ...AGENT_SETTINGS)), (updated) =>
					"agent" in updated
						? { ...updated, agent: without(updated.agent, ...AGENT_SETTINGS) }
						: updated,
				),
			createWorkspaceBudget: (input) =>
				Effect.map(object.createWorkspaceBudget(input), (created) => without(created, "created")),
			getFiles: () => Effect.die(new ObjectUpdating({ method: "getFiles" })),
			listEvalRuns: (workspaceId, evalSetId, { suggestion: _, ...options }) =>
				object.listEvalRuns(workspaceId, evalSetId, options),
			updateEvalSet: (input) =>
				Effect.map(object.updateEvalSet(input), (update) =>
					answers(update.status === "saved" ? update.row : null),
				),
			getAgentV2: (...args) =>
				Effect.map(object.getAgentV2(...args), (agent) =>
					agent === null ? null : without(agent, ...AGENT_SETTINGS),
				),
		}
	},
})

const previousSessions = (client: SessionClient["Service"]): SessionClient["Service"] => ({
	forSession: (id) => {
		const object = client.forSession(id)
		return {
			...object,
			listScheduledInputs: () =>
				Effect.map(object.listScheduledInputs(), (rows) =>
					rows.map((row) => without(row, "repeat")),
				),
			getUsageSummary: () =>
				Effect.map(object.getUsageSummary(), (usage) => without(usage, ...CACHED)),
			listModelRequests: (input) =>
				Effect.map(object.listModelRequests(input), (page) => ({
					...page,
					data: page.data.map((request) => without(request, ...CACHED)),
				})),
		}
	},
})

interface Answer {
	readonly status: number
	readonly retry: string | null
	readonly body: {
		readonly id: string
		readonly version: number
		readonly name: string
		readonly status: string
		readonly recorded_usage: { readonly cache_read_input_tokens: number }
		readonly data: ReadonlyArray<{ readonly action: string; readonly resource_id: string }>
	}
}

type Payload = Parameters<typeof sendRequest>[1]["body"]

type Fetch = Effect.Success<typeof makeApiHandler>["fetch"]

describe.each(["this", "the previous"] as const)("objects on %s release", (release) => {
	const withApi = async (
		body: (input: {
			readonly fetch: Fetch
			readonly send: (method: string, path: string, body?: Payload) => Effect.Effect<Answer>
			/** the stored state, whatever release the API reads it through */
			readonly stored: AutomationClient["Service"]
			/** the client the API has */
			readonly client: AutomationClient["Service"]
			readonly calls: RunCalls
			/** starts a run without the API, as a schedule does */
			readonly startRun: (
				automationId: string,
			) => ReturnType<AutomationRunExecutor["Service"]["startRun"]>
			/** rings a run object's alarm as if it were this time */
			readonly ring: (run: string, at: number) => Effect.Effect<void>
			/** puts these objects, and no others, on the previous release when that is the one tested */
			readonly lag: (objects: Lagging) => void
		}) => Effect.Effect<void, never, never>,
	): Promise<void> => {
		const previous = release === "the previous"
		let lagging: Lagging = {}
		const calls: RunCalls = { ended: [], answered: [], refused: [] }
		const { automationClient, layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Done", 4, 2),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const stored = yield* AutomationClient
					const tenants = yield* TenantClient
					const sessions = yield* SessionClient
					const automations = yield* liveAutomations(automationClient, () => lagging, calls)
					const executor = yield* makeAutomationRunExecutor.pipe(
						Effect.provideService(AutomationClient, automations),
					)
					automationClient.setDriver(executor)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(AutomationClient, automations),
						Effect.provideService(AutomationRunExecutor, executor),
						Effect.provideService(TenantClient, previous ? previousTenants(tenants) : tenants),
						Effect.provideService(SessionClient, previous ? previousSessions(sessions) : sessions),
					)
					const send = (method: string, path: string, payload?: Payload) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(payload === undefined ? {} : { body: payload }),
							})
							return {
								status: response.status,
								retry: response.headers.get("x-should-retry"),
								body: answers<Answer["body"]>(yield* Effect.promise(() => response.json())),
							}
						})
					yield* body({
						fetch,
						send,
						stored,
						client: automations,
						calls,
						startRun: (automationId) =>
							executor.startRun({
								automation_id: AutomationId.make(automationId),
								workspace_id: DEFAULT_WORKSPACE_ID,
								trigger_type: "manual",
							}),
						ring: (run, at) =>
							Effect.promise(() => automationClient.fireRunAlarm(run, at).catch(() => undefined)),
						lag: (objects) => {
							lagging = previous ? objects : {}
						},
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}

	const wait = { type: "wait", for: 3600, then: { out: null } }

	const until = <A>(read: Effect.Effect<A>, done: (value: A) => boolean) =>
		Effect.gen(function* () {
			for (let attempt = 0; attempt < 250; attempt++) {
				const value = yield* read
				if (done(value)) {
					return value
				}
				yield* Effect.promise(
					() =>
						new Promise<void>((resolve) => {
							setTimeout(resolve, 20)
						}),
				)
			}
			throw new Error("Timed out waiting for the run")
		})

	const ALL: Lagging = { automations: true, runs: () => true }

	const statusOf = (stored: AutomationClient["Service"], run: string) =>
		Effect.map(stored.forRun(run).getRun(), (meta) => meta?.status)

	it("cancels a waiting run and gives its slot back", async () => {
		await withApi(({ send, stored, calls, startRun, lag }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/automations", {
					name: "Wait",
					start: "hold",
					nodes: { hold: wait },
				})
				expect(made.status).toBe(201)
				const automation = stored.forAutomation(made.body.id)
				const config = yield* automation.getConfig()
				if (config === null) {
					throw new Error("Expected the automation")
				}
				yield* automation.upsertConfig({ ...config, maxConcurrency: 1 })
				const run = (yield* send("POST", `/v1/automations/${made.body.id}/run`)).body.id
				const status = statusOf(stored, run)
				yield* until(status, (now) => now === "waiting")
				lag(ALL)
				expect((yield* startRun(made.body.id)).status).toBe("at_capacity")

				expect((yield* send("POST", `/v1/automation_runs/${run}/cancel`)).status).toBe(200)
				expect(yield* status).toBe("cancelled")
				const position = (yield* stored.forRun(run).getDetails()).position_json
				expect(JSON.parse(position)).toMatchObject({
					public_status: "cancelled",
					active_wait: null,
				})
				expect((yield* startRun(made.body.id)).status).toBe("started")
				expect(calls.ended).toEqual([run])
			}),
		)
	})

	it("starts a run, or asks to try again", async () => {
		await withApi(({ send, lag }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/automations", {
					name: "Start",
					start: "hold",
					nodes: { hold: wait },
				})
				lag(ALL)
				const start = send("POST", `/v1/automations/${made.body.id}/run`)
				const first = yield* start
				if (release === "the previous") {
					expect([first.status, first.retry]).toEqual([503, "true"])
					lag({})
					expect((yield* start).status).toBe(201)
				} else {
					expect(first.status).toBe(201)
				}
			}),
		)
	})

	it("applies a script's state once", async () => {
		await withApi(({ send, client, lag }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/automations", {
					name: "State",
					start: "done",
					nodes: { done: { type: "end", result: "ok" } },
				})
				lag(ALL)
				const object = client.forAutomation(made.body.id)
				const conflict = { ok: false, reason: "conflict" }
				const write = (step: string, revision: number, values: Readonly<Record<string, number>>) =>
					commitAutomationUserState(object, step, revision, values)
				expect(yield* write("run/a", 0, { count: 1, old: 1 })).toEqual({ ok: true, revision: 1 })
				expect(yield* write("run/b", 1, { count: 2 })).toEqual({ ok: true, revision: 2 })
				expect(yield* write("run/b", 1, { count: 3 })).toEqual({ ok: true, revision: 2 })
				expect(yield* write("run/c", 1, { count: 3 })).toEqual(conflict)
				const state = { revision: 2, values: { count: 2 } }
				expect(yield* readAutomationUserState(object)).toEqual(state)
				expect(yield* resetAutomationUserState(object)).toBe(3)
				expect(yield* readAutomationUserState(object)).toEqual({ revision: 3, values: {} })
			}),
		)
	})

	const approval = {
		type: "approve",
		message: "Go?",
		timeout: 3600,
		then: { approved: "done", declined: null, timed_out: null },
	}

	it("ends a run whose object is updated between two calls", async () => {
		await withApi(({ send, stored, calls, lag }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/automations", {
					name: "Updated",
					start: "review",
					nodes: { review: approval, done: { type: "end", result: "Approved" } },
				})
				const run = (yield* send("POST", `/v1/automations/${made.body.id}/run`)).body.id
				yield* until(statusOf(stored, run), (now) => now === "waiting")
				lag({ runs: () => !calls.refused.includes("endRun") })
				const answer = yield* send("POST", `/v1/automation_runs/${run}/approval`, {
					node: "review",
					resolution: "approved",
				})
				expect(answer.status).toBe(200)
				yield* until(statusOf(stored, run), (now) => now === "completed")
				expect(calls.refused).toEqual(release === "the previous" ? ["endRun", "finishRun"] : [])
				expect(calls.ended).toEqual([run])
			}),
		)
	})

	it("ends a run once when its approval is answered", async () => {
		await withApi(({ send, stored, calls, lag }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/automations", {
					name: "Approve",
					start: "review",
					nodes: { review: approval, done: { type: "end", result: "Approved" } },
				})
				expect(made.status).toBe(201)
				const run = (yield* send("POST", `/v1/automations/${made.body.id}/run`)).body.id
				yield* until(statusOf(stored, run), (now) => now === "waiting")
				lag(ALL)
				const answer = send("POST", `/v1/automation_runs/${run}/approval`, {
					node: "review",
					resolution: "approved",
				})
				expect((yield* answer).status).toBe(200)
				yield* until(statusOf(stored, run), (now) => now === "completed")
				// the same answer again changes nothing
				expect((yield* answer).status).toBe(200)
				const meta = yield* stored.forRun(run).getRun()
				expect(JSON.parse(meta?.outputsJson ?? "{}")).toMatchObject({ result: "Approved" })
				expect(calls.ended).toEqual([run])
			}),
		)
	})

	it.each(["parent", "child", "child whose connection breaks"] as const)(
		"tells a parent once with a lagging %s",
		async (behind) => {
			await withApi(({ send, stored, calls, lag }) =>
				Effect.gen(function* () {
					const child = yield* send("POST", "/v1/automations", {
						name: "Child",
						start: "review",
						nodes: { review: approval, done: { type: "end", result: "Approved" } },
					})
					const parent = yield* send("POST", "/v1/automations", {
						name: "Parent",
						start: "sub",
						nodes: {
							sub: {
								type: "run",
								automation_id: child.body.id,
								timeout: 3600,
								then: { out: "after", error: null },
							},
							after: { type: "end", result: "Child ended" },
						},
					})
					expect([child.status, parent.status]).toEqual([201, 201])
					const parentRun = (yield* send("POST", `/v1/automations/${parent.body.id}/run`)).body.id
					const childRun = automationRunId(AutomationId.make(child.body.id), 1)
					yield* until(statusOf(stored, childRun), (now) => now === "waiting")
					yield* until(statusOf(stored, parentRun), (now) => now === "waiting")

					const lagged = behind === "parent" ? parentRun : childRun
					lag({
						automations: true,
						runs: (id) => id === lagged,
						breaks: behind === "child whose connection breaks",
					})
					const answer = yield* send("POST", `/v1/automation_runs/${childRun}/approval`, {
						node: "review",
						resolution: "approved",
					})
					expect(answer.status).toBe(200)
					yield* until(statusOf(stored, parentRun), (now) => now === "completed")
					expect(yield* statusOf(stored, childRun)).toBe("completed")
					const stats = yield* readAutomationStats(stored.forAutomation(child.body.id))
					expect(stats.workflow_usage).toBeDefined()
					const meta = yield* stored.forRun(parentRun).getRun()
					expect(JSON.parse(meta?.outputsJson ?? "{}")).toMatchObject({ result: "Child ended" })
					expect(calls.answered).toEqual([childRun, parentRun])
					expect(calls.ended).toEqual([childRun, parentRun])
				}),
			)
		},
	)

	it("cancels both waiting branches of a run", async () => {
		await withApi(({ send, stored, calls, lag }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/automations", {
					name: "Branches",
					start: "both",
					nodes: {
						both: {
							type: "parallel",
							branches: {
								one: { type: "inline", start: "first" },
								two: { type: "inline", start: "second" },
							},
							then: { out: "done", error: null },
						},
						first: wait,
						second: wait,
						done: { type: "end", result: "Done" },
					},
				})
				expect(made.status).toBe(201)
				const run = (yield* send("POST", `/v1/automations/${made.body.id}/run`)).body.id
				const branches = Effect.map(stored.forRun(run).getDetails(), (details) =>
					(
						answers<{ pending_join?: { branches: ReadonlyArray<{ run_id: string }> } | null }>(
							JSON.parse(details.position_json),
						).pending_join?.branches ?? []
					).map((branch) => branch.run_id),
				)
				const ids = yield* until(branches, (found) => found.length === 2)
				const statuses = Effect.forEach(ids, (id) => statusOf(stored, id))
				yield* until(statuses, (now) => now.every((status) => status === "waiting"))

				lag(ALL)
				expect((yield* send("POST", `/v1/automation_runs/${run}/cancel`)).status).toBe(200)
				expect(yield* statusOf(stored, run)).toBe("cancelled")
				expect(yield* statuses).toEqual(["cancelled", "cancelled"])
				expect(calls.ended.toSorted()).toEqual([run, ...ids].toSorted())
			}),
		)
	})

	it("gives a run its details", async () => {
		await withApi(({ send, stored, startRun, lag }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/automations", {
					name: "Details",
					start: "hold",
					nodes: { hold: wait },
				})
				lag({ runs: () => true })
				const started = yield* startRun(made.body.id)
				if (started.status !== "started") {
					throw new Error(started.status)
				}
				const { position_json } = yield* stored.forRun(started.run_id).getDetails()
				expect(JSON.parse(position_json)).toMatchObject({
					execution_deadline: expect.any(Number),
				})
			}),
		)
	})

	it("counts a run once and tells of its end once, before and after its Automation updates", async () => {
		await withApi(({ send, stored, startRun, ring, lag }) =>
			Effect.gen(function* () {
				const hook = yield* send("POST", "/v1/webhooks", {
					url: "https://hooks.example.com/runs",
					event_types: ["automation_run.succeeded"],
				})
				const child = yield* send("POST", "/v1/automations", {
					name: "Child",
					start: "done",
					nodes: { done: { type: "end", result: "Done" } },
				})
				const parent = yield* send("POST", "/v1/automations", {
					name: "Parent",
					start: "sub",
					nodes: {
						sub: {
							type: "run",
							automation_id: child.body.id,
							timeout: 3600,
							then: { out: "after", error: null },
						},
						after: { type: "end", result: "Child ended" },
					},
				})
				lag({ automations: true })
				expect((yield* startRun(parent.body.id)).status).toBe("started")
				const runs = [parent.body.id, child.body.id].map((id) =>
					automationRunId(AutomationId.make(id), 1),
				)
				for (const run of runs) {
					yield* until(statusOf(stored, run), (now) => now === "completed")
				}
				const counted = Effect.forEach([parent.body.id, child.body.id], (id) =>
					Effect.map(
						readAutomationStats(stored.forAutomation(id)),
						({ workflow_usage }) => workflow_usage?.metered_runs,
					),
				)
				yield* until(counted, (runs) => runs.every((count) => count === 1))
				lag({})
				const now = yield* Clock.currentTimeMillis
				for (const hours of [1, 2]) {
					for (const run of runs) {
						yield* ring(run, now + hours * 3_600_000)
					}
				}
				expect(yield* counted).toEqual([1, 1])
				const { last_run_at } = yield* readAutomationStats(stored.forAutomation(parent.body.id))
				expect(last_run_at).not.toBeNull()
				const deliveries = yield* send("GET", `/v1/webhooks/${hook.body.id}/deliveries`)
				expect(deliveries.body.data).toHaveLength(2)
			}),
		)
	})

	it("counts the steps of a run that ended", async () => {
		await withApi(({ send, stored, startRun, lag }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/automations", {
					name: "Count",
					start: "done",
					nodes: { done: { type: "end", result: "Done" } },
				})
				lag(ALL)
				expect((yield* startRun(made.body.id)).status).toBe("started")
				const stats = yield* until(
					readAutomationStats(stored.forAutomation(made.body.id)),
					({ workflow_usage }) => workflow_usage !== undefined,
				)
				expect(stats.workflow_usage).toMatchObject({ steps: 1 })
				lag({})
				const listed = yield* until(
					send("GET", "/v1/automation_runs?status=succeeded"),
					({ body }) => body.data.length === 1,
				)
				expect(listed.body.data).toHaveLength(1)
			}),
		)
	})

	describe.each([
		{ max_tool_calls_per_turn: 5 },
		{ model: { id: "openai/gpt-4o-mini", fallbacks: [{ id: "openai/gpt-4o" }] } },
	])("an agent with %o", (setting) => {
		const plain = { name: "Helper", model: "openai/gpt-4o-mini" }

		it.each([
			["POST", "/v1/agents"],
			["PUT", "/v1/agents/by-key/helper"],
		])("is created whole by %s %s, or not at all", async (method, path) => {
			await withApi(({ send }) =>
				Effect.gen(function* () {
					const made = yield* send(method, path, { ...plain, ...setting })
					const listed = yield* send("GET", "/v1/agents")
					if (release === "the previous") {
						expect([made.status, made.retry]).toEqual([503, "true"])
						expect(listed.body.data).toEqual([])
						expect((yield* send(method, path, plain)).status).toBeLessThan(300)
					} else {
						expect(made.status).toBeLessThan(300)
						expect(made.body).toMatchObject(setting)
					}
				}),
			)
		})

		it.each(["update", "replacement by key", "published draft", "experiment"])(
			"is saved whole by %s, or stays as it was",
			async (way) => {
				await withApi(({ send }) =>
					Effect.gen(function* () {
						const byKey = "/v1/agents/by-key/helper"
						const { id } = (yield* send("PUT", byKey, plain)).body
						const path = `/v1/agents/${id}`
						const draft = { target: "draft", ...setting }
						if (way === "published draft" || way === "experiment") {
							expect((yield* send("POST", path, draft)).status).toBe(200)
						}
						const planned =
							way === "experiment"
								? yield* send("POST", `${path}/experiment`, { type: "plan", share: 10 })
								: undefined
						const { confirmation } = answers<{
							readonly experiment?: { readonly confirmation: string }
						}>(planned?.body ?? {}).experiment ?? { confirmation: "" }
						const saved = yield* way === "update"
							? send("POST", path, setting)
							: way === "replacement by key"
								? send("PUT", byKey, { ...plain, ...setting })
								: way === "published draft"
									? send("POST", `${path}/publish`, {})
									: send("POST", `${path}/experiment`, { type: "apply", confirmation })
						const now = yield* send("GET", path)
						if (release === "the previous") {
							expect([saved.status, saved.retry]).toEqual([503, "true"])
							expect(now.body.version).toBe(1)
							expect((yield* send("POST", path, { name: "Other" })).status).toBe(200)
						} else {
							expect(saved.status).toBe(200)
							expect(now.body.version).toBe(2)
							expect(now.body).toMatchObject(setting)
						}
					}),
				)
			},
		)
	})

	it("answers an eval set edit with the saved set, and 404 for a missing one", async () => {
		await withApi(({ send }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/eval_sets", {
					name: "First",
					cases: [{ id: "a", input: "Hello", expected: "Hi" }],
					graders: [{ type: "contains" }],
				})
				const saved = yield* send("POST", `/v1/eval_sets/${made.body.id}`, {
					cases: [{ id: "b", input: "Hi", expected: "Hello" }],
				})
				expect([saved.status, saved.body.version]).toEqual([200, 2])
				const missing = yield* send("POST", "/v1/eval_sets/evset_000000000000000000000000", {
					name: "Other",
				})
				expect(missing.status).toBe(404)
			}),
		)
	})

	it("suggests nothing from another agent's eval run", async () => {
		await withApi(({ send }) =>
			Effect.gen(function* () {
				const idOf = (path: string, body: Payload) =>
					Effect.map(send("POST", path, body), (made) => {
						expect(made.status).toBeLessThan(300)
						return made.body.id
					})
				const agent = { name: "One", model: "openai/gpt-4o-mini" }
				const own = yield* idOf("/v1/agents", agent)
				const other = yield* idOf("/v1/agents", { ...agent, name: "Other" })
				const environment_id = yield* idOf("/v1/environments", { name: "Env" })
				const eval_set_id = yield* idOf("/v1/eval_sets", {
					name: "Set",
					cases: [{ id: "a", input: "Hello", expected: "Done" }],
					graders: [{ type: "contains" }],
				})
				const test = (agent_id: string) =>
					idOf("/v1/eval_runs", { eval_set_id, agent_id, environment_id })
				const baseline = Effect.map(
					send("GET", `/v1/agents/${own}/instruction_suggestions?eval_set_id=${eval_set_id}`),
					({ status, body }) => {
						expect(status).toBe(200)
						return answers<{ readonly baseline: { readonly eval_run_id: string } | null }>(body)
							.baseline?.eval_run_id
					},
				)
				yield* test(other)
				expect(yield* baseline).toBeUndefined()
				const run = yield* test(own)
				yield* test(other)
				expect(yield* baseline).toBe(run)
			}),
		)
	})

	it("keeps an exporter only when the workspace can still read all of them", async () => {
		await withApi(({ send }) =>
			Effect.gen(function* () {
				const create = (protocol: string) =>
					send("POST", "/v1/otel_exporters", {
						name: "collector",
						endpoint: "https://collector.example.com/v1/traces",
						protocol,
						sample_rate: 1,
						enabled: true,
						headers: {},
					})
				const made = yield* create("otlp_http_protobuf")
				if (release === "the previous") {
					expect([made.status, made.retry]).toEqual([503, "true"])
				} else {
					expect(made.status).toBe(201)
				}
				expect((yield* create("otlp_http_json")).status).toBe(201)
				const listed = yield* send("GET", "/v1/otel_exporters")
				expect(listed.body.data).toHaveLength(release === "the previous" ? 1 : 2)
			}),
		)
	})

	it.each([
		{ agent_updates: "keep" },
		{ sender_vaults: null },
		{ sender_vaults: { type: "create" } },
		{ connection_requests: null },
		{ connection_requests: { type: "reply" } },
	])("changes a channel's %o, or asks to try again", async (setting) => {
		await inWorld((world) =>
			Effect.gen(function* () {
				const { workspace, make, target } = yield* openWorkspace(world, "Channel")
				const { id } = channelIn(
					yield* make("/v1/inbound_channels", {
						...target,
						signing_secret: "signing-secret-of-channel",
					}),
				)
				if (release === "the previous") {
					yield* world.host.release(id, ({ apiOrigin: _, update, ...methods }) => ({
						...methods,
						update: (owner, patch) =>
							update?.(
								owner,
								without(
									answers<object>(patch),
									"agent_updates",
									"sender_vaults",
									"connection_requests",
								),
							) ?? Effect.void,
					}))
				}
				const change = (body: Payload) =>
					world.call("POST", `/v1/inbound_channels/${id}`, body, workspace)
				const changed = yield* change(setting)
				expect(changed.status, JSON.stringify(changed.body)).toBe(
					release === "the previous" ? 503 : 200,
				)
				expect((yield* change({ agent_id: target.agent_id })).status).toBe(200)
			}),
		)
	})

	it("audits a new budget", async () => {
		await withApi(({ send }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/budgets", { name: "Team", hard_limit: 100 })
				expect(made.status).toBe(201)
				const audit = yield* send("GET", "/v1/audit?limit=100")
				expect(audit.body.data.map((row) => [row.action, row.resource_id])).toContainEqual([
					"budget.created",
					made.body.id,
				])
			}),
		)
	})

	it("reads a session's usage", async () => {
		await withApi(({ fetch, send }) =>
			Effect.gen(function* () {
				const session = yield* createIdleSession(fetch)
				const usage = yield* send("GET", `/v1/sessions/${session.id}/usage`)
				expect([usage.status, usage.body.recorded_usage.cache_read_input_tokens]).toEqual([200, 0])
			}),
		)
	})

	it("lists a message that a session holds for later", async () => {
		await withApi(({ fetch, send }) =>
			Effect.gen(function* () {
				const session = yield* createIdleSession(fetch)
				const later = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }))
				const sent = yield* send("POST", `/v1/sessions/${session.id}/events`, {
					events: [
						{
							type: "user.message",
							content: [{ type: "text", text: "Plan the day." }],
							scheduled_for: later,
						},
					],
				})
				expect(sent.status).toBe(200)
				const listed = yield* send("GET", `/v1/sessions/${session.id}/inputs`)
				expect(listed.status).toBe(200)
				expect(listed.body.data).toMatchObject([{ turn: null, scheduled_for: later }])
				expect(listed.body.data[0]).not.toHaveProperty("repeat")
			}),
		)
	})

	it.each([
		{ default_model: { id: "openai/gpt-4o-mini" } },
		{ default_fast_model: { id: "openai/gpt-4o-mini" } },
		{ default_model: null },
		{ limits: { when_full: "queue" } },
	])("saves a workspace's %o, or asks to try again", async (setting) => {
		await withApi(({ send }) =>
			Effect.gen(function* () {
				const path = `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`
				const saved = yield* send("POST", path, setting)
				if (release === "the previous") {
					expect([saved.status, saved.retry]).toEqual([503, "true"])
				} else {
					expect(saved.status).toBe(200)
					expect(saved.body).toMatchObject(setting)
				}
				const known = { name: "Main", limits: { max_running_sessions: 3 } }
				const other = yield* send("POST", path, known)
				expect(other.status).toBe(200)
				expect(other.body).toMatchObject(known)
			}),
		)
	})

	it("keeps an agent's version when an update changes nothing", async () => {
		await withApi(({ send }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/agents", {
					name: "Helper",
					model: "openai/gpt-4o-mini",
				})
				expect(made.status).toBe(201)
				const same = yield* send("POST", `/v1/agents/${made.body.id}`, { name: "Helper" })
				expect([same.status, same.body.version]).toEqual([200, made.body.version])
			}),
		)
	})
})

it("keeps an event that names its turn or run from a dispatcher without the guard for it", () =>
	Effect.gen(function* () {
		const dispatched: Array<string> = []
		const objects = Layer.mergeAll(
			Layer.succeed(Context.Service<unknown, unknown>("AutomationDO"), {
				getByName: () => ({
					dispatchPlatform: (page: PlatformPage) =>
						Effect.sync(() => {
							dispatched.push(page.event.eventId)
						}),
					...lacking(["dispatchProduced"]),
				}),
			}),
			Layer.succeed(Context.Service<unknown, unknown>("AutomationRunDO"), {}),
			Layer.succeed(Cloudflare.Worker.Self, answers({})),
		)
		const client = Context.get(
			yield* Layer.build(
				AutomationClientLive.pipe(
					Layer.provide(answers<Layer.Layer<Layer.Services<typeof AutomationClientLive>>>(objects)),
				),
			),
			AutomationClient,
		)
		const send = (eventId: string, origin: Partial<PlatformPage["event"]>) =>
			Effect.exit(
				client.dispatchPlatform?.({
					event: {
						workspaceId: DEFAULT_WORKSPACE_ID,
						eventId,
						eventType: "file.created",
						resourceId: "file_1",
						resourceType: "file",
						occurredAt: 1,
						...origin,
					},
					attempt: "1",
					after: "",
				}) ?? Effect.void,
			)
		expect((yield* send("uploaded", {}))._tag).toBe("Success")
		expect((yield* send("of-turn", { originSessionId: "sess_1", originTurn: 1 }))._tag).toBe(
			"Failure",
		)
		expect(
			(yield* send("of-run", { automationId: "auto_1", originRunId: "arun_auto_1_1" }))._tag,
		).toBe("Failure")
		// The object has always had this event, so it keeps it.
		expect((yield* send("idle", { eventType: "session.status_idled", originTurn: 1 }))._tag).toBe(
			"Success",
		)
		expect(dispatched).toEqual(["uploaded", "idle"])
	}).pipe(Effect.scoped, Effect.runPromise))
