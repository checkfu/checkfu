// @vitest-environment happy-dom
import { waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import {
	choose,
	click,
	mountRoute,
	refreshFromVisibility,
	settle,
	stubApi,
	submit,
	type,
} from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

const key = `pcrd_${"a".repeat(32)}`

interface Model {
	readonly id: string
	readonly provider_credential_id: string | null
}

interface Facts {
	readonly unusable_reason?: string
	readonly retires_on?: string
	readonly replaced_by?: string
}

interface Setup {
	readonly verified?: unknown
	readonly refusal?: string
	/** Holds the answer to a change until it settles. */
	readonly answer?: Promise<void>
	/** Refuses to read the workspace again once it has changed. */
	readonly unread?: boolean
	readonly main?: Model
	/** The names the server lists of what it can do. */
	readonly capabilities?: ReadonlyArray<string>
	/** What the API says of a model by its ID; it knows no other. */
	readonly facts?: Readonly<Record<string, Facts>>
}

const open = async ({
	verified = {},
	refusal,
	answer,
	unread,
	main,
	capabilities = ["workspace_models"],
	facts = { "openai/gpt-6": {} },
}: Setup = {}) => {
	let changed = false
	let workspace: Record<"default_model" | "default_fast_model", Model | null> = {
		default_model: main ?? { id: "openai/gpt-6", provider_credential_id: null },
		default_fast_model: null,
	}
	const sent = stubApi(async ({ method, path, body }) => {
		const { pathname } = new URL(path, "https://dashboard.test")
		if (pathname === "/v1/auth/verify") {
			return { body: verified }
		}
		if (pathname === "/v1/capabilities") {
			return { body: { type: "capabilities", revision: null, capabilities, limits: {} } }
		}
		if (pathname === "/v1/models") {
			return { body: { data: [], next_page: null } }
		}
		if (pathname.startsWith("/v1/models/")) {
			const found = facts[decodeURIComponent(pathname.slice("/v1/models/".length))]
			return found === undefined
				? { status: 404, body: { error: { type: "not_found_error", message: "Not found." } } }
				: { body: { unusable_reason: null, ...found } }
		}
		if (pathname === "/v1/provider_credentials") {
			return {
				body: {
					data: [{ id: key, provider: "groq", display_name: "Team", source: "curated" }],
					next_page: null,
				},
			}
		}
		if (pathname === "/auth/session") {
			return { status: 204, body: null }
		}
		if (method === "GET" && pathname !== "/v1/workspaces/ws_default") {
			return { body: { data: [], next_page: null } }
		}
		if (pathname !== "/v1/workspaces/ws_default") {
			throw new Error(`Unexpected request ${method} ${path}`)
		}
		if (method === "GET" && changed && unread === true) {
			return { status: 500, body: { error: { type: "api_error", message: "Not read." } } }
		}
		if (method === "POST") {
			await answer
			changed = true
			if (refusal !== undefined) {
				return { status: 403, body: { error: { type: "permission_error", message: refusal } } }
			}
			const change = body as Record<string, { id: string; provider_credential_id?: string } | null>
			workspace = {
				...workspace,
				...Object.fromEntries(
					Object.entries(change).map(([name, model]) => [
						name,
						model === null ? null : { provider_credential_id: null, ...model },
					]),
				),
			}
		}
		return { body: workspace }
	})
	const view = await mountRoute("/models")
	const form = async (name: string) => {
		const element = await view.findByRole<HTMLFormElement>("form", { name }, { timeout: 10_000 })
		return { element, ...within(element) }
	}
	return {
		view,
		form,
		change: (model: Model) => {
			workspace = { ...workspace, default_model: model }
		},
		reads: () =>
			sent.filter(({ method, path }) => method === "GET" && path.startsWith("/v1/workspaces/"))
				.length,
		changes: () => sent.filter(({ method }) => method === "POST").map(({ body }) => body),
	}
}

it.each([
	["scoped key", { permissions: { workspace_default_models_write: false } }],
	["owner", { role: "owner", permissions: { workspace_default_models_write: false } }],
	["legacy member", { role: "member" }],
	["legacy viewer", { role: "viewer" }],
] as const)("shows workspace defaults read-only to a %s", async (_, verified) => {
	const { form, changes } = await open({ verified })
	const main = await form("Default model")
	await settle()
	expect(main.getByLabelText<HTMLInputElement>("Default model").value).toBe("openai/gpt-6")
	expect(main.getByLabelText<HTMLInputElement>("Default model").disabled).toBe(true)
	expect(main.getByLabelText<HTMLSelectElement>("Model credential").disabled).toBe(true)
	expect(main.queryByText("Save")).toBeNull()
	await submit(main.element)
	expect(changes()).toEqual([])
})
it("lets the root key edit defaults when the server gives permission", async () => {
	const { form } = await open({
		verified: { permissions: { workspace_default_models_write: true } },
	})
	const main = await form("Default model")
	await waitFor(() =>
		expect(main.getByLabelText<HTMLInputElement>("Default model").disabled).toBe(false),
	)
	expect(main.getByText("Save")).toBeDefined()
})
it("changes one default model with its key, and clears the other", async () => {
	const { form, changes } = await open()
	const fast = await form("Fast model")
	expect(fast.getByLabelText("Fast model")).toHaveProperty("value", "")
	expect(fast.queryByLabelText("Model credential")).toBeNull()
	await type(fast.getByLabelText<HTMLInputElement>("Fast model"), " groq/quick ")
	await choose(await fast.findByLabelText<HTMLSelectElement>("Model credential"), key)
	await submit(fast.element)
	const saved = await fast.findByText("Saved.")
	await waitFor(() => expect(document.activeElement).toBe(saved))

	const main = await form("Default model")
	const input = main.getByLabelText<HTMLInputElement>("Default model")
	expect(input.value).toBe("openai/gpt-6")
	expect(main.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true)
	await type(input, "")
	await submit(main.element)
	await main.findByText("Saved.")
	expect(changes()).toEqual([
		{ default_fast_model: { id: "groq/quick", provider_credential_id: key } },
		{ default_model: null },
	])
})

it("shows a default the model list no longer has, and leaves it alone when the other one changes", async () => {
	const { form, changes } = await open()
	const main = await form("Default model")
	expect(main.getByLabelText("Default model")).toHaveProperty("value", "openai/gpt-6")
	main.getByText(/every agent whose model is workspace-default/u)
	const fast = await form("Fast model")
	await type(fast.getByLabelText<HTMLInputElement>("Fast model"), "groq/quick")
	await submit(fast.element)
	await fast.findByText("Saved.")
	expect(changes()).toEqual([{ default_fast_model: { id: "groq/quick" } }])
	expect(main.getByLabelText("Default model")).toHaveProperty("value", "openai/gpt-6")
	expect(main.queryByRole("alert")).toBeNull()
})

it("leaves out the default models of a server that does not offer them", async () => {
	const { view, reads } = await open({ capabilities: ["batch_runs"] })
	await view.findByText("The provider keys of this workspace.", {}, { timeout: 10_000 })
	await view.findByRole("heading", { name: "Model provider credentials" })
	expect(view.queryByRole("heading", { name: "Default models" })).toBeNull()
	expect(reads()).toBe(0)
})

it("shows why a change was refused and keeps what was typed", async () => {
	const refusal = "Only the deployment's root API key can change a workspace's default models."
	const { form } = await open({ refusal })
	const main = await form("Default model")
	const input = main.getByLabelText<HTMLInputElement>("Default model")
	await type(input, "openai/gpt-7")
	await submit(main.element)
	const reason = await main.findByText(refusal)
	await waitFor(() => expect(document.activeElement?.contains(reason)).toBe(true))
	expect(main.element.contains(document.activeElement)).toBe(true)
	expect(input.value).toBe("openai/gpt-7")
	await waitFor(() =>
		expect(main.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false),
	)
})

it.each([
	[
		"its provider has no credential",
		{ id: "openai/gpt-6", provider_credential_id: null },
		{ unusable_reason: "provider_not_configured" },
		/provider has no credential/u,
	],
	[
		"no list has it and its provider has no saved key",
		{ id: "openai/gpt-6", provider_credential_id: null },
		undefined,
		/not in the model list\. It may still run\. Check its ID, and that its provider has a credential\./u,
	],
	[
		"its saved key was revoked",
		{ id: "groq/quick", provider_credential_id: `pcrd_${"b".repeat(32)}` },
		{},
		/was revoked/u,
	],
	[
		"its provider stops serving it",
		{ id: "openai/gpt-6", provider_credential_id: null },
		{ retires_on: "2027-03-14", replaced_by: "gpt-7" },
		/^Retires on .*2027.* Use gpt-7 instead\.$/u,
	],
])("says next to a default model that %s, until another is typed", async (_, main, found, note) => {
	const { form } = await open({ main, facts: found === undefined ? {} : { [main.id]: found } })
	const shown = await form("Default model")
	await shown.findByText(note)
	await type(shown.getByLabelText<HTMLInputElement>("Default model"), "openai/gpt-7")
	await waitFor(() => expect(shown.queryByText(note)).toBeNull())
})

it("says nothing of a default model its provider's saved key may serve", async () => {
	const main = { id: "groq/unlisted", provider_credential_id: null }
	const { form } = await open({ main, facts: {} })
	const shown = await form("Default model")
	await shown.findByLabelText("Model credential")
	expect(shown.queryByRole("alert")).toBeNull()
})

it.each([
	["/vaults#workspace-default-models", "/models#workspace-default-models"],
	["/vaults#provider-credentials", "/models#provider-credentials"],
	[
		"/vaults?provider=anthropic#provider-credentials",
		"/models?provider=anthropic#provider-credentials",
	],
	["/vaults?connector=linear&provider=openai", "/vaults?connector=linear&provider=openai"],
	["/vaults", "/vaults"],
])("opens %s at %s", async (address, opened) => {
	stubApi(({ path }) => {
		const { pathname } = new URL(path, "https://dashboard.test")
		return pathname === "/auth/session"
			? { status: 204, body: null }
			: pathname.startsWith("/v1/workspaces/")
				? { body: { default_model: null, default_fast_model: null } }
				: { body: { data: [], next_page: null, prev_page: null } }
	})
	// The tests route in memory; the page reads the fragment from the window.
	window.history.replaceState(null, "", address)
	const page = await mountRoute(address)
	await page.findByRole("heading", {
		level: 1,
		name: opened.startsWith("/models") ? "Models" : "Vaults",
	})
	await waitFor(() => {
		const { url, hash } = page.location()
		expect(url + hash).toBe(opened)
	})
	if (opened === "/vaults") {
		expect(page.getByRole("link", { name: "Models page" }).getAttribute("href")).toBe("/models")
	}
})

it("asks before an unsaved default model is left, and leaves once it is discarded", async () => {
	const { form, view } = await open()
	const main = await form("Default model")
	const input = main.getByLabelText<HTMLInputElement>("Default model")
	await type(input, "openai/gpt-7")
	void view.navigate("/usage")
	await click(await view.findByRole("button", { name: "Keep editing", hidden: true }))
	expect(input.value).toBe("openai/gpt-7")
	expect(view.location().url).toBe("/models")
	void view.navigate("/usage")
	await click(await view.findByRole("button", { name: "Discard and leave", hidden: true }))
	await waitFor(() => expect(view.location().url).toBe("/usage"))
})

it("does not say Saved beside a default model that sessions cannot run on", async () => {
	const { form } = await open({
		facts: { "openai/gpt-7": { unusable_reason: "provider_not_configured" } },
	})
	const main = await form("Default model")
	await type(main.getByLabelText<HTMLInputElement>("Default model"), "openai/gpt-7")
	await submit(main.element)
	await main.findByText(/provider has no credential/u)
	expect(main.queryByText("Saved.")).toBeNull()
})

it.each([
	["", false],
	[", though the workspace cannot be read again", true],
])("leaves a default model once it is saved, and asks nothing more%s", async (_, unread) => {
	const { promise: answer, resolve } = Promise.withResolvers<void>()
	const { form, view, changes } = await open({ answer, unread })
	const main = await form("Default model")
	await type(main.getByLabelText<HTMLInputElement>("Default model"), "openai/gpt-7")
	await submit(main.element)
	void view.navigate("/usage")
	await view.findByRole("button", { name: "Keep editing", hidden: true })
	resolve()
	await waitFor(() => expect(view.location().url).toBe("/usage"))
	expect(view.queryByRole("dialog", { hidden: true })).toBeNull()
	expect(changes()).toHaveLength(1)
})

it("takes over a default model that was changed elsewhere, and asks nothing on leaving", async () => {
	const { form, view, change, reads } = await open()
	const main = await form("Default model")
	const input = main.getByLabelText<HTMLInputElement>("Default model")
	change({ id: "groq/quick", provider_credential_id: key })
	await refreshFromVisibility()
	await waitFor(() => expect(input.value).toBe("groq/quick"))
	expect(main.getByLabelText("Model credential")).toHaveProperty("value", key)
	expect(main.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true)

	const before = reads()
	await type(input, "openai/gpt-7")
	await submit(main.element)
	await main.findByText("Saved.")
	await waitFor(() => expect(reads()).toBeGreaterThan(before))
	change({ id: "groq/quick", provider_credential_id: key })
	await refreshFromVisibility()
	await waitFor(() => expect(input.value).toBe("groq/quick"))
	expect(main.queryByText("Saved.")).toBeNull()
	void view.navigate("/usage")
	await waitFor(() => expect(view.location().url).toBe("/usage"))
})

it("keeps what was typed when the default model is changed elsewhere", async () => {
	const { form, view, change, reads } = await open()
	const main = await form("Default model")
	const input = main.getByLabelText<HTMLInputElement>("Default model")
	await type(input, "openai/gpt-7")
	const before = reads()
	change({ id: "groq/quick", provider_credential_id: null })
	await refreshFromVisibility()
	await waitFor(() => expect(reads()).toBeGreaterThan(before))
	await settle()
	expect(input.value).toBe("openai/gpt-7")
	expect(main.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false)
	void view.navigate("/usage")
	await view.findByRole("button", { name: "Keep editing", hidden: true })
	expect(view.location().url).toBe("/models")
})
