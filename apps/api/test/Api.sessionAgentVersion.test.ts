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
	readonly resources: ReadonlyArray<{
		readonly id: string
		readonly memory_store_id?: string
		readonly access?: string
	}>
	readonly removed_resources?: ReadonlyArray<unknown>
}
interface SessionEvent extends Named {
	readonly seq: number
	readonly type: string
	readonly from_version?: number
	readonly to_version?: number
	readonly removed_resources?: ReadonlyArray<unknown>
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
		/** The newest instructions each model call read. */
		readonly systems: ReadonlyArray<string>
		/** The conversation each model call read, as JSON. */
		readonly conversations: ReadonlyArray<string>
	}) => Effect.Effect<void, never, Effect.Services<ReturnType<typeof sendRequest>>>,
) => {
	const systems: Array<string> = []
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
			systems.push(
				context.messages
					.flatMap((message) =>
						message.role === "system" ? (message.sections?.instructions ?? []) : [],
					)
					.at(-1) ?? "",
			)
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
					systems,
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
	it("runs the next turn on the new version, tells the log once, and forks and replays an earlier turn on the old one", async () => {
		await withApi(({ fetch, call, systems }) =>
			Effect.gen(function* () {
				const agent = yield* call<Named>("POST", "/v1/agents", {
					name: "Helper",
					model: "gpt-4o-mini",
					system: "Answer in French.",
				})
				const environment = yield* call<Named>("POST", "/v1/environments", { name: "Env" })
				const opened = yield* call<Session>("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: environment.body.id,
				})
				const path = `/v1/sessions/${opened.body.id}`
				yield* sendAndSettle(fetch, opened.body.id, ["First"], 1)
				expect(systems.at(-1)).toContain("Answer in French.")

				const missing = yield* call(`POST`, path, { agent_version: 2 })
				expect(missing.status).toBe(404)
				yield* call("POST", `/v1/agents/${agent.body.id}`, { system: "Answer in German." })
				expect((yield* call<Session>("GET", path)).body.agent.version).toBe(1)

				const moved = yield* call<Session>("POST", path, { agent_version: 2, title: "Moved" })
				expect(moved).toMatchObject({
					status: 200,
					body: {
						title: "Moved",
						agent: { id: agent.body.id, version: 2 },
						removed_resources: [],
					},
				})
				const again = yield* call<Session>("POST", path, { agent_version: 2 })
				expect(again).toMatchObject({ status: 200, body: { agent: { version: 2 } } })
				expect(again.body).not.toHaveProperty("removed_resources")
				yield* sendAndSettle(fetch, opened.body.id, ["Second"], 2)
				expect(systems.at(-1)).toContain("Answer in German.")
				expect(systems.at(-1)).not.toContain("Answer in French.")

				const events = (yield* call<Page<SessionEvent>>("GET", `${path}/events?limit=100`)).body
					.data
				const moves = events.filter((event) => event.type === "session.agent_updated")
				expect(moves).toEqual([expect.objectContaining({ from_version: 1, to_version: 2 })])
				const listed = (version: number) =>
					Effect.map(
						call<Page<Named>>(
							"GET",
							`/v1/sessions?agent_id=${agent.body.id}&agent_version=${version}`,
						),
						({ body }) => body.data.map(({ id }) => id),
					)
				expect(yield* listed(2)).toEqual([opened.body.id])
				expect(yield* listed(1)).toEqual([])

				const early = yield* call<Session>("POST", `${path}/fork`, {
					at_seq: (moves[0]?.seq ?? 0) - 1,
				})
				expect(early).toMatchObject({ status: 201, body: { agent: { version: 1 } } })
				const late = yield* call<Session>("POST", `${path}/fork`, {})
				expect(late).toMatchObject({ status: 201, body: { agent: { version: 2 } } })
				const replay = yield* call<Session>("POST", `${path}/replay`, { turn: 1 })
				expect(replay.body.agent.version).toBe(1)

				const back = yield* call<Session>("POST", path, { agent_version: 1 })
				expect(back).toMatchObject({ status: 200, body: { agent: { version: 1 } } })
				const audit = yield* call<Page<{ readonly action: string; readonly resource_id: string }>>(
					"GET",
					"/v1/audit",
				)
				expect(
					audit.body.data.filter(
						(record) =>
							record.action === "session.agent_updated" && record.resource_id === opened.body.id,
					),
				).toHaveLength(2)
			}),
		)
	}, 30_000)

	it("swaps the memory stores its agent brings, keeps the session's own, and leaves every memory as it was", async () => {
		await withApi(({ call }) =>
			Effect.gen(function* () {
				const store = (name: string) =>
					Effect.map(call<Named>("POST", "/v1/memory_stores", { name }), ({ body }) => body.id)
				const [before, shared, after, own] = [
					yield* store("Before"),
					yield* store("Shared"),
					yield* store("After"),
					yield* store("Own"),
				]
				const memories = `/v1/memory_stores/${before}/memories`
				yield* call("POST", memories, { path: "/plan.md", content: "Ship on Friday." })
				const stores = (...ids: ReadonlyArray<string>) =>
					ids.map((memory_store_id) => ({ type: "memory_store", memory_store_id }))
				const agent = yield* call<Named>("POST", "/v1/agents", {
					name: "Helper",
					model: "gpt-4o-mini",
					memory_stores: stores(before, shared),
				})
				const environment = yield* call<Named>("POST", "/v1/environments", { name: "Env" })
				const opened = yield* call<Session>("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: environment.body.id,
					resources: stores(own),
				})
				const path = `/v1/sessions/${opened.body.id}`
				const mounted = ({ resources }: Session) =>
					new Map(resources.map((resource) => [resource.memory_store_id, resource.id]))
				const first = mounted(opened.body)
				expect(new Set(first.keys())).toEqual(new Set([before, shared, own]))

				yield* call("POST", `/v1/agents/${agent.body.id}`, {
					memory_stores: stores(shared, after),
				})
				const moved = yield* call<Session>("POST", path, { agent_version: 2 })
				expect(moved.status).toBe(200)
				const removed = [
					{
						type: "memory_store",
						id: first.get(before),
						memory_store_id: before,
						access: "read_write",
						name: "Before",
					},
				]
				expect(moved.body.removed_resources).toEqual(removed)
				const log = yield* call<Page<SessionEvent>>("GET", `${path}/events?limit=100`)
				expect(
					log.body.data.find(({ type }) => type === "session.agent_updated")?.removed_resources,
				).toEqual(removed)
				const using = (id: string) =>
					Effect.map(call<Page<Named>>("GET", `/v1/sessions?memory_store_id=${id}`), ({ body }) =>
						body.data.map((session) => session.id),
					)
				expect(yield* using(before)).toEqual([])
				for (const id of [shared, after, own]) {
					expect(yield* using(id)).toEqual([opened.body.id])
				}
				const second = mounted(moved.body)
				expect(new Set(second.keys())).toEqual(new Set([shared, after, own]))
				expect(second.get(own)).toBe(first.get(own))
				expect(second.get(shared)).toBe(first.get(shared))
				expect((yield* call<Page<{ readonly path: string }>>("GET", memories)).body.data).toEqual([
					expect.objectContaining({ path: "/plan.md" }),
				])

				yield* call("POST", `/v1/memory_stores/${before}/archive`)
				const refused = yield* call("POST", path, { agent_version: 1 })
				expect(refused.status).toBe(409)
				expect(mounted((yield* call<Session>("GET", path)).body)).toEqual(second)
			}),
		)
	}, 30_000)

	it("names the session's own memory store when it leaves because the old Agent version lists the same one", async () => {
		await withApi(({ call }) =>
			Effect.gen(function* () {
				const store = yield* call<Named>("POST", "/v1/memory_stores", { name: "Both" })
				const both = { type: "memory_store", memory_store_id: store.body.id, access: "read_only" }
				const agent = yield* call<Named>("POST", "/v1/agents", {
					name: "Helper",
					model: "gpt-4o-mini",
					memory_stores: [both],
				})
				const environment = yield* call<Named>("POST", "/v1/environments", { name: "Env" })
				yield* call("POST", `/v1/agents/${agent.body.id}`, { memory_stores: [] })
				const open = (access: string) =>
					call<Session>("POST", "/v1/sessions", {
						agent: { type: "agent", id: agent.body.id, version: 1 },
						environment_id: environment.body.id,
						resources: [{ ...both, access }],
					})
				const same = yield* open("read_only")
				const other = yield* open("read_write")

				const moved = yield* call<Session>("POST", `/v1/sessions/${same.body.id}`, {
					agent_version: 2,
				})
				expect(moved).toMatchObject({
					status: 200,
					body: {
						resources: [],
						removed_resources: [{ memory_store_id: store.body.id, access: "read_only" }],
					},
				})
				const back = yield* call<Session>("POST", `/v1/sessions/${same.body.id}`, {
					agent_version: 1,
				})
				expect(back.body.resources).toMatchObject([
					{ memory_store_id: store.body.id, access: "read_only" },
				])

				const kept = yield* call<Session>("POST", `/v1/sessions/${other.body.id}`, {
					agent_version: 2,
				})
				expect(kept).toMatchObject({
					status: 200,
					body: {
						resources: [{ memory_store_id: store.body.id, access: "read_write" }],
						removed_resources: [],
					},
				})
			}),
		)
	}, 30_000)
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
