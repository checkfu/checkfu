// @vitest-environment happy-dom

import { CATALOG_PROVIDERS } from "@checkfu/pi/catalog-providers"
import type { JsonAgent } from "@checkfu/sdk/client"
import { HOST_CREDENTIAL_PROVIDER } from "@checkfu/sdk/Schemas"
import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER, DASHBOARD_SCOPE_REQUEST } from "../session-scope.ts"
import { listProviderCredentials } from "../src/model-provider-credentials.ts"
import { providerNames } from "../src/model-provider-names.ts"
import { AgentForm } from "../src/pages/AgentForm.ts"
import { ProviderCredentialsPanel } from "../src/pages/VaultsIndex.ts"
import { choose, click, mountView, stubApi, submit, type } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it("offers exactly the providers the API saves a key for", () => {
	expect([...providerNames.keys()].sort()).toEqual(
		[...CATALOG_PROVIDERS.keys(), HOST_CREDENTIAL_PROVIDER].sort(),
	)
})

const providers = [
	{ provider: "openai", providerLabel: "OpenAI", model: "fixture-model" },
	{ provider: "deepseek", providerLabel: "DeepSeek", model: "deepseek-flash" },
	{ provider: "groq", providerLabel: "Groq", model: "groq/llama-probe" },
]

const useSavedCredential = async ({
	provider,
	providerLabel,
	model,
}: (typeof providers)[number]) => {
	const keys = new Map<string, { id: string; provider: string; display_name: string }>()
	const key = "provider-test-key"
	const date = "2026-11-30T00:00:00.000Z"
	const current: JsonAgent = {
		type: "agent",
		metadata: {},
		harness: "pi",
		id: "agent_fixture",
		name: "Reports",
		version: 2,
		model: { id: model },
		system: null,
		description: null,
		mcp_servers: [],
		skills: [],
		subagents: null,
		tools: [],
		created_at: date,
		updated_at: date,
		archived_at: null,
	}
	const scope = "fixture-dashboard-scope"
	const sent = stubApi(({ method, path, body, headers }) => {
		if (method === "GET" && path === "/auth/session") {
			expect(headers.get(DASHBOARD_SCOPE_HEADER)).toBe(DASHBOARD_SCOPE_REQUEST)
			return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: scope } }
		}
		if (method === "POST" && path === "/v1/agents/" + current.id) {
			expect(headers.get(DASHBOARD_SCOPE_HEADER)).toBe(scope)
			return { body: { ...current, version: 3 } }
		}
		if (method === "POST" && path === "/v1/provider_credentials") {
			expect(headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/u)
			const id = `pcrd_${String(keys.size + 1).padStart(32, "0")}`
			const { provider, display_name } = body as { provider: string; display_name: string }
			const row = { id, provider, display_name }
			keys.set(id, row)
			return {
				status: 201,
				body: {
					...row,
					type: "provider_credential",
					source: "curated",
					base_url: null,
					format: null,
					metadata: {},
					created_at: date,
					updated_at: date,
				},
			}
		}
		if (method !== "GET" || path !== "/v1/provider_credentials?limit=100") {
			throw new Error(`Unexpected request ${method} ${path}`)
		}
		return {
			body: {
				data: Array.from(keys.values(), (row) => ({
					...row,
					type: "provider_credential",
					source: "curated",
					base_url: null,
					format: null,
					metadata: {},
					created_at: date,
					updated_at: date,
					key: "unexpected fixture field",
				})),
				next_page: null,
			},
		}
	})
	const vault = await mountView("/vaults", (container) =>
		BrowserHost.mountEffect(ProviderCredentialsPanel, Effect.succeed({}), container),
	)
	const name = await vault.findByLabelText<HTMLInputElement>("Credential name")
	expect(vault.getByRole<HTMLOptionElement>("option", { name: providerLabel }).value).toBe(provider)
	if (provider !== "openai") {
		await choose(vault.getByLabelText<HTMLSelectElement>("Provider"), provider)
	}
	await type(name, "Research")
	const input = vault.getByLabelText<HTMLInputElement>("API key")
	await type(input, key)
	await waitFor(() =>
		expect(vault.getByRole("button", { name: "Add credential" })).toHaveProperty("disabled", false),
	)
	await submit(input.closest("form"))
	await vault.findByRole("button", { name: `Revoke Research · ${providerLabel}` })
	await waitFor(() => expect(vault.getByLabelText("API key")).toHaveProperty("value", ""))
	expect(
		sent
			.filter(({ method, path }) => method === "POST" && path === "/v1/provider_credentials")
			.map(({ body }) => body),
	).toEqual([{ display_name: "Research", provider, key }])
	expect(vault.container.textContent).not.toContain(key)
	expect(vault.container.textContent).not.toContain("unexpected fixture field")
	expect(await listProviderCredentials(new AbortController().signal)).toEqual([...keys.values()])

	const form = await mountView("/agents/" + current.id, (container) =>
		BrowserHost.mountEffect(AgentForm, Effect.succeed({ current }), container),
	)
	const option = await form.findByRole<HTMLOptionElement>("option", {
		name: `Research · ${providerLabel}`,
	})
	await choose(form.getByLabelText<HTMLSelectElement>("Model credential"), option.value)
	await waitFor(() =>
		expect(form.getByRole("button", { name: "Save new version" })).toHaveProperty(
			"disabled",
			false,
		),
	)
	await submit(form.container.querySelector("form"))
	await waitFor(() =>
		expect(
			sent
				.filter(({ method, path }) => method === "POST" && path.startsWith("/v1/agents/"))
				.map(({ body }) => body),
		).toEqual([
			{
				version: current.version,
				model: { id: current.model.id, provider_credential_id: option.value },
			},
		]),
	)
	expect(form.container.textContent).not.toContain(key)
}

it.each(providers)(
	"uses a write-only $providerLabel credential to save an Agent",
	useSavedCredential,
)

it("keeps the current provider and ID visible and blocks stale confirmations", async () => {
	const openai = { id: "pcrd_" + "a".repeat(32), provider: "openai", display_name: "Research" }
	const router = { id: "pcrd_" + "b".repeat(32), provider: "openrouter", display_name: "Research" }
	let inventory: "available" | "unavailable" | "removed" = "available"
	const sent = stubApi(({ method }) => {
		if (method === "GET") {
			return inventory === "unavailable"
				? { status: 503, body: {} }
				: {
						body: {
							data: inventory === "available" ? [openai, router] : [openai],
							next_page: null,
						},
					}
		}
		expect(method).toBe("POST")
		return { status: 201, body: router }
	})
	const vault = await mountView("/vaults", (container) =>
		BrowserHost.mountEffect(ProviderCredentialsPanel, Effect.succeed({}), container),
	)
	const revoke = await vault.findByRole("button", { name: "Revoke Research · OpenRouter" })
	await click(revoke)
	await vault.findByText(
		`Revoke Research for OpenRouter? Credential ID ${router.id}. Every Agent version that uses it, including those pinned by existing Sessions, will lose access.`,
	)
	const cancel = vault.getByRole("button", { name: "Cancel" })
	expect(document.activeElement).toBe(cancel)
	const confirm = vault.getByRole("button", { name: "Revoke credential" })
	expect(confirm).toHaveProperty("disabled", false)
	inventory = "unavailable"
	const name = vault.getByLabelText<HTMLInputElement>("Credential name")
	const key = vault.getByLabelText<HTMLInputElement>("API key")
	await type(name, "Refresh inventory")
	await type(key, "another-fixture-key")
	await submit(key.closest("form"))
	await vault.findByText(/Provider credentials could not be loaded/u)
	expect(confirm).toHaveProperty("disabled", true)
	inventory = "removed"
	await click(vault.getByRole("button", { name: "Try again" }))
	await vault.findByText(/no longer listed/u)
	expect(confirm).toHaveProperty("disabled", true)
	await click(cancel)
	expect(document.activeElement).toBe(
		vault.getByRole("heading", { name: "Model provider credentials" }),
	)
	expect(sent.some(({ method }) => method === "DELETE")).toBe(false)
})
