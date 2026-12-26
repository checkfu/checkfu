import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const Answer = Schema.Record(Schema.String, Schema.Any)

// As v0.0.9 stored them: it accepted these hosts and wrote the definitions as they were sent.
const BROWSER = { type: "cdp", url: "wss://browser.older.localdomain/devtools" }
const CONFIG = {
	type: "self_hosted",
	networking: { type: "unrestricted" },
	browser: BROWSER,
}
const ASK = {
	type: "custom",
	name: "ask_office",
	description: "Asks the office.",
	input_schema: { type: "object" },
	url: "https://tools.older.localdomain/ask",
}
const ORDERS = {
	type: "openapi_toolset",
	name: "orders",
	base_url: "https://orders.older.localdomain/v1",
	source: { document_url: "https://orders.older.localdomain/openapi.json" },
	operations: [
		{
			name: "list_orders",
			description: "Lists orders.",
			method: "get",
			path: "/orders",
			parameters: [],
			input_schema: { type: "object" },
		},
	],
}
const { source: _source, ...ORDERS_SENT } = ORDERS
const TOOLS = [{ type: "agent_toolset" }, ASK, ORDERS]
const POLLING = { url: "https://poll.older.localdomain/feed", every_seconds: 300 }
const CONNECTIONS = { tools: "https://mcp.older.localdomain/mcp" }
const TARGET = { type: "mcp", url: "https://steps.older.localdomain/mcp", name: "echo" }
const DONE = { type: "end", result: "ok" }
const exits = { out: "done", error: "done" }

it("reads, changes and lists what holds an address no longer accepted", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						const text = yield* Effect.promise(() => response.text())
						return {
							status: response.status,
							text,
							body: yield* Schema.decodeEffect(Schema.fromJsonString(Answer))(text),
						}
					}).pipe(Effect.scoped)

				const environment = (yield* call("POST", "/v1/environments", {
					name: "Browser",
					config: { type: "self_hosted" },
				})).body
				const cloud = (yield* call("POST", "/v1/environments", { name: "Cloud" })).body
				const agent = (yield* call("POST", "/v1/agents", {
					name: "Caller",
					model: "gpt-4o-mini",
				})).body
				const vault = (yield* call("POST", "/v1/vaults", { display_name: "Office" })).body
				const credential = (yield* call("POST", `/v1/vaults/${vault.id}/credentials`, {
					display_name: "Office",
					auth: {
						type: "static_secret",
						token: "fixture-office-token",
						scope: { match: "exact", targets: ["https://office.example.com/mcp"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
				})).body
				const action = {
					type: "tool",
					target: TARGET,
					vault_id: vault.id,
					credential_id: credential.id,
					arguments: {},
				}
				const GRAPH = {
					start: "echo",
					nodes: { echo: { ...action, then: exits }, done: DONE },
					connections: CONNECTIONS,
				}
				const plain = {
					agent: agent.id,
					environment_id: cloud.id,
					initial_events: [{ type: "user.message", content: [{ type: "text", text: "Read." }] }],
				}
				const create = (name: string) =>
					Effect.map(call("POST", "/v1/automations", { ...plain, name }), ({ body }) => body)
				const polled = yield* create("Polled")
				const flow = yield* create("Flow")
				const drafted = yield* create("Drafted")

				const db = world.tenantClient.dbFor(DEFAULT_WORKSPACE_ID)
				db.prepare("UPDATE environments_v2 SET config_json = ? WHERE id = ?").run(
					JSON.stringify(CONFIG),
					environment.id,
				)
				for (const [table, id] of [
					["agents_v2", "id"],
					["agent_versions_v2", "agent_id"],
				]) {
					db.prepare(`UPDATE ${table} SET tools = ? WHERE ${id} = ?`).run(
						JSON.stringify(TOOLS),
						agent.id,
					)
				}
				world.automationClient
					.automationStoreFor(polled.id)
					.patchDetails({ polling_json: JSON.stringify(POLLING) })
				world.automationClient.automationStoreFor(flow.id).upsertConfig({
					automationId: flow.id,
					tenantId: DEFAULT_WORKSPACE_ID,
					name: "Flow",
					status: "active",
					graphJson: JSON.stringify(GRAPH),
				})
				world.automationClient.automationStoreFor(drafted.id).saveDraft(
					1,
					JSON.stringify({
						status: "saved",
						revision: 1,
						base_revision: 1,
						definition: {
							name: "Drafted anew",
							description: null,
							agent_id: agent.id,
							agent_version: 1,
							environment_id: cloud.id,
							text: "Read.",
							schedule: null,
							graph: JSON.stringify(GRAPH),
							polling: JSON.stringify(POLLING),
						},
					}),
				)

				const environments = yield* call("GET", "/v1/environments")
				expect(environments.status, environments.text).toBe(200)
				expect(environments.body.data).toHaveLength(2)
				expect(environments.text).toContain(BROWSER.url)
				expect(
					(yield* call("GET", `/v1/environments/${environment.id}`)).body.config.browser,
				).toEqual(BROWSER)

				const agents = yield* call("GET", "/v1/agents")
				expect(agents.status, agents.text).toBe(200)
				expect(agents.body.data[0].tools).toMatchObject(TOOLS)

				const automations = yield* call("GET", "/v1/automations")
				expect(automations.status, automations.text).toBe(200)
				expect(automations.body.data).toHaveLength(3)
				expect((yield* call("GET", `/v1/automations/${polled.id}`)).body.polling).toMatchObject(
					POLLING,
				)
				expect((yield* call("GET", `/v1/automations/${flow.id}`)).body).toMatchObject(GRAPH)
				const draft = yield* call("GET", `/v1/automations/${drafted.id}/draft`)
				expect(draft.status, draft.text).toBe(200)
				expect(draft.body.draft.definition).toMatchObject({ ...GRAPH, polling: POLLING })

				const session = yield* call("POST", "/v1/sessions", {
					agent: agent.id,
					environment_id: cloud.id,
				})
				expect(session.status, session.text).toBe(201)
				expect(session.body.agent.tools).toMatchObject(TOOLS)

				// An update that leaves the address out keeps it.
				const kept: ReadonlyArray<readonly [path: string, body: object, address: string]> = [
					[`/v1/environments/${environment.id}`, { name: "Renamed" }, BROWSER.url],
					[`/v1/agents/${agent.id}`, { version: 1, name: "Renamed" }, ASK.url],
					[`/v1/automations/${polled.id}`, { revision: 1, name: "Renamed" }, POLLING.url],
					[`/v1/automations/${flow.id}`, { revision: 1, name: "Renamed" }, TARGET.url],
				]
				for (const [path, body, address] of kept) {
					const updated = yield* call("POST", path, body)
					expect(updated.status, `${path} ${updated.text}`).toBe(200)
					expect(updated.text).toContain(address)
				}

				// A request that sends the address is refused, and says where.
				const { polling: _polling, ...definition } = draft.body.draft.definition
				const saved = { revision: 1, base_revision: 1 }
				const SERVER = "Use a public HTTPS address for the tool's server."
				const FEED = "Use a public HTTPS address for the polled feed."
				const refused: ReadonlyArray<
					readonly [method: string, path: string, body: object, reason: string]
				> = [
					[
						"POST",
						`/v1/environments/${environment.id}`,
						{ config: CONFIG },
						"Use a public wss browser endpoint",
					],
					["POST", `/v1/agents/${agent.id}`, { version: 2, tools: [ASK] }, "public HTTPS address"],
					[
						"POST",
						"/v1/agents",
						{ name: "New", model: "gpt-4o-mini", tools: [ORDERS_SENT] },
						"public HTTPS address",
					],
					["POST", "/v1/automations", { ...plain, name: "New", polling: POLLING }, FEED],
					["POST", `/v1/automations/${polled.id}`, { revision: 2, polling: POLLING }, FEED],
					["POST", `/v1/automations/${flow.id}`, { revision: 2, connections: CONNECTIONS }, SERVER],
					[
						"POST",
						`/v1/automations/${flow.id}`,
						{ revision: 2, start: "echo", nodes: GRAPH.nodes },
						SERVER,
					],
					[
						"POST",
						`/v1/automations/${flow.id}`,
						{
							revision: 2,
							start: "each",
							nodes: {
								each: { type: "each", items: "{{ trigger.items }}", do: action, then: exits },
								done: DONE,
							},
						},
						SERVER,
					],
					["PUT", `/v1/automations/${drafted.id}/draft`, { ...saved, definition }, SERVER],
					[
						"POST",
						"/v1/automations/test_tools",
						{ start: "done", nodes: { done: DONE }, connections: CONNECTIONS },
						SERVER,
					],
				]
				for (const [method, path, body, reason] of refused) {
					const answer = yield* call(method, path, body)
					expect(answer.status, `${path} ${answer.text}`).toBe(400)
					expect(answer.text).toContain(reason)
				}

				// Publishing sends no address, so a draft saved before still publishes.
				const published = yield* call("POST", `/v1/automations/${drafted.id}/draft/publish`, {
					revision: 1,
				})
				expect(published.status, published.text).toBe(200)
				expect((yield* call("GET", `/v1/automations/${drafted.id}`)).body).toMatchObject(GRAPH)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
}, 60_000)
