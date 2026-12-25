import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { describe, expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { makeSessionObjectController } from "../src/Session/Session.do.ts"
import type { SessionObjectController } from "../src/Session/Session.do.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Answer {
	readonly status: number
	readonly body: {
		readonly id: string
		readonly title: string
		readonly data: ReadonlyArray<{ readonly id: string }>
	}
}

type Payload = Parameters<typeof sendRequest>[1]["body"]

// The session objects of one deployment: their files outlive a restart, their controllers do not.
const makeObjects = () => {
	const files = new Map<string, ReturnType<typeof makeTestDoSql>>()
	const controllers = new Map<string, SessionObjectController>()
	const forSession = (id: string) => {
		const running = controllers.get(id)
		if (running !== undefined) {
			return running
		}
		const file = files.get(id) ?? makeTestDoSql()
		files.set(id, file)
		const controller = makeSessionObjectController({
			sql: file.sql,
			alarmPlatform: { setAlarm: () => {}, deleteAlarm: () => {} },
		})
		void controller.resume(Date.now())
		controllers.set(id, controller)
		return controller
	}
	return { forSession, restart: () => controllers.clear() }
}

it("starts on storage that nothing was ever written to", async () => {
	const { sql } = makeTestDoSql()
	let alarm: number | null = null
	const object = makeSessionObjectController({
		sql,
		alarmPlatform: {
			getAlarm: () => alarm,
			setAlarm: (at) => {
				alarm = at
			},
		},
	})
	await object.resume(1000)
	expect(alarm).toBeNull()
})

describe.each(["init", "beginPublish"] as const)("a session cut at %s", (step) => {
	it.each(["restarts", "fails"] as const)(
		"is opened again by a retry when its object %s",
		{ timeout: 30_000 },
		async (how) => {
			const objects = makeObjects()
			let armed = true
			const cut = Promise.withResolvers<string>()
			const { layer, closeAll } = makePiDurableTestLayer(
				async (model) => makeAssistantReply(model, null, "Done", 1, 1),
				{
					wrapSessionClient: () => ({
						forSession: (id) => {
							const object = objects.forSession(id)
							return {
								...object,
								[step]: (...args: Parameters<typeof object.init>) =>
									Effect.suspend((): Effect.Effect<unknown> => {
										if (!armed) {
											return step === "init" ? object.init(...args) : object.beginPublish()
										}
										armed = false
										const withoutDetails = (): Effect.Effect<unknown> => {
											const { details: _details, ...input } = args[0]
											return object.init(input)
										}
										// v0.0.9 wrote a session before its details, so a cut could leave one without them.
										return Effect.andThen(
											step === "init" ? withoutDetails() : Effect.void,
											Effect.suspend(() => {
												cut.resolve(id)
												return how === "restarts"
													? Effect.never
													: Effect.die(new Error("The object is overloaded."))
											}),
										)
									}),
							}
						},
					}),
				},
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch } = yield* makeApiHandler
						const send = (
							method: string,
							path: string,
							body?: Payload,
							headers: Readonly<Record<string, string>> = {},
						): Effect.Effect<Answer> =>
							Effect.gen(function* () {
								const response = yield* sendRequest(fetch, {
									method,
									path,
									headers: { ...AUTH_HEADERS, ...headers },
									...(body === undefined ? {} : { body }),
								})
								return {
									status: response.status,
									body: (yield* Effect.promise(() => response.json())) as Answer["body"],
								}
							})
						const agent = yield* send("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })
						const environment = yield* send("POST", "/v1/environments", { name: "E" })
						const create = send(
							"POST",
							"/v1/sessions",
							{ agent: agent.body.id, environment_id: environment.body.id, title: "Mine" },
							{ "idempotency-key": "one" },
						)
						const first = yield* Effect.forkScoped(create)
						const id = yield* Effect.promise(() => cut.promise)
						if (how === "restarts") {
							objects.restart()
						} else {
							expect((yield* Fiber.join(first)).status).toBe(500)
						}
						expect((yield* send("GET", `/v1/sessions/${id}`)).status).toBe(404)

						const retry = yield* create
						expect([retry.status, retry.body.id, retry.body.title]).toEqual([201, id, "Mine"])
						// past every hold a request can have on the creation job
						const later = (yield* Clock.currentTimeMillis) + 600_000
						yield* Effect.promise(() => objects.forSession(id).fireAlarm(later))
						const kept = yield* send("GET", `/v1/sessions/${id}`)
						expect([kept.status, kept.body.title]).toEqual([200, "Mine"])
						const listed = yield* send("GET", "/v1/sessions")
						expect(listed.body.data.map((session) => session.id)).toEqual([id])
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
	)
})
