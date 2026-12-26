import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

const DOCS = "https://docs.mcp.example/mcp"
const BILLING = "https://billing.example.com/v1"
const TOKEN = "access-SECRET-ended-sign-in"
const VAULT_NAME = "Private vault"
const ACCOUNT_NAME = "Private account"

interface Event {
	readonly type: string
	readonly is_error?: boolean
	readonly content?: ReadonlyArray<{ readonly text: string }>
	readonly error?: {
		readonly type: string
		readonly message: string
		readonly mcp_server_name?: string
	}
}

it("names the server and the credential when a sign-in ends during a session", async () => {
	const vaults = makeVaultsTestLayer()
	const held: Array<string> = []
	const toolCall = (id: string, name: string, args: Record<string, string>) => ({
		type: "toolCall" as const,
		id,
		name,
		arguments: args,
	})
	const harness = makePiDurableTestLayer(
		async (model, context) => {
			const reply = makeAssistantReply(model, null, "Done", 1, 1)
			if (context.messages.at(-1)?.role !== "user" || held.length === 0) {
				return reply
			}
			for (const credential of held.splice(0)) {
				vaults.loseGrant(credential)
			}
			return {
				...reply,
				content: [
					toolCall("c1", "mcp__docs__lookup", {}),
					toolCall("c2", "mcp__billing__listInvoices", {}),
				],
				stopReason: "toolUse" as const,
			}
		},
		{
			vaults: vaults.layer,
			sessionVault: vaults.sessionVault,
			mcpTools: [{ server: "docs", name: "lookup", run: () => "found" }],
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A = { readonly id: string }>(method: string, path: string, body?: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						const text = yield* Effect.promise(() => response.text())
						expect(response.status, text).toBeLessThan(300)
						return JSON.parse(text) as A
					})
				const always_allow = { permission_policy: { type: "always_allow" } }
				const agent = yield* call("POST", "/v1/agents", {
					name: "Reader",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "docs", url: DOCS }],
					tools: [
						{ type: "mcp_toolset", mcp_server_name: "docs", default_config: always_allow },
						{
							type: "openapi_toolset",
							name: "billing",
							default_config: always_allow,
							document: {
								openapi: "3.1.0",
								info: { title: "Billing", version: "1" },
								servers: [{ url: BILLING }],
								paths: {
									"/invoices": {
										get: {
											operationId: "listInvoices",
											responses: { "200": { description: "The invoices" } },
										},
									},
								},
							},
						},
					],
				})
				const environment = yield* call("POST", "/v1/environments", { name: "Env" })
				const vault = yield* call("POST", "/v1/vaults", { display_name: VAULT_NAME })
				const signedIn = (auth: Schema.JsonObject) =>
					call("POST", `/v1/vaults/${vault.id}/credentials`, {
						display_name: ACCOUNT_NAME,
						auth,
					})
				const docs = yield* signedIn({
					type: "mcp_oauth",
					mcp_server_url: DOCS,
					access_token: TOKEN,
				})
				const billing = yield* signedIn({
					type: "api_oauth",
					scope: { match: "prefix", targets: [BILLING] },
					access_token: TOKEN,
				})
				held.push(docs.id, billing.id)
				const eventsOfTurn = Effect.gen(function* () {
					const session = yield* call("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
						vault_ids: [vault.id],
					})
					yield* call("POST", `/v1/sessions/${session.id}/runs`, { prompt: "Look", wait: true })
					return (yield* call<{ readonly data: ReadonlyArray<Event> }>(
						"GET",
						`/v1/sessions/${session.id}/events?limit=100`,
					)).data
				})
				const ended = (credential: string) =>
					`Credential ${credential} needs to be reconnected: its sign-in no longer works. Replace its tokens, then try again.`

				const calling = yield* eventsOfTurn
				expect(
					calling.flatMap(({ is_error, content }) =>
						is_error === true ? [content?.map(({ text }) => text).join("")] : [],
					),
				).toEqual([
					expect.stringContaining(`MCP server "docs": ${ended(docs.id)}`),
					expect.stringContaining(`openapi_toolset "billing": ${ended(billing.id)}`),
				])

				const listing = yield* eventsOfTurn
				expect(listing.flatMap(({ error }) => (error === undefined ? [] : [error]))).toMatchObject([
					{
						type: "mcp_authentication_failed_error",
						mcp_server_name: "docs",
						message: `MCP server "docs": ${ended(docs.id)}`,
					},
				])
				const told = JSON.stringify([calling, listing])
				for (const hidden of [TOKEN, VAULT_NAME, ACCOUNT_NAME]) {
					expect(told).not.toContain(hidden)
				}
			}).pipe(Effect.scoped, Effect.provide(harness.layer)),
		)
	} finally {
		await harness.closeAll()
	}
})
