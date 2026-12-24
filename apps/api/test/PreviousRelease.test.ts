import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { ObjectUpdating } from "../src/Placement.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import {
	makeAutomationRunExecutor,
	readAutomationStats,
} from "../src/Workflow/AutomationRunExecutor.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

// During a rollout an object answers in the shape of the release it still runs.
const answers = <A>(value: unknown) => value as A

const without = <A extends object>(value: A, ...keys: ReadonlyArray<string>): A =>
	answers(Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))))

const CACHED = ["cache_read_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens"]

const previousAutomations = (
	client: AutomationClient["Service"],
	runsUpdated: () => boolean,
): AutomationClient["Service"] => ({
	forAutomation: (id) => {
		const object = client.forAutomation(id)
		return {
			...object,
			admitRun: (input) =>
				Effect.map(object.admitRun(input), (admission) => without(admission, "unchecked")),
			releaseRun: (...args) => Effect.as(object.releaseRun(...args), answers<boolean>(undefined)),
		}
	},
	forRun: (id) => {
		const object = client.forRun(id)
		return {
			...object,
			endRun: (finish) =>
				Effect.suspend(() =>
					runsUpdated()
						? object.endRun(finish)
						: Effect.die(new ObjectUpdating({ method: "endRun" })),
				),
		}
	},
})

const previousTenants = (client: TenantClient["Service"]): TenantClient["Service"] => ({
	...client,
	forTenant: (id) => {
		const object = client.forTenant(id)
		return {
			...object,
			createWorkspaceBudget: (input) =>
				Effect.map(object.createWorkspaceBudget(input), (created) => without(created, "created")),
			updateEvalSet: (input) =>
				Effect.map(object.updateEvalSet(input), (update) =>
					answers(update.status === "saved" ? update.row : null),
				),
			getAgentV2: (...args) =>
				Effect.map(object.getAgentV2(...args), (agent) =>
					agent === null ? null : without(agent, "model_fallbacks"),
				),
		}
	},
})

const previousSessions = (client: SessionClient["Service"]): SessionClient["Service"] => ({
	forSession: (id) => {
		const object = client.forSession(id)
		return {
			...object,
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
			/** moves the run objects to this release */
			readonly updateRuns: () => void
		}) => Effect.Effect<void, never, never>,
	): Promise<void> => {
		const previous = release === "the previous"
		let runsUpdated = !previous
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Done", 4, 2),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const stored = yield* AutomationClient
					const tenants = yield* TenantClient
					const sessions = yield* SessionClient
					const automations = previous ? previousAutomations(stored, () => runsUpdated) : stored
					const executor = yield* makeAutomationRunExecutor.pipe(
						Effect.provideService(AutomationClient, automations),
					)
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
								body: answers<Answer["body"]>(yield* Effect.promise(() => response.json())),
							}
						})
					yield* body({
						fetch,
						send,
						stored,
						updateRuns: () => {
							runsUpdated = true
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

	it("cancels a waiting run and gives its slot back", async () => {
		await withApi(({ send, stored, updateRuns }) =>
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
				const start = send("POST", `/v1/automations/${made.body.id}/run`)
				const run = (yield* start).body.id
				const status = Effect.map(stored.forRun(run).getRun(), (meta) => meta?.status)
				yield* until(status, (now) => now === "waiting")
				const refused = yield* start
				expect(refused.status).toBeLessThan(500)
				expect(refused.body.id).toBeUndefined()

				const cancel = Effect.map(
					send("POST", `/v1/automation_runs/${run}/cancel`),
					(answer) => answer.status,
				)
				if (release === "the previous") {
					expect(yield* cancel).toBe(503)
				}
				updateRuns()
				expect(yield* cancel).toBe(200)
				expect(yield* status).toBe("cancelled")
				expect((yield* start).body.id).not.toBe(run)
			}),
		)
	})

	it("cancels both waiting branches of a run", async () => {
		await withApi(({ send, stored, updateRuns }) =>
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
				const statuses = Effect.forEach(ids, (id) =>
					Effect.map(stored.forRun(id).getRun(), (meta) => meta?.status),
				)
				yield* until(statuses, (now) => now.every((status) => status === "waiting"))

				const cancel = Effect.map(
					send("POST", `/v1/automation_runs/${run}/cancel`),
					(answer) => answer.status,
				)
				if (release === "the previous") {
					expect(yield* cancel).toBe(503)
				}
				updateRuns()
				expect(yield* cancel).toBe(200)
				expect((yield* stored.forRun(run).getRun())?.status).toBe("cancelled")
				expect(yield* statuses).toEqual(["cancelled", "cancelled"])
			}),
		)
	})

	it("counts the steps of a run that ended", async () => {
		await withApi(({ send, stored, updateRuns }) =>
			Effect.gen(function* () {
				updateRuns()
				const made = yield* send("POST", "/v1/automations", {
					name: "Count",
					start: "done",
					nodes: { done: { type: "end", result: "Done" } },
				})
				yield* send("POST", `/v1/automations/${made.body.id}/run`)
				const stats = yield* until(
					readAutomationStats(stored.forAutomation(made.body.id)),
					({ workflow_usage }) => workflow_usage !== undefined,
				)
				expect(stats.workflow_usage).toMatchObject({ steps: 1 })
			}),
		)
	})

	it("answers an eval set edit with the saved set, and 404 for a missing one", async () => {
		await withApi(({ send }) =>
			Effect.gen(function* () {
				const made = yield* send("POST", "/v1/eval_sets", {
					name: "First",
					cases: [{ id: "a", input: "Hello" }],
					graders: [{ type: "contains" }],
				})
				const saved = yield* send("POST", `/v1/eval_sets/${made.body.id}`, {
					cases: [{ id: "b", input: "Hi" }],
				})
				expect([saved.status, saved.body.version]).toEqual([200, 2])
				const missing = yield* send("POST", "/v1/eval_sets/evset_000000000000000000000000", {
					name: "Other",
				})
				expect(missing.status).toBe(404)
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
