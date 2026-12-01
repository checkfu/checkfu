// @vitest-environment happy-dom

import type { JsonAgent } from "@checkfu/sdk/client"
import { BrowserHost } from "@effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { listProviderCredentials } from "../src/model-provider-credentials.ts"
import { AgentForm } from "../src/pages/AgentForm.ts"
import { ProviderCredentialsPanel } from "../src/pages/VaultsIndex.ts"
import { choose, mountView, stubApi, submit, type } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it("adds a write-only credential and uses its ID when saving an Agent", async () => {
	const keys = new Map<string, { id: string; provider: string; display_name: string }>()
	const key = "provider-test-key"
	const date = "2026-11-30T00:00:00.000Z"
	const current: JsonAgent = {
		type: "agent",
		harness: "pi",
		id: "agent_fixture",
		name: "Reports",
		version: 2,
		model: { id: "fixture-model" },
		system: null,
		description: null,
		mcp_servers: [],
		tools: [],
		created_at: date,
		updated_at: date,
		archived_at: null,
	}
	const sent = stubApi(({ method, path, body }) => {
		if (method === "POST" && path === "/v1/agents/" + current.id) {
			return { body: { ...current, version: 3 } }
		}
		if (method === "PUT" && path.startsWith("/v1/provider_credentials/")) {
			const id = path.split("/").at(-1) ?? ""
			const { provider, display_name } = body as { provider: string; display_name: string }
			const row = { id, provider, display_name }
			keys.set(id, row)
			return { body: row }
		}
		if (method !== "GET" || path !== "/v1/provider_credentials") {
			throw new Error(`Unexpected request ${method} ${path}`)
		}
		return {
			body: {
				data: Array.from(keys.values(), (row) => ({
					...row,
					type: "provider_credential",
					created_at: date,
					key: "unexpected fixture field",
				})),
			},
		}
	})
	const vault = await mountView("/vaults", (container) =>
		BrowserHost.mountEffect(ProviderCredentialsPanel, Effect.succeed({}), container),
	)
	const name = await vault.findByLabelText<HTMLInputElement>("Credential name")
	await type(name, "Research")
	const input = vault.getByLabelText<HTMLInputElement>("API key")
	await type(input, key)
	await waitFor(() =>
		expect(vault.getByRole("button", { name: "Add credential" })).toHaveProperty("disabled", false),
	)
	await submit(input.closest("form"))
	await vault.findByRole("button", { name: "Revoke Research" })
	await waitFor(() => expect(vault.getByLabelText("API key")).toHaveProperty("value", ""))
	expect(sent.filter(({ method }) => method === "PUT").map(({ body }) => body)).toEqual([
		{ display_name: "Research", provider: "openai", key },
	])
	expect(vault.container.textContent).not.toContain(key)
	expect(vault.container.textContent).not.toContain("unexpected fixture field")
	expect(await listProviderCredentials(new AbortController().signal)).toEqual([...keys.values()])

	const form = await mountView("/agents/" + current.id, (container) =>
		BrowserHost.mountEffect(AgentForm, Effect.succeed({ current }), container),
	)
	const option = await form.findByRole<HTMLOptionElement>("option", { name: "Research · OpenAI" })
	await choose(form.getByLabelText<HTMLSelectElement>("Model credential"), option.value)
	await submit(form.container.querySelector("form"))
	expect(sent.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
		{
			version: current.version,
			model: { id: current.model.id, provider_credential_id: option.value },
		},
	])
	expect(form.container.textContent).not.toContain(key)
})
