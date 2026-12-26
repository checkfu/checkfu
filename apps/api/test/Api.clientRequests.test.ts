import { readFileSync } from "node:fs"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { idIn, inWorld, openWorkspace } from "./helpers/ChannelWorld.ts"

const requests = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Array(
			Schema.Struct({
				method: Schema.String,
				path: Schema.String,
				body: Schema.optionalKey(Schema.JsonObject),
			}),
		),
	),
)(
	readFileSync(
		new URL("../../../tools/release/fixtures/client-requests.json", import.meta.url),
		"utf8",
	),
)
const bodies = (path: string) =>
	requests.flatMap((request) =>
		request.method === "POST" && request.path === path && request.body ? [request.body] : [],
	)
const first = (path: string) => {
	const [body] = bodies(path)
	if (!body) {
		throw new Error("No client request for " + path)
	}
	return body
}

const channels = "/v1/inbound_channels"
it("binds a team channel for one listed sender, then changes who can use it", () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { workspace, target, vault } = yield* openWorkspace(world, "Client")
			const send = (path: string, body: Schema.JsonObject) =>
				world.call("POST", path, body, workspace)
			const request = first(channels)
			const body = { ...request, ...target, team_id: "TLOCAL", vault_ids: [vault] }
			const invalid = yield* send(channels, { ...body, space: "CLOCAL" })
			expect(invalid).toMatchObject({
				status: 400,
				body: {
					error: { type: "invalid_request_error", message: expect.stringContaining("space") },
				},
			})
			const made = yield* send(channels, body)
			expect(made.status, JSON.stringify(made.body)).toBe(201)
			expect(made.body).toMatchObject({ senders: request["senders"] })
			const updates = bodies(channels + "/inc_0123456789abcdef01234567")
			expect(updates).toHaveLength(2)
			for (const update of updates) {
				const saved = yield* send(channels + "/" + idIn(made.body), update)
				expect(saved.status, JSON.stringify(saved.body)).toBe(200)
				expect(saved.body).toMatchObject(update)
			}
		}),
	))

it("creates and updates the client's workspace resources in dependency order", () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { workspace, make } = yield* openWorkspace(world, "Setup")
			const update = (path: string, id: string, body: Schema.JsonObject) =>
				Effect.gen(function* () {
					const saved = yield* world.call("POST", path + "/" + id, body, workspace)
					expect(saved.status, path + JSON.stringify(saved.body)).toBe(200)
					expect(idIn(saved.body)).toBe(id)
				})
			yield* make("/v1/memory_stores", first("/v1/memory_stores"))
			const vault = idIn(yield* make("/v1/vaults", first("/v1/vaults")))
			yield* make("/v1/vaults/" + vault + "/credentials", first("/v1/vaults/thing_1/credentials"))
			const env = idIn(yield* make("/v1/environments", first("/v1/environments")))
			yield* update("/v1/environments", env, first("/v1/environments/env_1"))
			const model = { id: "gpt-4o-mini" }
			const agent = idIn(yield* make("/v1/agents", { ...first("/v1/agents"), model }))
			yield* update("/v1/agents", agent, { ...first("/v1/agents/agent_host_1"), model })
			const budget = idIn(
				yield* make("/v1/budgets", { ...first("/v1/budgets"), scope_resource_id: agent }),
			)
			yield* update("/v1/budgets", budget, first("/v1/budgets/bdg_1"))
		}),
	))
