import { extractLastUserText } from "@checkfu/pi/testing/pi"
import { describe, expect, it } from "@effect/vitest"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import { ObjectUpdating } from "../src/Placement.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

const post = <A>(apiFetch: ApiFetch, path: string, body: unknown, key?: string) =>
	Effect.gen(function* () {
		const headers = {
			...AUTH_HEADERS,
			...(key === undefined ? {} : { "Idempotency-Key": key }),
		}
		const res = yield* sendRequest(apiFetch, { method: "POST", path, headers, body })
		return { status: res.status, body: (yield* Effect.promise(() => res.json())) as A }
	})

const get = (apiFetch: ApiFetch, path: string) =>
	Effect.map(
		sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS }),
		(res) => res.status,
	)

describe("Stateless runs", () => {
	it("returns a structured answer from one request and keeps no session", async () => {
		const prompts: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			prompts.push(extractLastUserText(context))
			return Promise.resolve(makeAssistantReply(model, null, '{"label":"spam"}', 12, 5))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* post<{ readonly id: string }>(apiFetch, "/v1/agents", {
						name: "Classifier",
						model: "gpt-4o-mini",
						replies_only: true,
					})
					const schema = {
						type: "object",
						properties: { label: { type: "string", enum: ["spam", "ham"] } },
						required: ["label"],
						additionalProperties: false,
					}
					const run = yield* post<{
						readonly session_id: string
						readonly status: string
						readonly output: unknown
						readonly usage: { readonly input_tokens: number } | null
					}>(apiFetch, "/v1/runs", {
						agent: agent.body.id,
						prompt: "Win a free cruise now!",
						output_schema: schema,
						timeout_ms: 10_000,
					})
					expect(run.status).toBe(200)
					expect(run.body).toMatchObject({ status: "completed", output: { label: "spam" } })
					expect(run.body.usage?.input_tokens).toBe(12)
					expect(prompts[0]).toContain("Win a free cruise now!")
					expect(yield* get(apiFetch, `/v1/sessions/${run.body.session_id}`)).toBe(404)

					const refused = yield* post<{ readonly error: { readonly message: string } }>(
						apiFetch,
						"/v1/runs",
						{ agent: agent.body.id, prompt: "Again", output_schema: { $ref: "#/missing" } },
					)
					expect(refused.status).toBe(400)
					const bogus = yield* post<{ readonly error: { readonly message: string } }>(
						apiFetch,
						"/v1/runs",
						{ agent: agent.body.id, prompt: "Again", output_schema: { type: "bogus" } },
					)
					expect([bogus.status, bogus.body.error.message]).toEqual([
						400,
						expect.stringContaining('output_schema is not a usable JSON Schema: /type is "bogus"'),
					])
					expect(prompts).toHaveLength(1)

					const read = <A>(path: string) =>
						Effect.flatMap(
							sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS }),
							(res) => Effect.promise(() => res.json() as Promise<A>),
						)
					const runs = yield* read<{
						readonly data: ReadonlyArray<{ readonly session_id: string }>
					}>(`/v1/runs?session_id=${run.body.session_id}`)
					expect(runs.data.map((row) => row.session_id)).toEqual([run.body.session_id])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	interface Answer {
		readonly session_id: string
		readonly status: string
		readonly text: string | null
		readonly error?: { readonly code?: string; readonly type?: string }
	}

	const startAgent = (apiFetch: ApiFetch) =>
		Effect.map(
			post<{ readonly id: string }>(apiFetch, "/v1/agents", {
				name: "Classifier",
				model: "gpt-4o-mini",
				replies_only: true,
			}),
			({ body }) => body.id,
		)

	it("answers a repeated Idempotency-Key with the first run, during it and after it", async () => {
		const prompts: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			prompts.push(extractLastUserText(context))
			await new Promise((resolve) => {
				setTimeout(resolve, 50)
			})
			return makeAssistantReply(model, null, `answer ${prompts.length}`, 12, 5)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const body = { agent: yield* startAgent(apiFetch), prompt: "Once", timeout_ms: 10_000 }
					const run = (key: string, prompt = "Once") =>
						post<Answer>(apiFetch, "/v1/runs", { ...body, prompt }, key)

					const [first, during] = yield* Effect.all([run("k1"), run("k1")], { concurrency: 2 })
					expect(first).toMatchObject({
						status: 200,
						body: { status: "completed", text: "answer 1" },
					})
					expect(during).toEqual(first)
					expect(yield* run("k1")).toEqual(first)
					expect(yield* get(apiFetch, `/v1/sessions/${first.body.session_id}`)).toBe(404)
					expect(yield* run("k1", "Something else")).toMatchObject({
						status: 409,
						body: { error: { code: "idempotency_key_reused" } },
					})
					expect(prompts).toHaveLength(1)

					const other = yield* run("k2")
					expect(other.body.text).toBe("answer 2")
					expect(other.body.session_id).not.toBe(first.body.session_id)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("gives a retry the run of a request that died, for a day, and runs one that was refused", async () => {
		let deaths = 1
		const prompts: Array<string> = []
		const { layer, closeAll, tenantClient } = makePiDurableTestLayer(
			async (model, context) => {
				prompts.push(extractLastUserText(context))
				return makeAssistantReply(model, null, "done", 12, 5)
			},
			{
				wrapSessionClient: (client) => ({
					...client,
					forSession: (id) => {
						const stub = client.forSession(id)
						return {
							...stub,
							getRunForEvent: (eventId) =>
								Effect.suspend(() => {
									if (deaths > 0) {
										deaths -= 1
										return Effect.die(new Error("the connection dropped"))
									}
									return stub.getRunForEvent(eventId)
								}),
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* startAgent(apiFetch)
					const run = (key: string, prompt: string) =>
						post<Answer>(apiFetch, "/v1/runs", { agent, prompt, timeout_ms: 10_000 }, key)

					expect((yield* run("died", "Charge once")).status).toBeGreaterThanOrEqual(500)
					const retried = yield* run("died", "Charge once")
					expect(retried).toMatchObject({
						status: 200,
						body: { status: "completed", text: "done" },
					})
					expect(prompts).toHaveLength(1)
					expect(yield* get(apiFetch, `/v1/sessions/${retried.body.session_id}`)).toBe(404)

					const newWork = (new_work: "paused" | "allowed") =>
						post(apiFetch, `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, { admission: { new_work } })
					yield* newWork("paused")
					expect((yield* run("refused", "Later")).status).toBeGreaterThanOrEqual(400)
					yield* newWork("allowed")
					expect(yield* run("refused", "Later")).toMatchObject({
						status: 200,
						body: { status: "completed", text: "done" },
					})
					expect(prompts).toHaveLength(2)

					deaths = 1
					expect((yield* run("aged", "Old work")).status).toBeGreaterThanOrEqual(500)
					tenantClient
						.dbFor(DEFAULT_WORKSPACE_ID)
						.exec("UPDATE idempotency_keys SET created_at = created_at - 86400001")
					expect(yield* run("aged", "New work")).toMatchObject({
						status: 200,
						body: { status: "completed", text: "done" },
					})
					expect(prompts.filter((prompt) => prompt.includes("New work"))).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("gives the first request the kept answer when a repeat finished before it read its run", async () => {
		let overtake: (() => Promise<void>) | undefined
		let calls = 0
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => {
				calls += 1
				return makeAssistantReply(model, null, "done", 1, 1)
			},
			{
				wrapSessionClient: (client) => ({
					...client,
					forSession: (id) => {
						const stub = client.forSession(id)
						return {
							...stub,
							getRunForEvent: (eventId) =>
								Effect.suspend(() => {
									const repeat = overtake
									overtake = undefined
									return repeat === undefined
										? stub.getRunForEvent(eventId)
										: Effect.andThen(Effect.promise(repeat), stub.getRunForEvent(eventId))
								}),
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
					const body = { agent: yield* startAgent(apiFetch), prompt: "Now", timeout_ms: 10_000 }
					const run = post<Answer>(apiFetch, "/v1/runs", body, "overtaken")
					let repeated: { readonly status: number; readonly body: Answer } | undefined
					overtake = async () => {
						repeated = await runPromise(run)
					}
					const first = yield* run
					expect(first).toMatchObject({ status: 200, body: { status: "completed", text: "done" } })
					expect(repeated).toEqual(first)
					expect(yield* run).toEqual(first)
					expect(calls).toBe(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("stops a run at its timeout and gives a repeat the same answer", async () => {
		let calls = 0
		const { layer, closeAll } = makePiDurableTestLayer(async (model, _context, signal) => {
			calls += 1
			await new Promise<void>((resolve) => {
				signal?.addEventListener("abort", () => resolve(), { once: true })
			})
			return makeAssistantReply(model, null, "late", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const body = { agent: yield* startAgent(apiFetch), prompt: "Slow", timeout_ms: 1000 }
					const run = post<Answer & { readonly completed_at: string | null }>(
						apiFetch,
						"/v1/runs",
						body,
						"slow",
					)
					const first = yield* run
					expect(first).toMatchObject({
						status: 200,
						body: { status: "stopped", error: { type: "timeout" } },
					})
					expect(first.body.completed_at).not.toBeNull()
					expect(yield* run).toEqual(first)
					expect(calls).toBe(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("refuses to repeat a run whose answer was too large to keep", async () => {
		let calls = 0
		const { layer, closeAll } = makePiDurableTestLayer((model) => {
			calls += 1
			return Promise.resolve(makeAssistantReply(model, null, "done", 1, 1))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, {
							...tenants,
							forTenant: (id) => {
								const tenant = tenants.forTenant(id)
								return {
									...tenant,
									keepRunAnswer: (input) =>
										tenant.keepRunAnswer({
											...input,
											answer_json: input.answer_json + " ".repeat(140_000),
										}),
								}
							},
						}),
					)
					const body = { agent: yield* startAgent(apiFetch), prompt: "Long", timeout_ms: 10_000 }
					const first = yield* post<Answer>(apiFetch, "/v1/runs", body, "long")
					expect([first.status, first.body.text]).toEqual([200, "done"])
					expect(yield* post(apiFetch, "/v1/runs", body, "long")).toMatchObject({
						status: 409,
						body: { error: { message: expect.stringContaining("too large to keep") } },
					})
					expect(calls).toBe(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("asks for a retry, and runs nothing, while the workspace still runs the release before", async () => {
		let calls = 0
		const { layer, closeAll } = makePiDurableTestLayer((model) => {
			calls += 1
			return Promise.resolve(makeAssistantReply(model, null, "done", 1, 1))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					let updating = true
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, {
							...tenants,
							forTenant: (id) => {
								const tenant = tenants.forTenant(id)
								return {
									...tenant,
									claimRun: (input) =>
										updating
											? Effect.die(new ObjectUpdating({ method: "claimRun" }))
											: tenant.claimRun(input),
								}
							},
						}),
					)
					const body = { agent: yield* startAgent(apiFetch), prompt: "Now", timeout_ms: 10_000 }
					expect((yield* post(apiFetch, "/v1/runs", body, "rollout")).status).toBe(503)
					expect(calls).toBe(0)
					updating = false
					expect(yield* post(apiFetch, "/v1/runs", body, "rollout")).toMatchObject({
						status: 200,
						body: { status: "completed", text: "done" },
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

interface QueuedRun {
	readonly id: string
	readonly automation_id: string
}

describe("Batch runs", () => {
	it("refuses a prompt that reads a field no item has, before anything is saved or run", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "done", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* post<{ readonly id: string }>(apiFetch, "/v1/agents", {
						name: "Clerk",
						model: "gpt-4o-mini",
					})
					const environment = yield* post<{ readonly id: string }>(apiFetch, "/v1/environments", {
						name: "Orders",
					})
					const batch = (
						prompt: string,
						items: ReadonlyArray<unknown> = [{ order: 1 }, { order: 2, note: null }],
					) =>
						post<{ readonly error?: { readonly message: string } }>(apiFetch, "/v1/runs/batch", {
							agent: agent.body.id,
							environment_id: environment.body.id,
							prompt,
							items,
						})
					for (const reference of ["{{trigger.item.ordr}}", "{{trigger.body.customer}}"]) {
						const refused = yield* batch(`Decide {{trigger.item.order}} ${reference}.`)
						expect([refused.status, refused.body.error?.message]).toEqual([
							400,
							`The prompt reads ${reference}, which neither an item nor the request has. Correct the name, leave it out, or send the field as null.`,
						])
					}
					const saved = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/automations",
						headers: AUTH_HEADERS,
					})
					expect(yield* Effect.promise(() => saved.json())).toMatchObject({ data: [] })
					// A field only some items have, or one that is null, and a prompt that reads no item can be meant.
					for (const prompt of [
						"Decide {{trigger.item.note}}.",
						"Write a haiku.",
						"Item {{trigger.index}} of {{trigger.body.items}}, {{trigger.type}}.",
					]) {
						expect([prompt, (yield* batch(prompt)).status]).toEqual([prompt, 201])
					}
					const noted = "Decide {{trigger.item.note}} again."
					expect((yield* batch(noted, [{ order: 1 }])).status).toBe(400)
					expect((yield* batch(noted, [{ order: 1, note: null }])).status).toBe(201)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("answers each item with a typed output, and retries only the ones that failed", async () => {
		let isBroken = true
		let asked = 0
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			asked += 1
			const isThird = JSON.stringify(context).includes("Classify third.")
			const reply = isBroken && isThird ? "I cannot say." : '{"label":"spam"}'
			return Promise.resolve(makeAssistantReply(model, null, reply, 1, 1))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* post<{ readonly id: string }>(apiFetch, "/v1/agents", {
						name: "Classifier",
						model: "gpt-4o-mini",
					})
					const environment = yield* post<{ readonly id: string }>(apiFetch, "/v1/environments", {
						name: "Classify",
					})
					const batch = (items: ReadonlyArray<string>, output_schema: unknown, key?: string) =>
						post<QueuedRun>(
							apiFetch,
							"/v1/runs/batch",
							{
								agent: agent.body.id,
								environment_id: environment.body.id,
								prompt: "Classify {{trigger.item}}.",
								items,
								concurrency: 2,
								output_schema,
							},
							key,
						)
					const schema = {
						type: "object",
						properties: { label: { type: "string" } },
						required: ["label"],
					}
					const read = <A>(path: string) =>
						Effect.flatMap(
							sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS }),
							(res) => Effect.promise(() => res.json() as Promise<A>),
						)
					const settled = (run: QueuedRun) =>
						read<{ readonly status: string }>(`/v1/automation_runs/${run.id}`).pipe(
							Effect.repeat({
								until: ({ status }) => status !== "queued" && status !== "running",
								schedule: Schedule.spaced("50 millis"),
								times: 200,
							}),
							Effect.map(({ status }) => status),
						)
					const ended = (run: QueuedRun) =>
						Effect.gen(function* () {
							const status = yield* settled(run)
							const items = yield* read<{
								readonly data: ReadonlyArray<{ readonly index: number }>
								readonly summary: { readonly done: number; readonly failed: number }
							}>(`/v1/automation_runs/${run.id}/steps/batch/batch_items`)
							return { ...items, status }
						})
					const retry = (run: QueuedRun, key?: string) =>
						post<QueuedRun>(
							apiFetch,
							`/v1/automation_runs/${run.id}/rerun?items=failed`,
							undefined,
							key,
						)
					const hook = yield* post<{ readonly id: string }>(apiFetch, "/v1/webhooks", {
						url: "https://hooks.example.com/batches",
						event_types: [
							"automation_run.succeeded",
							"automation_run.skipped",
							"automation_run.failed",
						],
					})
					const announced = (run: QueuedRun) =>
						read<{
							readonly data: ReadonlyArray<{
								readonly event_type: string
								readonly event_id: string
							}>
						}>(`/v1/webhooks/${hook.body.id}/deliveries`).pipe(
							Effect.map(({ data }) =>
								data
									.filter(({ event_id }) => event_id.startsWith(`evt_${run.id}_`))
									.map(({ event_type }) => event_type),
							),
							Effect.repeat({
								until: (types) => types.length > 0,
								schedule: Schedule.spaced("50 millis"),
								times: 100,
							}),
						)

					expect((yield* batch(["first"], { $ref: "#/missing" })).status).toBe(400)
					const first = yield* batch(["first", "second", "third"], schema)
					expect(first.status).toBe(201)
					expect(yield* ended(first.body)).toMatchObject({
						status: "succeeded",
						data: [
							{ index: 0, status: "done", output: '{"label":"spam"}' },
							{ index: 1, status: "done", output: '{"label":"spam"}' },
							{
								index: 2,
								status: "failed",
								error: { type: "workflow_batch_item_output_invalid" },
							},
						],
						summary: { started: 3, running: 0, done: 2, failed: 1 },
					})
					expect(asked).toBe(4)
					expect(yield* announced(first.body)).toEqual(["automation_run.succeeded"])

					isBroken = false
					const second = yield* retry(first.body, "failed-once")
					expect(second.status).toBe(201)
					expect(yield* ended(second.body)).toMatchObject({
						status: "succeeded",
						data: [{ index: 2, status: "done", output: '{"label":"spam"}' }],
						summary: { started: 1, running: 0, done: 1, failed: 0 },
					})
					expect(asked).toBe(5)
					expect(yield* announced(second.body)).toEqual(["automation_run.succeeded"])
					expect((yield* retry(first.body, "failed-once")).body.id).toBe(second.body.id)
					expect(asked).toBe(5)
					expect((yield* retry(second.body)).status).toBe(409)

					const unlisted = yield* post<QueuedRun>(
						apiFetch,
						`/v1/automations/${first.body.automation_id}/run_with_input`,
						{ input: { items: "none" } },
					)
					expect(yield* settled(unlisted.body)).toBe("failed")
					expect(yield* announced(unlisted.body)).toEqual(["automation_run.failed"])

					const again = yield* batch(["fourth"], schema, "fourth-once")
					expect(again.body.automation_id).toBe(first.body.automation_id)
					const changed = yield* post(apiFetch, `/v1/agents/${agent.body.id}`, {
						version: 1,
						model: "gpt-4o",
					})
					expect(changed.status).toBe(200)
					const later = yield* batch(["fourth"], schema)
					expect(later.body.automation_id).not.toBe(first.body.automation_id)
					expect((yield* batch(["fourth"], schema, "fourth-once")).body.id).toBe(again.body.id)
					expect((yield* batch(["fifth"], schema)).body.automation_id).toBe(
						later.body.automation_id,
					)
					const clients = yield* AutomationClient
					const raced = yield* makeApiHandler.pipe(
						Effect.provideService(AutomationClient, {
							...clients,
							forRun: (id) => {
								const stub = clients.forRun(id)
								return {
									...stub,
									listBatchItems: (input) =>
										stub.listBatchItems(input).pipe(
											Effect.tap(() =>
												post(apiFetch, `/v1/automations/${first.body.automation_id}`, {
													start: "published",
													nodes: { published: { type: "end" } },
												}).pipe(Effect.map((edit) => expect(edit.status).toBe(200))),
											),
										),
								}
							},
						}),
					)
					const stale = yield* post(
						raced.fetch,
						`/v1/automation_runs/${first.body.id}/rerun?items=failed`,
						undefined,
					)
					expect(stale.status).toBe(409)
					expect(yield* retry(first.body, "failed-once")).toEqual(second)
					expect((yield* retry(first.body)).status).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}, 60_000)
})
