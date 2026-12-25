import { expect, it } from "@effect/vitest"
import { SessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

interface Session {
	readonly id: string
	readonly title: string | null
	readonly turn: number
	readonly vault_ids?: ReadonlyArray<string>
	readonly metadata: Readonly<Record<string, string>>
	readonly model_spend_limit_micro_usd?: number | null
	readonly agent: { readonly id: string; readonly version: number }
	readonly environment_id: string
}
interface Reply<A> {
	readonly status: number
	readonly body: A
}

/** Runs `body` with a `race` that lets one request open the session after another found none and before it opens it. */
const withRace = async (
	body: (world: {
		readonly call: <A>(
			method: string,
			path: string,
			body?: unknown,
			headers?: Readonly<Record<string, string>>,
		) => Effect.Effect<Reply<A>>
		readonly race: <A, B>(
			first: Effect.Effect<A>,
			late: Effect.Effect<B>,
		) => Effect.Effect<readonly [A, B]>
		/** Runs `other` once, after `create` has opened or found its session and before it sends its first message. */
		readonly beforeSending: <A>(
			create: Effect.Effect<A>,
			other: Effect.Effect<unknown>,
		) => Effect.Effect<A>
		/** Sends first messages as v0.0.9 did, with IDs that only count them. */
		readonly sendAsBefore: (
			session: string,
			messages: ReadonlyArray<{ readonly text: string; readonly actor?: string }>,
		) => Effect.Effect<unknown>
		/** The texts of the session's messages, once it is idle after `turns` turns. */
		readonly said: (id: string, turns: number) => Effect.Effect<ReadonlyArray<string>>
		readonly settled: (id: string) => Effect.Effect<unknown>
		readonly source: Session
	}) => Effect.Effect<void>,
) => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Ready", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const real = yield* SessionRunner
				let meanwhile: Effect.Effect<void> = Effect.void
				let first: Effect.Effect<unknown> = Effect.void
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(SessionRunner, {
						...real,
						openSession: (input) =>
							Effect.suspend(() => {
								const other = meanwhile
								meanwhile = Effect.void
								return Effect.andThen(other, real.openSession(input))
							}),
						sendInitialMessages: (input) =>
							Effect.suspend(() => {
								const other = first
								first = Effect.void
								return Effect.andThen(other, real.sendInitialMessages(input))
							}),
					}),
				)
				const call = <A>(
					method: string,
					path: string,
					payload?: unknown,
					headers: Readonly<Record<string, string>> = {},
				) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: { ...AUTH_HEADERS, ...headers },
							...(payload === undefined ? {} : { body: payload }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				const { id } = yield* createIdleSession(fetch)
				yield* body({
					call,
					race: (first, late) =>
						Effect.gen(function* () {
							const opened: Array<Effect.Success<typeof first>> = []
							meanwhile = Effect.map(first, (reply) => {
								opened.push(reply)
							})
							const second = yield* late
							const [reply] = opened
							if (reply === undefined) {
								return yield* Effect.die(new Error("The late request opened no session."))
							}
							return [reply, second] as const
						}),
					beforeSending: (create, other) =>
						Effect.suspend(() => {
							first = other
							return create
						}),
					sendAsBefore: (session, messages) =>
						real.sendInitialMessages({
							session_id: SessionId.make(session),
							workspace_id: DEFAULT_WORKSPACE_ID,
							messages: messages.map((message) => ({
								...message,
								blocks: [{ type: "text", text: message.text }],
							})),
						}),
					said: (session, turns) =>
						Effect.gen(function* () {
							yield* waitForSession(
								fetch,
								session,
								({ status, turn }) => status === "idle" && turn === turns,
							)
							const { body: log } = yield* call<{
								readonly data: ReadonlyArray<{
									readonly type: string
									readonly content?: ReadonlyArray<{
										readonly type: string
										readonly text?: string
									}>
								}>
							}>("GET", `/v1/sessions/${session}/events?limit=100`)
							return log.data
								.filter(({ type }) => type === "user.message")
								.map(({ content }) =>
									(content ?? []).map(({ type, text }) => text ?? type).join(" + "),
								)
						}),
					settled: (session) =>
						waitForSession(fetch, session, ({ status, turn }) => status === "idle" && turn === 1),
					source: (yield* call<Session>("GET", `/v1/sessions/${id}`)).body,
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

const says = (text: string) => [{ type: "user.message", content: [{ type: "text", text }] }]

it(
	"keeps the settings of the request that opened a session when two create it with one key at once",
	{ timeout: 30_000 },
	() =>
		withRace(({ call, race, settled, source }) =>
			Effect.gen(function* () {
				const vault = (display_name: string) =>
					Effect.map(
						call<{ readonly id: string }>("POST", "/v1/vaults", { display_name }),
						(made) => {
							expect(made.status).toBe(201)
							return made.body.id
						},
					)
				const [alice, bob] = [yield* vault("Alice"), yield* vault("Bob")]
				const create = (body: {
					readonly title: string
					readonly vault_ids: ReadonlyArray<string>
					readonly metadata: Readonly<Record<string, string>>
					readonly model_spend_limit_micro_usd: number
					readonly initial_events?: ReturnType<typeof says>
				}) =>
					call<Session>("POST", "/v1/sessions", {
						agent: source.agent.id,
						environment_id: source.environment_id,
						key: "desk",
						...body,
					})
				const [first, late] = yield* race(
					create({
						title: "Alice's",
						vault_ids: [alice],
						metadata: { owner: "alice" },
						model_spend_limit_micro_usd: 1_000_000,
					}),
					create({
						title: "Bob's",
						vault_ids: [bob],
						metadata: { owner: "bob" },
						model_spend_limit_micro_usd: 9_000_000,
						initial_events: says("Hello"),
					}),
				)
				expect([first.status, late.status]).toEqual([201, 201])
				expect(late.body.id).toBe(first.body.id)
				const kept = {
					title: "Alice's",
					vault_ids: [alice],
					metadata: { owner: "alice" },
				}
				expect(first.body).toMatchObject(kept)
				expect(late.body).toMatchObject(kept)
				yield* settled(first.body.id)
				const { body: now } = yield* call<Session>("GET", `/v1/sessions/${first.body.id}`)
				expect(now).toMatchObject({ ...kept, turn: 1 })
				expect(now.model_spend_limit_micro_usd).toBe(first.body.model_spend_limit_micro_usd)
			}),
		),
)

it(
	"refuses the create that asked to fail when another opened the key's session at the same time",
	{ timeout: 30_000 },
	() =>
		withRace(({ call, race, source }) =>
			Effect.gen(function* () {
				const create = (title: string) =>
					call<Session>("POST", "/v1/sessions", {
						agent: source.agent.id,
						environment_id: source.environment_id,
						key: "desk",
						if_exists: "fail",
						title,
					})
				const [first, late] = yield* race(create("First"), create("Second"))
				expect([first.status, late.status]).toEqual([201, 409])
				const { body } = yield* call<Session>("GET", `/v1/sessions/${first.body.id}`)
				expect(body.title).toBe("First")
			}),
		),
)

it(
	"answers a repeated Idempotency-Key with the agent version the session opened with",
	{ timeout: 30_000 },
	() =>
		withRace(({ call, race, source }) =>
			Effect.gen(function* () {
				const create = (title: string) =>
					call<Session>(
						"POST",
						"/v1/sessions",
						{ agent: source.agent.id, environment_id: source.environment_id, title },
						{ "idempotency-key": "create-once" },
					)
				const [first, late] = yield* race(
					Effect.andThen(
						call("POST", `/v1/agents/${source.agent.id}`, { name: "Second version" }),
						create("Once"),
					),
					create("Once"),
				)
				expect([first.status, late.status]).toEqual([201, 201])
				expect(first.body.agent.version).toBe(2)
				expect(late.body).toEqual(first.body)
				expect((yield* create("Once")).body).toEqual(first.body)
				expect((yield* create("Other")).status).toBe(409)
			}),
		),
)

const image = (data: string) => ({
	type: "image",
	source: { type: "base64", media_type: "image/png", data },
})
const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const OTHER_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

it(
	"keeps the first message of the request that opened a session, whichever of two is sent first",
	{ timeout: 60_000 },
	() =>
		withRace(({ call, beforeSending, said, source }) =>
			Effect.gen(function* () {
				const create = (key: string, text: string, actor?: string, picture?: string) =>
					call<Session>("POST", "/v1/sessions", {
						agent: source.agent.id,
						environment_id: source.environment_id,
						key,
						initial_events: [
							{
								type: "user.message",
								...(actor === undefined ? {} : { actor }),
								content: [
									{ type: "text", text },
									...(picture === undefined ? [] : [image(picture)]),
								],
							},
						],
					})
				const opener = yield* beforeSending(
					create("late-first", "Mine"),
					create("late-first", "Yours"),
				)
				expect(opener.status).toBe(201)
				expect(yield* said(opener.body.id, 2)).toEqual(["Yours", "Mine"])

				const same = yield* beforeSending(
					create("two-people", "Hello", "alice"),
					create("two-people", "Hello", "bob"),
				)
				expect(yield* said(same.body.id, 2)).toEqual(["Hello", "Hello"])

				const pictured = yield* beforeSending(
					create("pictures", "Look", undefined, PNG),
					create("pictures", "Look", undefined, OTHER_PNG),
				)
				expect(pictured.status).toBe(201)
				expect(yield* said(pictured.body.id, 2)).toEqual(["Look + image", "Look + image"])

				const made = yield* call<Session>("POST", "/v1/sessions", {
					agent: source.agent.id,
					environment_id: source.environment_id,
					key: "opened-first",
				})
				const late = yield* beforeSending(
					create("opened-first", "Second"),
					create("opened-first", "First"),
				)
				expect([late.status, late.body.id]).toEqual([201, made.body.id])
				expect(yield* said(made.body.id, 2)).toEqual(["First", "Second"])
				const after = yield* create("opened-first", "Third")
				expect([after.status, after.body.turn]).toEqual([201, 2])
				expect(yield* said(made.body.id, 2)).toEqual(["First", "Second"])
			}),
		),
)

it(
	"sends the first message of a repeated create once, also when v0.0.9 sent it",
	{ timeout: 60_000 },
	() =>
		withRace(({ call, beforeSending, said, sendAsBefore, source }) =>
			Effect.gen(function* () {
				const create = (key: string, headers?: Readonly<Record<string, string>>) =>
					call<Session>(
						"POST",
						"/v1/sessions",
						{
							agent: source.agent.id,
							environment_id: source.environment_id,
							...(headers === undefined ? { key } : {}),
							initial_events: [...says("One"), ...says("Two")],
						},
						headers,
					)
				const repeated = yield* beforeSending(create("again"), create("again"))
				expect((yield* create("again")).body.id).toBe(repeated.body.id)
				expect(yield* said(repeated.body.id, 1)).toEqual(["One", "Two"])

				const header = { "idempotency-key": "again" }
				const once = yield* beforeSending(create("", header), create("", header))
				expect((yield* create("", header)).body).toEqual(once.body)
				expect(yield* said(once.body.id, 1)).toEqual(["One", "Two"])

				for (const [key, before, log] of [
					["same", ["One", "Two"], ["One", "Two"]],
					["other", ["One", "Three"], ["One", "Three", "One", "Two"]],
				] as const) {
					const { body } = yield* call<Session>("POST", "/v1/sessions", {
						agent: source.agent.id,
						environment_id: source.environment_id,
						key,
					})
					const answer = yield* beforeSending(
						create(key),
						sendAsBefore(
							body.id,
							before.map((text) => ({ text })),
						),
					)
					expect(answer.status).toBe(201)
					yield* Effect.sleep("300 millis")
					const { body: now } = yield* call<Session>("GET", `/v1/sessions/${body.id}`)
					expect(yield* said(body.id, now.turn)).toEqual(log)
				}
			}),
		),
)
