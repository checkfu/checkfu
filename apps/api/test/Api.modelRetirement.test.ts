import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as TestClock from "effect/testing/TestClock"
import type { ModelRetirement } from "@checkfu/pi/providers"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	CUSTOM_PROVIDER_CATALOG_ENV,
	ModelRetirements,
	replacementForRetired,
} from "../src/Pi/PiCatalog.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const message = (text: string) => ({
	events: [{ type: "user.message", content: [{ type: "text", text }] }],
})

it("refuses a retired model with its replacement, ends a pinned session's run naming it, and lets the session switch to it", async () => {
	const asked: Array<string> = []
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) => {
			asked.push(model.id)
			return makeAssistantReply(model, null, "Done.", 1, 1)
		},
		{ env: { CHECKFU_API_KEY: TEST_API_KEY, ANTHROPIC_API_KEY: "sk-anthropic-test" } },
	)
	// The provider retires the model after the agent and its session were made on it.
	const retirements: Array<ModelRetirement> = []
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						const text = yield* Effect.promise(() => res.text())
						return { status: res.status, body: JSON.parse(text) as unknown, text }
					})
				const idleAt = (session: string, turn: number) =>
					call("GET", `/v1/sessions/${session}`).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 400,
							until: (got) =>
								got.text.includes('"status":"idle"') && got.text.includes(`"turn":${turn}`),
						}),
					)
				const agent = yield* call("POST", "/v1/agents", { name: "A", model: "claude-sonnet-5" })
				expect(agent.status).toBe(201)
				const env = yield* call("POST", "/v1/environments", { name: "Default" })
				const session = yield* call("POST", "/v1/sessions", {
					agent: (agent.body as { readonly id: string }).id,
					environment_id: (env.body as { readonly id: string }).id,
				})
				expect(session.status).toBe(201)
				const id = (session.body as { readonly id: string }).id

				retirements.push({
					provider: "anthropic",
					model: "claude-sonnet-5",
					replacedBy: "claude-sonnet-5-5",
					retiresOn: "2026-01-01",
				})

				const refused = yield* call("POST", "/v1/agents", { name: "B", model: "claude-sonnet-5" })
				expect(refused).toMatchObject({
					status: 400,
					body: {
						error: {
							code: "model_retired",
							message:
								'Model "claude-sonnet-5" was retired by its provider. Use "claude-sonnet-5-5" instead.',
						},
					},
				})
				const prefixed = yield* call("POST", "/v1/agents", {
					name: "C",
					model: "anthropic/claude-sonnet-5",
				})
				expect(prefixed.status).toBe(400)
				expect(prefixed.body).toMatchObject({
					error: { message: expect.stringContaining('Use "anthropic/claude-sonnet-5-5" instead.') },
				})

				expect((yield* call("POST", `/v1/sessions/${id}/events`, message("Hi"))).status).toBe(200)
				yield* idleAt(id, 1)
				const events = yield* call("GET", `/v1/sessions/${id}/events`)
				const failed = (
					events.body as {
						readonly data: ReadonlyArray<{
							readonly type: string
							readonly error?: { readonly type: string; readonly message: string }
						}>
					}
				).data.filter((event) => event.type === "session.error")
				expect(failed).toHaveLength(1)
				expect(failed[0]?.error?.type).toBe("model_retired")
				expect(failed[0]?.error?.message).toContain('Use "claude-sonnet-5-5" instead.')
				expect(asked).toEqual([])

				const model = yield* call("GET", "/v1/models/claude-sonnet-5")
				expect(model).toMatchObject({
					status: 200,
					body: {
						id: "claude-sonnet-5",
						usable: false,
						unusable_reason: "model_retired",
						replaced_by: "claude-sonnet-5-5",
						retires_on: "2026-01-01",
					},
				})
				const current = yield* call("GET", "/v1/models/claude-sonnet-5-5")
				expect(current.body).toMatchObject({ usable: true, unusable_reason: null })
				expect(current.text).not.toContain("replaced_by")

				const stays = yield* call("POST", `/v1/sessions/${id}/runtime`, {
					model: "claude-sonnet-5",
				})
				expect(stays).toMatchObject({ status: 400, body: { error: { code: "model_retired" } } })
				const moved = yield* call("POST", `/v1/sessions/${id}/runtime`, {
					model: "claude-sonnet-5-5",
				})
				expect(moved.status).toBe(200)
				expect((yield* call("POST", `/v1/sessions/${id}/events`, message("Again"))).status).toBe(
					200,
				)
				yield* idleAt(id, 2)
				expect(asked).toEqual(["claude-sonnet-5-5"])
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Layer.succeed(ModelRetirements, retirements).pipe(Layer.provideMerge(layer)),
				),
			),
		)
	} finally {
		await closeAll()
	}
}, 30_000)

it("shows the day a model retires ahead of it while the model stays usable, and lists it as retired from that day on", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done.", 1, 1),
		{ env: { CHECKFU_API_KEY: TEST_API_KEY, ANTHROPIC_API_KEY: "sk-anthropic-test" } },
	)
	const retirement = {
		provider: "anthropic",
		model: "claude-sonnet-5",
		replacedBy: "claude-sonnet-5-5",
	} as const
	const read = (retiresOn: string) =>
		Effect.gen(function* () {
			const { fetch } = yield* makeApiHandler
			const call = (method: string, path: string, body?: unknown) =>
				Effect.gen(function* () {
					const res = yield* sendRequest(fetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					})
					return { status: res.status, body: (yield* Effect.promise(() => res.json())) as unknown }
				})
			const listed = (query: string) =>
				call("GET", `/v1/models?search=claude-sonnet-5&limit=100${query}`).pipe(
					Effect.map(({ body }) =>
						(body as { readonly data: ReadonlyArray<{ readonly id: string }> }).data.find(
							({ id }) => id === "claude-sonnet-5",
						),
					),
				)
			return {
				model: (yield* call("GET", "/v1/models/claude-sonnet-5")).body,
				usable: yield* listed(""),
				every: yield* listed("&include_unusable=true"),
				agent: (yield* call("POST", "/v1/agents", { name: "A", model: "claude-sonnet-5" })).status,
			}
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Layer.succeed(ModelRetirements, [{ ...retirement, retiresOn }]).pipe(
					Layer.provideMerge(layer),
				),
			),
		)
	try {
		const ahead = await Effect.runPromise(read("2999-01-01"))
		const announced = {
			id: "claude-sonnet-5",
			usable: true,
			unusable_reason: null,
			replaced_by: "claude-sonnet-5-5",
			retires_on: "2999-01-01",
		}
		expect(ahead).toMatchObject({
			model: announced,
			usable: announced,
			every: announced,
			agent: 201,
		})

		const today = new Date().toISOString().slice(0, 10)
		expect(await Effect.runPromise(read(today))).toMatchObject({
			model: { usable: true, retires_on: today },
			agent: 201,
		})

		const after = await Effect.runPromise(read("2026-01-01"))
		const retired = {
			...announced,
			usable: false,
			unusable_reason: "model_retired",
			retires_on: "2026-01-01",
		}
		expect(after).toMatchObject({ model: retired, every: retired, agent: 400 })
		expect(after.usable).toBeUndefined()
	} finally {
		await closeAll()
	}
}, 30_000)

it.effect("refuses a model only once its last day has ended in every time zone", () =>
	Effect.gen(function* () {
		const at = (time: string) =>
			Effect.andThen(TestClock.setTime(Date.parse(time)), replacementForRetired("claude-sonnet-5"))
		expect(yield* at("2027-01-14T12:00:00Z")).toBeUndefined()
		expect(yield* at("2027-01-15T11:59:59Z")).toBeUndefined()
		expect(yield* at("2027-01-15T12:00:00Z")).toBe("claude-sonnet-5-5")
	}).pipe(
		Effect.provideService(ModelRetirements, [
			{
				provider: "anthropic",
				model: "claude-sonnet-5",
				replacedBy: "claude-sonnet-5-5",
				retiresOn: "2027-01-14",
			},
		]),
	),
)

it("keeps a model of the same name that another provider serves", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done.", 1, 1),
		{
			env: {
				CHECKFU_API_KEY: TEST_API_KEY,
				OPENAI_API_KEY: "sk-openai-test",
				[CUSTOM_PROVIDER_CATALOG_ENV]: JSON.stringify([
					{
						id: "house",
						name: "House",
						format: "openai-completions",
						context_window: 128_000,
						max_tokens: 16_000,
						default_model: "house/gpt-4o",
						models: { "gpt-4o": { context_window: 128_000, max_tokens: 16_000 } },
					},
				]),
			},
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						return { status: res.status, text: yield* Effect.promise(() => res.text()) }
					})
				const house = yield* call("POST", "/v1/agents", { name: "House", model: "house/gpt-4o" })
				expect(house).toMatchObject({ status: 201 })
				const listed = yield* call("GET", `/v1/models/${encodeURIComponent("house/gpt-4o")}`)
				expect(listed).toMatchObject({ status: 200 })
				expect(listed.text).not.toContain("retires_on")
				const own = yield* call("POST", "/v1/agents", { name: "Own", model: "openai/gpt-4o" })
				expect(own).toMatchObject({ status: 400, text: expect.stringContaining("model_retired") })
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Layer.succeed(ModelRetirements, [
						{
							provider: "openai",
							model: "gpt-4o",
							replacedBy: "gpt-6-luna",
							retiresOn: "2026-01-01",
						},
					]).pipe(Layer.provideMerge(layer)),
				),
			),
		)
	} finally {
		await closeAll()
	}
}, 30_000)
