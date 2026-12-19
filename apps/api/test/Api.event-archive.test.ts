import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { ARCHIVED_PAYLOAD_JSON } from "../src/Session/SessionStore.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const idOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id
const settingOf = (body: unknown) =>
	Schema.decodeUnknownSync(
		Schema.Struct({ event_archive_after_turns: Schema.NullOr(Schema.Finite) }),
	)(body).event_archive_after_turns
const EventPage = Schema.Struct({
	data: Schema.Array(Schema.Struct({ type: Schema.String })),
})
const decodeStatus = Schema.decodeUnknownSync(
	Schema.Struct({ status: Schema.String, turn: Schema.Finite }),
)
const message = (text: string) => ({ type: "user.message", content: [{ type: "text", text }] })

for (const target of ["named", "default"] as const) {
	it(
		`moves the thinking of turns older than the ${target} workspace keeps to the archive and still lists every event`,
		{ timeout: 60_000 },
		async () => {
			let replies = 0
			const hosted = makePiDurableTestLayer(async (model) => {
				replies += 1
				return makeAssistantReply(model, `pondering ${replies} ${"z".repeat(4000)}`, "ok", 1, 1)
			})
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const call = (method: string, path: string, payload?: unknown, workspace?: string) =>
							Effect.gen(function* () {
								const res = yield* sendRequest(apiFetch, {
									method,
									path,
									...(payload === undefined ? {} : { body: payload }),
									headers: {
										...AUTH_HEADERS,
										...(workspace === undefined ? {} : { [WORKSPACE_HEADER]: workspace }),
									},
								})
								return { status: res.status, body: yield* Effect.promise(() => res.json()) }
							})
						const workspace =
							target === "default"
								? DEFAULT_WORKSPACE_ID
								: idOf((yield* call("POST", "/v1/workspaces", { name: "Long" })).body)
						const path = `/v1/workspaces/${workspace}`
						expect(settingOf((yield* call("GET", path)).body)).toBeNull()
						expect((yield* call("POST", path, { event_archive_after_turns: 0 })).status).toBe(400)
						expect(
							settingOf((yield* call("POST", path, { event_archive_after_turns: 2 })).body),
						).toBe(2)

						const post = (to: string, payload: unknown) => call("POST", to, payload, workspace)
						const agent = idOf(
							(yield* post("/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
						)
						const environment_id = idOf((yield* post("/v1/environments", { name: "E" })).body)
						const session = idOf((yield* post("/v1/sessions", { agent, environment_id })).body)
						for (let turn = 1; turn <= 5; turn += 1) {
							expect(
								(yield* post(`/v1/sessions/${session}/events`, {
									events: [message(`ask ${turn}`)],
								})).status,
							).toBeLessThan(300)
							yield* call("GET", `/v1/sessions/${session}`, undefined, workspace).pipe(
								Effect.repeat({
									schedule: Schedule.spaced("20 millis"),
									times: 500,
									until: (res) => {
										const seen = decodeStatus(res.body)
										return seen.turn === turn && seen.status === "idle"
									},
								}),
							)
						}

						const archivedTurns = Effect.sync(() =>
							hosted.sessionClient
								.dbFor(session)
								.prepare("SELECT turn FROM events WHERE payload_json = ? ORDER BY turn")
								.all(ARCHIVED_PAYLOAD_JSON)
								.map((row) => Number(row["turn"])),
						)
						const archived = yield* archivedTurns.pipe(
							Effect.repeat({
								schedule: Schedule.spaced("20 millis"),
								times: 100,
								until: (turns) => turns.length >= 3,
							}),
						)
						expect(archived).toEqual([1, 2, 3])
						const page = yield* Schema.decodeUnknownEffect(EventPage)(
							(yield* call("GET", `/v1/sessions/${session}/events?limit=100`, undefined, workspace))
								.body,
						).pipe(Effect.orDie)
						expect(page.data.filter((event) => event.type === "agent.thinking")).toHaveLength(5)
						const stored = yield* Effect.promise(() =>
							hosted.sessionClient.storeFor(session).readEvents({ types: ["agent.thinking"] }),
						)
						expect(
							stored.data.map((event) => event.payloadJson.match(/pondering \d/u)?.[0]),
						).toEqual(["pondering 1", "pondering 2", "pondering 3", "pondering 4", "pondering 5"])
					}).pipe(Effect.scoped, Effect.provide(hosted.layer)),
				)
			} finally {
				await hosted.closeAll()
			}
		},
	)
}
