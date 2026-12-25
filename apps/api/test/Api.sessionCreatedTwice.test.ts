import { expect, it } from "@effect/vitest"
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
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(SessionRunner, {
						...real,
						openSession: (input) =>
							Effect.suspend(() => {
								const other = meanwhile
								meanwhile = Effect.void
								return Effect.andThen(other, real.openSession(input))
							}),
					}),
				)
				const services = yield* Effect.context<
					Effect.Services<ReturnType<typeof sendRequest>> | Effect.Services<typeof fetch>
				>()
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
					).pipe(Effect.provideContext(services))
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
					settled: (session) =>
						waitForSession(
							fetch,
							session,
							({ status, turn }) => status === "idle" && turn === 1,
						).pipe(Effect.provideContext(services)),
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
