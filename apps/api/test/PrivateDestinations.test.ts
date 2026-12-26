import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { CredentialSend } from "@checkfu/sdk/CredentialTarget"
import type { CredentialAuth, OpenApiOperation } from "@checkfu/sdk/Schemas"
import { buildRequest, publicDocumentHost } from "@checkfu/pi/openapi"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import { mintedBearer, mintRule } from "../src/Connection/MintedBearer.ts"
import { makeMcpNetwork } from "../src/Connection/McpDestination.ts"
import { callToolUrl } from "../src/Connection/ToolUrlCall.ts"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { makeConfiguredWebhookHttpSender } from "../src/Webhooks/WebhookEgress.ts"
import { checkAutomationHttpRequest } from "../src/Workflow/AutomationHttp.ts"
import { makeAutomationTool } from "../src/Workflow/AutomationTool.ts"
import { browserCommand } from "../src/Workspace/CdpBrowser.ts"
import { TestRuntimeContext } from "./helpers/ApiHarness.ts"

const HOSTS = ["host.localdomain", "host.localdomain.", "10.0.0.8", "localhost"]

const recording = () => {
	const sent: Array<string> = []
	const network: typeof fetch = async (input) => {
		sent.push(String(typeof input === "object" && "url" in input ? input.url : input))
		return Response.json({ access_token: "earned", token_type: "Bearer", expires_in: 60 })
	}
	return { sent, network }
}

const operation: OpenApiOperation = {
	name: "list_orders",
	description: "Lists orders.",
	method: "get",
	path: "/orders",
	parameters: [],
	input_schema: { type: "object" },
}

// A stored address is read whatever its host, so each call asks for itself.
describe.each(HOSTS)("a call to %s", (host) => {
	it("is refused by an MCP server's network", async () => {
		const { sent, network } = recording()
		await expect(makeMcpNetwork(network, false)(`https://${host}/mcp`)).rejects.toThrow(
			"The MCP server needs a public HTTPS address.",
		)
		expect(sent).toEqual([])
	})

	it.effect("is refused by a custom tool's url", () =>
		Effect.gen(function* () {
			const { sent, network } = recording()
			const url = `https://${host}/ask`
			const answer = yield* callToolUrl(
				{
					url,
					vault_id: null,
					credential_id: null,
					body: "{}",
					idempotency_key: "key-1",
					caller: {
						audience: url,
						workspace_id: "wrkspc_1",
						agent_id: "agent_1",
						session_id: "sesn_1",
						tool_use_id: "call_1",
					},
				},
				{
					network,
					allowLoopback: false,
					sign: () => Effect.succeed("signed"),
					vaultCall: () => Effect.die("Unexpected credentialed call"),
				},
			)
			expect(answer).toEqual({
				text: "The tool's URL needs a public HTTPS address.",
				is_error: true,
			})
			expect(sent).toEqual([])
		}),
	)

	it.effect("is refused by an API operation", () =>
		Effect.gen(function* () {
			const refused = yield* Effect.flip(buildRequest(operation, {}, `https://${host}/v1`))
			expect(refused).toMatchObject({
				reason: "invalid_base_url",
				message: "The base URL must be a public HTTPS URL without credentials, query or fragment.",
			})
		}),
	)

	it("is refused by a call with a vault credential", async () => {
		const { sent, network } = recording()
		const auth: CredentialAuth = {
			type: "static_secret",
			scope: { match: "prefix", targets: [`https://${host}/`] },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
		}
		const call = makeVaultApi({ read: () => ({ auth, token: "t" }), ended: () => false }, network)
		expect(await call("vcrd_1", { method: "GET", url: `https://${host}/v1`, headers: [] })).toEqual(
			{ ok: false, message: "The API request needs a public HTTPS address." },
		)
		expect(sent).toEqual([])
	})

	it("is refused by a credential's token address", async () => {
		const { sent, network } = recording()
		const rules: ReadonlyArray<CredentialSend> = [
			{ type: "client_credentials", token_url: `https://${host}/token` },
			{ type: "jwt_bearer", token_url: `https://${host}/token` },
		]
		for (const send of rules) {
			const rule = mintRule(send)
			if (rule === undefined) {
				throw new Error("Expected a rule that earns a token")
			}
			expect(await mintedBearer(rule, "client:secret", network)).toBeNull()
		}
		expect(sent).toEqual([])
	})

	it("is refused by an API document", () => {
		expect(publicDocumentHost(`https://${host}/openapi.json`)).toBe(false)
	})

	it("is refused by an environment's browser", () => {
		const page = { url: "https://example.com/", expression: "document.title" }
		expect(browserCommand(`wss://${host}/devtools`, page)).toBeUndefined()
		expect(browserCommand("wss://browser.example.com/devtools", page)).toBeDefined()
	})

	it.effect("is refused by a workflow request and an HTTP poll", () =>
		Effect.gen(function* () {
			const refused = yield* Effect.flip(
				checkAutomationHttpRequest({ method: "GET", url: `https://${host}/feed`, headers: [] }),
			)
			expect(refused.error_type).toBe("http_url_refused")
		}),
	)

	it.effect("is refused by a workflow tool", () =>
		Effect.gen(function* () {
			const unexpected = () => Effect.die("Unexpected workflow call")
			const tools = makeAutomationTool(
				{
					mcpList: unexpected,
					mcpCall: unexpected,
					apiCall: unexpected,
					apiCallWithFixedHeaders: unexpected,
				},
				() => Effect.succeed(true),
			)
			const refused = yield* Effect.flip(
				tools.call({
					call_id: "run/tool",
					workspace_id: DEFAULT_WORKSPACE_ID,
					request: {
						vault_id: "vault_fixture",
						credential_id: "cred_fixture",
						target: { type: "mcp", url: `https://${host}/mcp`, name: "echo" },
						arguments: {},
					},
				}),
			)
			expect(refused).toMatchObject({
				error_type: "tool_url_refused",
				message: "Use a public HTTPS URL for the tool.",
			})
		}).pipe(Effect.provide(TestRuntimeContext)),
	)

	it.effect("is refused by a webhook delivery", () =>
		Effect.gen(function* () {
			const client = HttpClient.make(() => Effect.die("Unexpected webhook request"))
			for (const egressUrl of [null, "https://relay.example.com/egress"]) {
				const sender = makeConfiguredWebhookHttpSender(client, {
					egressUrl,
					egressToken: null,
					localRuntime: false,
				})
				expect(
					yield* sender.send({
						url: `https://${host}/hook`,
						headers: {},
						body: "{}",
						timeoutMs: 50,
					}),
				).toMatchObject({ kind: "invalid_destination" })
			}
		}),
	)
})
