import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { VaultToolCaller, makeVaultToolCaller } from "../src/Connection/VaultToolCall.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

const DOCS = "https://docs.mcp.example/mcp"

describe("Calling a connected server's tool without a model", () => {
	it("answers a read-only tool, refuses a write until it is allowed, and only takes the vault's credential", async () => {
		const calls: Array<{
			readonly credential: string
			readonly tool: string
			readonly args: unknown
		}> = []
		let onCall = () => {}
		const caller = makeVaultToolCaller({
			mcpList: () =>
				Effect.succeed({
					ok: true,
					tools: [
						{
							name: "search",
							description: "",
							inputSchema: {},
							annotations: { readOnlyHint: true },
						},
						{ name: "send", description: "", inputSchema: {} },
						{ name: "lost", description: "", inputSchema: {}, annotations: { readOnlyHint: true } },
					],
				}),
			mcpCall: (_vault, credential, _session, _url, tool, args) => {
				calls.push({ credential, tool: tool.name, args })
				onCall()
				const answer: Schema.Json =
					tool.name === "lost"
						? { ok: false, kind: "connection", message: "The server closed.", unconfirmed: true }
						: {
								ok: true,
								content: [
									{ type: "text", text: "Two pages." },
									{ type: "image", data: "aGk=", mimeType: "image/png" },
								],
								structuredContent: { pages: 2 },
								isError: false,
							}
				return Effect.succeed(answer)
			},
		})
		let auditDown = false
		const vaults = makeVaultsTestLayer()
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{ vaults: vaults.layer },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(VaultToolCaller, caller),
						Effect.updateService(TenantClient, (tenants) => ({
							...tenants,
							forTenant: (id) => {
								const tenant = tenants.forTenant(id)
								return {
									...tenant,
									appendAuditChainRecord: (record) =>
										auditDown
											? Effect.die(new Error("The audit log is down."))
											: tenant.appendAuditChainRecord(record),
								}
							},
						})),
					)
					const call = (method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: res.status,
								body: (yield* Effect.promise(() => res.json())) as {
									readonly id: string
									readonly data: ReadonlyArray<unknown>
								},
							}
						})
					const vault = (yield* call("POST", "/v1/vaults", { display_name: "Mine" })).body.id
					const other = (yield* call("POST", "/v1/vaults", { display_name: "Other" })).body.id
					const made = yield* call("POST", `/v1/vaults/${vault}/credentials`, {
						display_name: "Docs",
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: [DOCS] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: "docs-token",
						},
					})
					const credential = made.body.id
					const tool = (
						name: string,
						extra: {
							readonly arguments?: Readonly<Record<string, string>>
							readonly allow_writes?: boolean
						} = {},
						from = vault,
					) =>
						call("POST", `/v1/vaults/${from}/tool_calls`, {
							mcp_server_url: DOCS,
							credential_id: credential,
							name,
							...extra,
						})

					expect(yield* tool("search", { arguments: { query: "install" } })).toEqual({
						status: 200,
						body: {
							type: "vault_tool_call",
							content: [
								{ type: "text", text: "Two pages." },
								{ type: "image", data: "aGk=", mime_type: "image/png" },
							],
							structured_content: { pages: 2 },
							is_error: false,
						},
					})
					expect(calls).toEqual([{ credential, tool: "search", args: { query: "install" } }])

					expect((yield* tool("send")).status).toBe(400)
					expect((yield* tool("absent")).status).toBe(404)
					expect((yield* tool("search", {}, other)).status).toBe(404)
					expect((yield* tool("search", { arguments: { text: "x".repeat(70_000) } })).status).toBe(
						400,
					)
					expect(calls).toHaveLength(1)

					expect((yield* tool("send", { allow_writes: true })).status).toBe(200)
					expect((yield* tool("lost")).body).toEqual({
						type: "vault_tool_call",
						content: [{ type: "text", text: "The server closed." }],
						is_error: true,
					})

					const audit = yield* call("GET", "/v1/audit?action=vault.tool_called")
					expect(audit.body.data).toHaveLength(3)
					const finished = yield* call("GET", "/v1/audit?action=vault.tool_finished")
					expect(finished.body.data).toMatchObject([
						{ detail: { tool: "lost", failed: true } },
						{ detail: { tool: "send", writes: true, failed: false } },
						{ detail: { tool: "search", failed: false } },
					])

					onCall = () => {
						auditDown = true
					}
					expect((yield* tool("send", { allow_writes: true })).status).toBe(200)
					expect((yield* tool("send", { allow_writes: true })).status).toBe(500)
					expect(calls).toHaveLength(4)
					auditDown = false
					const after = yield* call("GET", "/v1/audit?action=vault.tool_called")
					expect(after.body.data).toHaveLength(4)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
