import type { JsonAgent, JsonSession, JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import type { ErrorCode } from "@checkfu/sdk/ErrorCodes"
import { HtmlServer } from "effect/ui/html"
import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Navigate } from "../src/effect-ui/Navigation.ts"
import { SessionResources } from "../src/pages/SessionResources.ts"
import { credentialOptions, renderCredentials } from "./workspace-credentials-fixture.ts"
import { credentialsFor, workspaceBindings } from "../src/effect-ui/workspace-bindings.ts"
import { readCredentials } from "../src/effect-ui/workspace-credential-read.ts"
import { credentialErrorFor } from "../src/session-errors.ts"
import { stubApi } from "./native-dom.ts"
import { reconcile } from "../src/selection.ts"

const AT = "2026-11-24T00:00:00.000Z"

const servers: JsonAgent["mcp_servers"] = [
	{ type: "url", name: "github", url: "https://mcp.github.com/mcp" },
	{ type: "url", name: "linear", url: "https://mcp.linear.app/mcp" },
]

const agent: JsonAgent = {
	type: "agent",
	metadata: {},
	harness: "pi",
	id: "agent_1",
	version: 3,
	name: "Triage",
	model: { id: "claude-sonnet-5-5" },
	system: null,
	description: null,
	mcp_servers: servers,
	skills: [],
	subagents: null,
	tools: [],
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

const vault = (id: string, archived = false): JsonVault => ({
	end_user: null,
	id,
	type: "vault",
	metadata: {},
	display_name: `Vault ${id}`,
	custody: { storing: 0, held: 0, erasing: 0 },
	created_at: AT,
	updated_at: AT,
	archived_at: archived ? AT : null,
})

const credential = (id: string, vaultId: string, url: string): JsonVaultCredential => ({
	id,
	type: "vault_credential",
	metadata: {},
	vault_id: vaultId,
	display_name: `Credential ${id}`,
	auth: {
		type: "static_secret",
		scope: { match: "exact", targets: [url] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	},
	custody: "held",
	created_at: AT,
	updated_at: AT,
	archived_at: null,
})

const work = credential("vcrd_work", "vlt_a", "https://mcp.github.com/mcp")
const personal = credential("vcrd_personal", "vlt_b", "https://mcp.github.com/mcp#ignored")
const linear = credential("vcrd_linear", "vlt_a", "https://mcp.linear.app/mcp")

const chosen = (picked: JsonVaultCredential) => ({
	credential_id: picked.id,
	vault_id: picked.vault_id,
})

const AMBIGUOUS =
	'More than one credential matches MCP server "github". Name one in mcp_server_credentials.'
const NETWORK =
	'MCP server "linear" (mcp.linear.app) is not allowed by the environment\'s network rules.'

const render = (
	error: { readonly message: string; readonly code: ErrorCode } | undefined,
	availability: { readonly more?: boolean; readonly moreError?: string } = {},
	held = { a: [work, linear], b: [personal] },
) => {
	const placement = credentialErrorFor(error?.message, error?.code, servers)
	return renderCredentials(
		credentialOptions({
			workspace: { vaultIds: ["vlt_a", "vlt_b"] },
			servers,
			vaults: [vault("vlt_a"), vault("vlt_b"), vault("vlt_old", true)],
			credentials: [...held.a, ...held.b],
			availability,
			...(placement === undefined ? {} : { error: placement }),
		}),
	)
}

const renderResources = async (session: JsonSession) =>
	(
		await Effect.runPromise(
			HtmlServer.renderToHtml(SessionResources, { session, open: false, expanded: false }).pipe(
				Effect.provide(Navigate.layer(async () => undefined)),
			),
		)
	).html

afterEach(() => vi.unstubAllGlobals())

const projected = (credentials: ReadonlyArray<JsonVaultCredential>) =>
	credentialOptions({ workspace: {}, vaults: [], credentials }).checks.items

describe("session credential bindings", () => {
	it("sends the chosen vaults, and an explicit credential only where it is for that server", () => {
		expect(
			workspaceBindings(
				servers,
				["vlt_a", "vlt_b"],
				{ github: chosen(personal), linear: chosen(work), gone: chosen(linear) },
				projected([work, personal, linear]),
			),
		).toEqual({
			vault_ids: ["vlt_a", "vlt_b"],
			mcp_server_credentials: [{ mcp_server_name: "github", credential_id: "vcrd_personal" }],
		})
		expect(workspaceBindings(servers, [], {}, [])).toEqual({})
	})

	it("keeps apart the chosen ids that are no longer on offer", () => {
		expect(reconcile(["a", "b", "c"], [{ id: "c" }, { id: "a" }])).toEqual({
			kept: ["a", "c"],
			gone: ["b"],
		})
		expect(reconcile([], [{ id: "a" }])).toEqual({ kept: [], gone: [] })
	})

	it("reports unavailable selected vaults and credentials from their owner reads", async () => {
		stubApi(({ path }) => {
			if (path.startsWith("/v1/vaults/vlt_a/credentials?")) {
				return { body: { data: [linear], next_page: null } }
			}
			if (path === "/v1/vaults/vlt_a") {
				return { body: vault("vlt_a") }
			}
			if (path === "/v1/vaults/vlt_old") {
				return { body: vault("vlt_old", true) }
			}
			return { status: 404, body: { error: { message: "Missing." } } }
		})
		const result = await Effect.runPromise(
			readCredentials({
				servers,
				vaultIds: ["vlt_a", "vlt_old", "vlt_deleted"],
				explicit: { github: chosen(work), linear: chosen(personal) },
			}),
		)
		expect(result.goneVaults).toEqual(["vlt_old", "vlt_deleted"])
		expect(result.goneServers).toEqual(["github", "linear"])
	})

	it("separates owner read failures from confirmed unavailability", async () => {
		const unavailable = { status: 503, body: { error: { message: "Busy." } } }
		let busy = false
		stubApi(({ path }) => {
			if (path === "/v1/vaults/vlt_a") {
				return busy ? unavailable : { body: vault("vlt_a") }
			}
			return { body: { data: [], next_page: null } }
		})
		const args = { vaultIds: ["vlt_a"], explicit: {}, servers }
		const available = await Effect.runPromise(readCredentials(args))
		expect(available.vaults.map(({ id }) => id)).toEqual(["vlt_a"])
		busy = true
		const failed = await Effect.runPromise(readCredentials(args))
		expect(failed.vaults).toEqual([])
		expect(failed.failedVaults).toEqual(["vlt_a"])
		expect(failed.goneVaults).toEqual([])
	})

	it("offers each server the active vaults' credentials stored for its URL", async () => {
		const html = await render(undefined)
		expect(html).toContain("Vault vlt_a")
		expect(html).not.toContain("Vault vlt_old")
		const github = html.slice(
			html.indexOf("Credential for github"),
			html.indexOf("Credential for linear"),
		)
		expect(github).toContain("Credential vcrd_work")
		expect(github).toContain("Credential vcrd_personal")
		expect(github).not.toContain("Credential vcrd_linear")
	})

	it("names each credential's vault and id, so two with the same name can be told apart", async () => {
		const html = await render(
			undefined,
			{},
			{
				a: [{ ...work, display_name: "Work" }, linear],
				b: [{ ...personal, display_name: "Work" }],
			},
		)
		const github = html.slice(
			html.indexOf("Credential for github"),
			html.indexOf("Credential for linear"),
		)
		expect(github).toContain("Work · Vault vlt_a · ")
		expect(github).toContain("Work · Vault vlt_b · ")
		const labels = [...github.matchAll(/<option value="vcrd_[a-z]+">([^<]+)<\/option>/gu)].map(
			(match) => match[1],
		)
		expect(new Set(labels).size).toBe(labels.length)
	})

	it("keeps the loaded vaults and offers Retry when the next page fails", async () => {
		const html = await render(undefined, { more: true, moreError: "Service unavailable" })
		expect(html).toContain("Vault vlt_a")
		expect(html).toContain("More vaults could not be loaded: Service unavailable")
		expect(html).not.toContain("Load more vaults")
		expect(html).toContain("Retry")
		expect(await render(undefined, { more: true })).toContain("Load more vaults")
	})

	it("puts the ambiguity refusal next to the server it names", async () => {
		const code = ERROR_CODES.mcpServerCredentialsAmbiguous
		expect(credentialErrorFor(AMBIGUOUS, code, servers)).toMatchObject({
			server: "github",
			message: AMBIGUOUS,
		})
		expect(credentialErrorFor(AMBIGUOUS, undefined, servers)).toBeUndefined()
		const html = await render({ message: AMBIGUOUS, code })
		const at = html.indexOf("More than one credential matches")
		expect(at).toBeGreaterThan(html.indexOf("Credential for github"))
		expect(at).toBeLessThan(html.indexOf("Credential for linear"))
	})

	it("says how to fix an environment's network refusal, next to that server", async () => {
		const html = await render({ message: NETWORK, code: ERROR_CODES.mcpServerBlocked })
		const at = html.indexOf("not allowed by the environment")
		expect(at).toBeGreaterThan(html.indexOf("Credential for linear"))
		expect(html).toContain("Allow its host in the environment")
	})

	it("leaves a refusal about no declared server with the form", () => {
		expect(
			credentialErrorFor("Vault vlt_x is not an active vault.", undefined, servers),
		).toBeUndefined()
	})

	it("shows the credential a session was given for each server that has one", async () => {
		const session: JsonSession = {
			end_user: null,
			id: "sesn_1",
			type: "session",
			status: "idle",
			agent,
			environment_id: "env_1",
			title: null,
			turn: 0,
			resources: [],
			usage: { input_tokens: 0, output_tokens: 0 },
			mcp_server_credentials: [{ mcp_server_name: "github", credential_id: "vcrd_work" }],
			machine_credentials: [],
			vault_ids: [],
			metadata: {},
			created_at: AT,
			updated_at: AT,
			archived_at: null,
		}
		const html = await renderResources(session)
		expect(html).toContain("MCP server github")
		expect(html).toContain("vcrd_work")
		expect(html).not.toContain("linear")
		const empty = await renderResources({ ...session, mcp_server_credentials: [] })
		expect(empty).not.toContain("MCP server")
	})
})

describe("an API token that matches a server", () => {
	const token: JsonVaultCredential = {
		...credential("vcrd_token", "vlt_a", "https://unused.example/"),
		auth: {
			type: "static_secret",
			scope: { match: "prefix", targets: ["https://mcp.linear.app"] },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
		},
	}
	const linearServer = servers[1]

	it("is suggested, never named for the session unless chosen", () => {
		expect(
			linearServer === undefined ? [] : credentialsFor(linearServer, projected([token])),
		).toEqual(projected([token]))
		expect(workspaceBindings(servers, ["vlt_a"], {}, projected([token]))).toEqual({
			vault_ids: ["vlt_a"],
		})
		expect(
			workspaceBindings(
				servers,
				["vlt_a"],
				{ linear: { credential_id: "vcrd_token", vault_id: "vlt_a" } },
				projected([token]),
			),
		).toEqual({
			vault_ids: ["vlt_a"],
			mcp_server_credentials: [{ mcp_server_name: "linear", credential_id: "vcrd_token" }],
		})
	})

	it("prompts for a prefix-scoped token only when there is no automatic MCP match", async () => {
		const prefix = await render(undefined, {}, { a: [token], b: [] })
		expect(prefix).toContain("An API token in the chosen vaults matches this server.")
		expect(prefix).not.toContain("Matching account")
		const both = await render(undefined, {}, { a: [token, linear], b: [] })
		expect(both).toContain(`Matching account · ${linear.display_name} · Vault vlt_a`)
		expect(both).not.toContain("An API token in the chosen vaults matches this server.")
	})
})
