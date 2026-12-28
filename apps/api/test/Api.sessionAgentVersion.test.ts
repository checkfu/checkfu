import { SessionId } from "@checkfu/domain/Session"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import { decodeSessionExtendedContext } from "../src/Session/SessionSnapshotCodec.ts"
import type { SessionExtendedContext } from "../src/Session/SessionSnapshotCodec.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Named {
	readonly id: string
}
interface Session extends Named {
	readonly agent: { readonly id: string; readonly version: number }
}
interface SessionEvent {
	readonly type: string
}
interface Page<A> {
	readonly data: ReadonlyArray<A>
}

const withApi = async (
	run: (api: {
		readonly fetch: Parameters<typeof sendRequest>[0]
		readonly call: <A>(
			method: "GET" | "POST",
			path: string,
			body?: unknown,
		) => Effect.Effect<
			{ readonly status: number; readonly body: A },
			never,
			Effect.Services<ReturnType<typeof sendRequest>>
		>
		/** Writes what only Checkfu writes to a session. */
		readonly details: (
			id: string,
			patch: { readonly metadata_json?: string; readonly system_context_json?: string },
		) => Effect.Effect<void>
		/** What the session's object keeps for its turns. */
		readonly context: (id: string) => Effect.Effect<SessionExtendedContext>
		/** Runs once between what the next change of a session read and its write. */
		readonly beforeNextWrite: (effect: Effect.Effect<void>) => void
		/** The conversation each model call read, as JSON. */
		readonly conversations: ReadonlyArray<string>
	}) => Effect.Effect<void, never, Effect.Services<ReturnType<typeof sendRequest>>>,
) => {
	const conversations: Array<string> = []
	let between: Effect.Effect<void> | undefined
	const held = <A>(write: Effect.Effect<A>): Effect.Effect<A> =>
		Effect.suspend(() => {
			const first = between
			between = undefined
			return first === undefined ? write : Effect.andThen(first, write)
		})
	const { layer, closeAll, sessionClient } = makePiDurableTestLayer(
		async (model, context) => {
			conversations.push(JSON.stringify(context.messages))
			return makeAssistantReply(model, null, "ok", 1, 1)
		},
		{
			wrapSessionClient: (client) => ({
				forSession: (id) => {
					const stub = client.forSession(id)
					return {
						...stub,
						patchDetails: (patch) => held(stub.patchDetails(patch)),
						patchSettings: (patch, context) => held(stub.patchSettings(patch, context)),
						moveAgentVersion: (move) => held(stub.moveAgentVersion(move)),
					}
				},
			}),
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				yield* run({
					fetch,
					conversations,
					beforeNextWrite: (effect) => {
						between = effect
					},
					context: (id) =>
						Effect.map(
							sessionClient.service.forSession(SessionId.make(id)).getDetails(),
							(details) => decodeSessionExtendedContext(details.system_context_json),
						),
					details: (id, patch) =>
						sessionClient.service.forSession(SessionId.make(id)).patchDetails(patch),
					call: <A>(method: "GET" | "POST", path: string, body?: unknown) =>
						Effect.flatMap(
							sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							}),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									body: (await response.json()) as A,
								})),
						),
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

describe("Moving a session to another agent version", () => {
	it("keeps what a turn or a waiting message stored while the session was being changed", async () => {
		await withApi(({ fetch, call, context, details, beforeNextWrite, conversations }) =>
			Effect.gen(function* () {
				const services = yield* Effect.context<Effect.Services<ReturnType<typeof sendRequest>>>()
				const agent = yield* call<Named>("POST", "/v1/agents", {
					name: "Helper",
					model: "gpt-4o-mini",
				})
				yield* call("POST", `/v1/agents/${agent.body.id}`, { system: "Answer in German." })
				const environment = yield* call<Named>("POST", "/v1/environments", { name: "Env" })
				const opened = yield* call<Session>("POST", "/v1/sessions", {
					agent: { type: "agent", id: agent.body.id, version: 1 },
					environment_id: environment.body.id,
				})
				const id = opened.body.id
				const path = `/v1/sessions/${id}`
				yield* sendAndSettle(fetch, id, ["The river is the Tay"], 1)

				for (const { change, said, turn } of [
					{ change: { title: "Rivers" }, said: "The hill is Schiehallion", turn: 2 },
					{ change: { agent_version: 2 }, said: "The loch is Rannoch", turn: 4 },
				]) {
					beforeNextWrite(
						sendAndSettle(fetch, id, [said], turn).pipe(Effect.provideContext(services)),
					)
					expect((yield* call("POST", path, change)).status).toBe(200)
					expect((yield* context(id)).last_context_turn).toBe(turn)
					yield* sendAndSettle(fetch, id, ["What did I say?"], turn + 1)
					expect(conversations.at(-1)).toContain(said)
				}

				const kept = yield* context(id)
				beforeNextWrite(
					details(id, {
						system_context_json: JSON.stringify({ ...kept, run_spend_limits: { "6": 500 } }),
					}),
				)
				expect((yield* call("POST", path, { model_spend_limit_micro_usd: 9_000_000 })).status).toBe(
					200,
				)
				expect(yield* context(id)).toMatchObject({
					run_spend_limits: { "6": 500 },
					model_spend_limit_micro_usd: 9_000_000,
				})
				expect((yield* call("POST", path, { model_spend_limit_micro_usd: null })).status).toBe(200)
				const cleared = yield* context(id)
				expect(cleared).toMatchObject({ run_spend_limits: { "6": 500 } })
				expect(cleared).not.toHaveProperty("model_spend_limit_micro_usd")
			}),
		)
	}, 30_000)

	it("answers two requests for the same move alike, keeps what each one changes, and moves the session once", async () => {
		await withApi(({ call, beforeNextWrite }) =>
			Effect.gen(function* () {
				const services = yield* Effect.context<Effect.Services<ReturnType<typeof sendRequest>>>()
				const agent = yield* call<Named>("POST", "/v1/agents", {
					name: "Helper",
					model: "gpt-4o-mini",
				})
				yield* call("POST", `/v1/agents/${agent.body.id}`, { system: "Answer in German." })
				yield* call("POST", `/v1/agents/${agent.body.id}`, { system: "Answer in Gaelic." })
				const environment = yield* call<Named>("POST", "/v1/environments", { name: "Env" })
				const opened = yield* call<Session>("POST", "/v1/sessions", {
					agent: { type: "agent", id: agent.body.id, version: 1 },
					environment_id: environment.body.id,
				})
				const path = `/v1/sessions/${opened.body.id}`
				const first = (change: unknown) =>
					beforeNextWrite(
						Effect.asVoid(call("POST", path, change)).pipe(Effect.provideContext(services)),
					)

				first({ agent_version: 2, metadata: { ticket: "7" } })
				const second = yield* call<Session>("POST", path, { agent_version: 2, title: "Moved" })
				expect(second).toMatchObject({
					status: 200,
					body: { title: "Moved", metadata: { ticket: "7" }, agent: { version: 2 } },
				})
				expect(second.body).not.toHaveProperty("removed_resources")
				const log = yield* call<Page<SessionEvent>>("GET", `${path}/events?limit=100`)
				expect(log.body.data.filter(({ type }) => type === "session.agent_updated")).toHaveLength(1)

				first({ agent_version: 3 })
				const other = yield* call("POST", path, { agent_version: 1, title: "Lost" })
				expect(other.status).toBe(409)
				expect((yield* call<Session>("GET", path)).body).toMatchObject({
					title: "Moved",
					agent: { version: 3 },
				})
			}),
		)
	}, 30_000)

	it("keeps the version of a session that an eval run, an Automation run or a parent session started, and moves its fork", async () => {
		await withApi(({ call, details }) =>
			Effect.gen(function* () {
				const agent = yield* call<Named>("POST", "/v1/agents", {
					name: "Helper",
					model: "gpt-4o-mini",
				})
				const environment = yield* call<Named>("POST", "/v1/environments", { name: "Env" })
				yield* call("POST", `/v1/agents/${agent.body.id}`, { system: "Answer in German." })
				const open = (metadata: Readonly<Record<string, string>> = {}) =>
					Effect.map(
						call<Session>("POST", "/v1/sessions", {
							agent: { type: "agent", id: agent.body.id, version: 1 },
							environment_id: environment.body.id,
							metadata,
						}),
						({ body }) => body.id,
					)
				const move = (id: string) =>
					call<Session & { readonly error?: { readonly message: string } }>(
						"POST",
						`/v1/sessions/${id}`,
						{ agent_version: 2 },
					)

				const set = yield* call<Named>("POST", "/v1/eval_sets", {
					name: "One",
					cases: [{ id: "one", input: "Hello", expected: "ok" }],
					graders: [{ type: "exact_match" }],
				})
				const run = yield* call<
					Named & { readonly results: ReadonlyArray<{ readonly session_id: string | null }> }
				>("POST", "/v1/eval_runs", {
					eval_set_id: set.body.id,
					agent_id: agent.body.id,
					agent_version: 1,
				})
				const ofEval = run.body.results[0]?.session_id ?? ""
				const settled = yield* call<{ readonly status: string }>(
					"GET",
					`/v1/eval_runs/${run.body.id}`,
				).pipe(
					Effect.repeat({
						until: ({ body }) => body.status === "completed",
						schedule: Schedule.spaced("25 millis"),
						times: 200,
					}),
				)
				expect(settled.body.status).toBe("completed")

				const parent = yield* open()
				const ofParent = yield* open()
				yield* details(ofParent, {
					metadata_json: JSON.stringify({ parent_session_id: parent }),
				})
				const ofAutomation = yield* open()
				yield* details(ofAutomation, {
					system_context_json: JSON.stringify({
						automation_run: { automation_id: "auto_owner", run_id: "arun_owner", node: "review" },
					}),
				})

				for (const [id, owner] of [
					[ofEval, `eval run ${run.body.id}`],
					[ofParent, `parent session ${parent}`],
					[ofAutomation, "Automation run arun_owner"],
				] as const) {
					const refused = yield* move(id)
					expect(refused.status).toBe(409)
					expect(refused.body.error?.message).toContain(`belongs to ${owner}`)
					expect((yield* call<Session>("GET", `/v1/sessions/${id}`)).body.agent.version).toBe(1)
					const fork = yield* call<Session>("POST", `/v1/sessions/${id}/fork`, {})
					expect(yield* move(fork.body.id)).toMatchObject({
						status: 200,
						body: { agent: { version: 2 } },
					})
				}
				expect((yield* move(yield* open({ eval_run_id: run.body.id }))).status).toBe(200)
			}),
		)
	}, 30_000)
})
