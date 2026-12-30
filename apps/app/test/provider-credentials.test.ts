// @vitest-environment happy-dom

import { CATALOG_PROVIDERS } from "@checkfu/pi/catalog-providers"
import type { JsonAgent } from "@checkfu/sdk/client"
import { HOST_CREDENTIAL_PROVIDER } from "@checkfu/sdk/Schemas"
import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER, DASHBOARD_SCOPE_REQUEST } from "../session-scope.ts"
import { listProviderCredentials } from "../src/model-provider-credentials.ts"
import { providerNames } from "../src/model-provider-names.ts"
import { AgentForm } from "../src/pages/AgentForm.ts"
import { ProviderCredentialsPanel } from "../src/pages/Models.ts"
import { choose, click, mountView, settle, stubApi, submit, type } from "./native-dom.ts"

beforeAll(async () => {
	await import("../src/pages/ProviderCredentialForm.ts")
	await import("../src/pages/ProviderKeyReplacement.ts")
})
afterEach(() => vi.unstubAllGlobals())

it("offers exactly the providers the API saves a key for", () => {
	expect([...providerNames.keys()].sort()).toEqual(
		[...CATALOG_PROVIDERS.keys(), HOST_CREDENTIAL_PROVIDER].sort(),
	)
})

it("stops reading provider credentials before requesting the same page twice", async () => {
	const pages = ["a", "b", "a"]
	const sent = stubApi(() => ({ body: { data: [], next_page: pages.shift() ?? null } }))
	await expect(listProviderCredentials(new AbortController().signal)).rejects.toThrow(/page/i)
	expect(sent).toHaveLength(3)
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
		draft: null,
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
		if (method === "GET" && path === "/v1/auth/verify") {
			return { body: { role: "admin" } }
		}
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
	const vault = await mountView("/models", (container) =>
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
	expect(await listProviderCredentials(new AbortController().signal)).toEqual(
		Array.from(keys.values(), (row) => ({ ...row, provider_label: providerLabel })),
	)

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
	const vault = await mountView("/models", (container) =>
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

describe("replacing a saved key", () => {
	type Answer = { readonly status?: number; readonly body: unknown }
	const research = { id: "pcrd_" + "a".repeat(32), provider: "openai", display_name: "Research" }
	const path = `/v1/provider_credentials/${research.id}`
	const open = async (
		role: string | undefined,
		answers: Array<Answer | Promise<Answer> | Error>,
		{ failAccessOnce = false } = {},
	) => {
		const sent = stubApi((request) => {
			if (request.path === "/v1/auth/verify") {
				if (failAccessOnce) {
					failAccessOnce = false
					return { status: 503, body: { error: { message: "Unavailable" } } }
				}
				return { body: role === undefined ? {} : { role } }
			}
			if (request.method === "GET") {
				return { body: { data: [research], next_page: null } }
			}
			const answer = answers.shift()
			if (answer === undefined || answer instanceof Error) {
				throw answer ?? new Error(`Unexpected request ${request.method} ${request.path}`)
			}
			return answer
		})
		const page = await mountView("/models", (container) =>
			BrowserHost.mountEffect(ProviderCredentialsPanel, Effect.succeed({}), container),
		)
		await page.findByText("Research · OpenAI")
		const changes = () =>
			sent
				.filter(({ method }) => method !== "GET")
				.map(({ method, path, body }) => [method, path, body])
		return { page, changes }
	}
	const enter = async (page: Awaited<ReturnType<typeof open>>["page"], key: string) => {
		await click(await page.findByRole("button", { name: "Replace key of Research · OpenAI" }))
		const field = await page.findByLabelText<HTMLInputElement>("New API key for Research · OpenAI")
		expect(field.type).toBe("password")
		await type(field, key)
		return field
	}

	it("puts the new key under the same credential and keeps it nowhere on the page", async () => {
		const { page, changes } = await open(undefined, [{ body: research }])
		const field = await enter(page, "new-fixture-key")
		await submit(field.closest("form"))
		await page.findByText("The key of Research was replaced.")
		expect(document.activeElement).toBe(
			page.getByRole("button", { name: "Replace key of Research · OpenAI" }),
		)
		expect(changes()).toEqual([["POST", path, { key: "new-fixture-key" }]])
		expect(page.queryByLabelText("New API key for Research · OpenAI")).toBeNull()
		expect(page.container.innerHTML).not.toContain("new-fixture-key")
		for (const storage of [localStorage, sessionStorage]) {
			expect(JSON.stringify(Object.entries(storage))).not.toContain("new-fixture-key")
		}
		expect(field.isConnected).toBe(false)
		expect((await enter(page, "")).value).toBe("")
	})

	it("sends the same key once more when the answer is lost, and says why a key was refused", async () => {
		const refusal = "OpenAI refused this key."
		const { page, changes } = await open("admin", [
			new Error("connection lost"),
			{ status: 400, body: { error: { type: "invalid_request_error", message: refusal } } },
		])
		const field = await enter(page, "bad-fixture-key")
		await submit(field.closest("form"))
		await page.findByText(refusal)
		expect(changes()).toHaveLength(2)
		await click(page.getByRole("button", { name: "Cancel" }))
		expect(page.queryByText(refusal)).toBeNull()
		expect(document.activeElement).toBe(
			page.getByRole("button", { name: "Replace key of Research · OpenAI" }),
		)
	})

	it("keeps the form while the key is saved, and the other actions wait", async () => {
		const answer = Promise.withResolvers<{ readonly body: unknown }>()
		const { page, changes } = await open("owner", [answer.promise])
		const field = await enter(page, "slow-fixture-key")
		await submit(field.closest("form"))
		await page.findByRole("button", { name: "Saving…" })
		for (const name of ["Revoke Research · OpenAI", "Replace key of Research · OpenAI", "Cancel"]) {
			const button = page.getByRole<HTMLButtonElement>("button", { name })
			expect(button.matches(":disabled")).toBe(true)
			await click(button)
		}
		expect(page.queryByText(/will lose access/u)).toBeNull()
		answer.resolve({ body: research })
		await page.findByText("The key of Research was replaced.")
		expect(changes()).toHaveLength(1)
		expect(
			page.getByRole<HTMLButtonElement>("button", { name: "Revoke Research · OpenAI" }).disabled,
		).toBe(false)
	})

	it.each([
		["an ended sign-in", { status: 401, body: null }, "Sign in again, then save the key."],
		[
			"the API's own 401",
			{ status: 401, body: { error: { type: "authentication_error", message: "Key expired." } } },
			"Key expired.",
		],
	])("names %s and keeps the form", async (_name, answer, text) => {
		const { page } = await open("admin", [answer])
		const field = await enter(page, "typed-fixture-key")
		await submit(field.closest("form"))
		await page.findByText(text)
		expect(field.isConnected).toBe(true)
	})

	it("restores key replacement when an admin retries a failed access check", async () => {
		const { page, changes } = await open("admin", [], { failAccessOnce: true })
		const retry = await page.findByRole("button", { name: "Retry access check" })
		expect(page.queryByRole("button", { name: /Replace key/u })).toBeNull()
		expect(page.queryByRole("button", { name: /Revoke/u })).toBeNull()
		expect(page.queryByLabelText("API key")).toBeNull()
		await click(retry)
		await page.findByLabelText("API key")
		await page.findByRole("button", { name: "Revoke Research · OpenAI" })
		await page.findByRole("button", { name: "Replace key of Research · OpenAI" })
		expect(changes()).toEqual([])
	})

	it.each(["viewer", "member"])("offers it to no %s", async (role) => {
		const { page } = await open(role, [])
		await settle()
		expect(page.queryByRole("button", { name: /Replace key/u })).toBeNull()
		expect(page.queryByRole("button", { name: /Revoke/u })).toBeNull()
		expect(page.queryByLabelText("API key")).toBeNull()
	})
})

const date = "2026-11-30T00:00:00.000Z"
interface StoredRow {
	readonly id: string
	readonly provider: string
	readonly display_name: string
	readonly source: string
	readonly base_url: string | null
	readonly format: string | null
}
const stored = (row: StoredRow) => ({
	type: "provider_credential",
	metadata: {},
	created_at: date,
	updated_at: date,
	...row,
})
const mixed = [
	stored({
		id: "pcrd_" + "1".repeat(32),
		provider: "openai",
		display_name: "Curated",
		source: "curated",
		base_url: null,
		format: null,
	}),
	stored({
		id: "pcrd_" + "2".repeat(32),
		provider: "indexed-lab",
		display_name: "Indexed",
		source: "indexed",
		base_url: "https://api.indexed-lab.test/v1",
		format: "openai-completions",
	}),
	stored({
		id: "pcrd_" + "3".repeat(32),
		provider: "acme",
		display_name: "Described",
		source: "custom",
		base_url: "https://llm.acme.test/v1",
		format: "anthropic-messages",
	}),
	stored({
		id: "pcrd_" + "4".repeat(32),
		provider: "later",
		display_name: "Future",
		source: "federated",
		base_url: null,
		format: null,
	}),
	{ id: "not-a-credential", provider: 7 },
	null,
]

it("lists curated, indexed, described and unknown credentials together", async () => {
	const current: JsonAgent = {
		type: "agent",
		metadata: {},
		draft: null,
		id: "agent_fixture",
		name: "Reports",
		version: 2,
		model: { id: "openai/fixture-model" },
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
	const sent = stubApi(({ method, path }) => {
		if (method === "GET" && path === "/v1/auth/verify") {
			return { body: { role: "admin" } }
		}
		if (method === "GET" && path === "/auth/session") {
			return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-scope" } }
		}
		if (method === "GET" && path === "/v1/provider_credentials?limit=100") {
			return { body: { data: mixed, next_page: null } }
		}
		if (method === "GET" && path.startsWith("/v1/models")) {
			return {
				body: { data: [{ type: "model", id: "acme/model-x" }], next_page: null },
			}
		}
		if (method === "POST" && path === "/v1/agents/" + current.id) {
			return { body: { ...current, version: 3 } }
		}
		throw new Error(`Unexpected request ${method} ${path}`)
	})
	const vault = await mountView("/models", (container) =>
		BrowserHost.mountEffect(ProviderCredentialsPanel, Effect.succeed({}), container),
	)
	for (const name of [
		"Curated · OpenAI",
		"Indexed · indexed-lab (indexed)",
		"Described · acme (custom, llm.acme.test)",
		"Future · unknown provider",
	]) {
		await vault.findByRole("button", { name: `Revoke ${name}` })
	}
	expect(vault.getAllByRole("button", { name: /^Revoke / })).toHaveLength(4)
	expect(vault.queryByText(/could not be loaded/u)).toBeNull()

	const form = await mountView("/agents/" + current.id, (container) =>
		BrowserHost.mountEffect(AgentForm, Effect.succeed({ current }), container),
	)
	const option = await form.findByRole<HTMLOptionElement>("option", {
		name: "Described · acme (custom, llm.acme.test)",
	})
	const model = form.getByLabelText<HTMLInputElement>("Model")
	model.focus()
	await waitFor(() =>
		expect(
			form.container.querySelector('#agent-model-suggestions option[value="acme/model-x"]'),
		).not.toBeNull(),
	)
	await type(model, "acme/model-x")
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
				model: { id: "acme/model-x", provider_credential_id: "pcrd_" + "3".repeat(32) },
			},
		]),
	)
})

it("describes a provider of the workspace's own", async () => {
	const key = "described-provider-key"
	const saved: Array<unknown> = []
	const sent = stubApi(({ method, path, body }) => {
		if (method === "GET") {
			return { body: { data: saved, next_page: null } }
		}
		if (method === "POST" && path === "/v1/provider_credentials") {
			const { provider, display_name } = body as { provider: string; display_name: string }
			if (provider === "openai") {
				return {
					status: 400,
					body: {
						type: "error",
						error: { type: "invalid_request_error", message: "Refused by the API." },
					},
				}
			}
			const row = stored({
				id: "pcrd_" + "5".repeat(32),
				provider,
				display_name,
				source: "custom",
				base_url: "https://llm.acme.test/v1",
				format: "openai-responses",
			})
			saved.push(row)
			return { status: 201, body: row }
		}
		throw new Error(`Unexpected request ${method} ${path}`)
	})
	const vault = await mountView("/models", (container) =>
		BrowserHost.mountEffect(ProviderCredentialsPanel, Effect.succeed({}), container),
	)
	await type(await vault.findByLabelText<HTMLInputElement>("Credential name"), "Own")
	await type(vault.getByLabelText<HTMLInputElement>("API key"), key)
	await submit(vault.getByLabelText("API key").closest("form"))
	await vault.findByText("Refused by the API.")

	await choose(vault.getByLabelText<HTMLSelectElement>("Provider"), "(other)")
	const providerId = await vault.findByLabelText<HTMLInputElement>("Provider ID")
	await type(providerId, "openai")
	await type(vault.getByLabelText<HTMLInputElement>("Provider name"), "Acme")
	await type(vault.getByLabelText<HTMLInputElement>("Base URL"), "http://llm.acme.test/v1")
	await choose(vault.getByLabelText<HTMLSelectElement>("Format"), "openai-responses")
	await type(vault.getByLabelText<HTMLInputElement>("Key header"), "x-api-key")
	const form = providerId.closest("form")
	await submit(form)
	await vault.findByText(/already defined/u)
	await type(providerId, "acme")
	await submit(form)
	await vault.findByText(/public HTTPS address/u)
	await type(vault.getByLabelText<HTMLInputElement>("Base URL"), "https://llm.acme.test/v1")
	await submit(form)
	await vault.findByRole("button", { name: "Revoke Own · acme (custom, llm.acme.test)" })
	expect(
		sent
			.filter(({ method, path }) => method === "POST" && path === "/v1/provider_credentials")
			.map(({ body }) => body),
	).toEqual([
		{ provider: "openai", display_name: "Own", key },
		{
			provider: "acme",
			display_name: "Own",
			key,
			definition: {
				name: "Acme",
				base_url: "https://llm.acme.test/v1",
				format: "openai-responses",
				auth: { type: "header", name: "x-api-key" },
			},
		},
	])
})
