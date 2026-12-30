// @vitest-environment happy-dom
import { pickWhileUploading } from "./saved-file-upload.ts"
import type {
	JsonAgent,
	JsonArtifact,
	JsonMemoryStore,
	JsonVault,
	JsonVaultCredential,
} from "@checkfu/sdk/client"
import {
	MAX_MACHINE_CREDENTIALS,
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_SESSION_VAULTS,
	MAX_TITLE_LENGTH,
} from "@checkfu/sdk/Limits"
import { BrowserHost } from "effect/ui/html"
import { within } from "@testing-library/dom"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NewSession } from "../src/pages/NewSession.ts"
// The page loads these fields on demand; loading them here keeps that out of the first test's waits.
import "../src/pages/WorkspaceCredentialOptions.ts"
import {
	button,
	click,
	flush,
	mountRoute,
	mountView,
	refreshFromVisibility,
	settle,
	stubApi,
	submit,
	type,
} from "./native-dom.ts"

const noResults = {
	runs: 0,
	completed: 0,
	completion_95: null,
	p50_duration_ms: null,
	cost_micro_usd: 0,
	unpriced_requests: 0,
}

const AT = "2026-11-24T00:00:00.000Z"

const agent: JsonAgent = {
	type: "agent",
	metadata: {},
	draft: null,
	id: "agent_1",
	version: 1,
	name: "Triage",
	model: { id: "claude-sonnet-5-5" },
	system: null,
	description: null,
	mcp_servers: [{ type: "url", name: "github", url: "https://mcp.github.com/mcp" }],
	skills: [],
	subagents: null,
	tools: [],
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

const vault = (id: string): JsonVault => ({
	id,
	type: "vault",
	metadata: {},
	display_name: `Vault ${id}`,
	custody: { storing: 0, held: 1, erasing: 0 },
	created_at: AT,
	updated_at: AT,
	archived_at: null,
})

const credential = (id: string, vaultId: string): JsonVaultCredential => ({
	id,
	type: "vault_credential",
	metadata: {},
	vault_id: vaultId,
	display_name: `Credential ${id}`,
	auth: {
		type: "static_secret",
		scope: { match: "exact", targets: ["https://mcp.github.com/mcp"] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	},
	custody: "held",
	created_at: AT,
	updated_at: AT,
	archived_at: null,
})

const bearerScope = (scope: {
	readonly match: "exact" | "prefix"
	readonly targets: ReadonlyArray<string>
}): Extract<JsonVaultCredential["auth"], { type: "static_secret" }> => ({
	type: "static_secret",
	scope,
	send: { type: "header", name: "Authorization", value: "Bearer {token}" },
})

const notes: JsonMemoryStore = {
	type: "memory_store",
	metadata: {},
	id: "mstore_notes",
	name: "Notes",
	description: "",
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}
const report: JsonArtifact = {
	type: "artifact",
	id: "art_report",
	name: "Report",
	version: 2,
	made_from: null,
	file_count: 0,
	total_bytes: 0,
	files: [],
	created_at: AT,
	updated_at: AT,
}

const page = (data: ReadonlyArray<unknown>) => ({ data, next_page: null })

const server = (authentication?: {
	readonly createSession: Parameters<typeof stubApi>[0]
	readonly signIn: () => void
}) => {
	const fileId = "file_selected"
	const state = {
		role: "root",
		roleReady: undefined as Promise<void> | undefined,
		vaults: [vault("vlt_work"), vault("vlt_personal")],
		credentials: new Map([
			["vlt_work", [credential("vcrd_work", "vlt_work")]],
			["vlt_personal", [credential("vcrd_personal", "vlt_personal")]],
		]),
		agent,
		pinnedOwner: undefined as JsonAgent | undefined,
		pinnedOwnerRead: undefined as Promise<{ status?: number; body: unknown }> | undefined,
		paginateResources: false,
		others: [] as ReadonlyArray<JsonAgent>,
		failing: new Set<string>(),
		failingLists: new Set<string>(),
		vaultsDown: false,
		vaultsNext: undefined as ReadonlyArray<JsonVault> | undefined,
		vaultsNextDown: false,
		vaultsNextReady: undefined as Promise<void> | undefined,
		memoryStores: [notes],
		artifacts: [report],
		fileStatus: 200,
		createStatus: 201,
		lostCreates: 0,
		mountListsDown: false,
		goneLists: new Set<string>(),
		existing: {
			memoryStores: [notes],
			artifacts: [report],
			vaults: [vault("vlt_work"), vault("vlt_personal")],
			credentials: [
				credential("vcrd_work", "vlt_work"),
				credential("vcrd_personal", "vlt_personal"),
			],
		},
	}
	const gone = { status: 404, body: { error: { type: "not_found_error", message: "Not found." } } }
	const down = { status: 503, body: { error: { type: "api_error", message: "Unavailable." } } }
	const sent = stubApi((request) => {
		const { method, path } = request
		if (path === "/v1/auth/verify") {
			const reply =
				state.role === "failed"
					? down
					: {
							body: {
								type: "authentication_verified",
								...(state.role === "root" ? {} : { role: state.role }),
							},
						}
			return state.roleReady?.then(() => reply) ?? reply
		}
		if (method === "POST" && authentication !== undefined) {
			if (path === "/auth/sign-in") {
				authentication.signIn()
				return { status: 204, body: null }
			}
			if (path === "/v1/sessions") {
				return authentication.createSession(request)
			}
		}
		if (method === "POST") {
			if (state.createStatus === 503) {
				return down
			}
			if (state.createStatus === 400) {
				return {
					status: 400,
					body: {
						error: {
							type: "invalid_request_error",
							code: "machine_credential_invalid",
							message: "The selected machine credential is no longer available.",
						},
					},
				}
			}
			if (state.lostCreates > 0) {
				state.lostCreates -= 1
				throw new TypeError("The create response was lost.")
			}
			if (state.createStatus === 404) {
				state.fileStatus = 404
				return {
					...gone,
					body: { error: { type: "not_found_error", message: "Saved file has been deleted." } },
				}
			}
			if (state.createStatus === 409) {
				return {
					status: 409,
					body: { error: { type: "invalid_request_error", message: "Agent is archived." } },
				}
			}
			return { status: state.createStatus, body: { id: "sesn_1", type: "session" } }
		}
		if (path === "/v1/sessions/sesn_1") {
			return { body: { id: "sesn_1", type: "session", status: "running" } }
		}
		if (path === `/v1/files/${fileId}`) {
			if (state.fileStatus === 401) {
				return {
					status: 401,
					body: { error: { type: "authentication_error", message: "Signed out." } },
				}
			}
			return state.fileStatus === 404
				? gone
				: { body: { type: "file", id: fileId, filename: "input.bin" } }
		}
		const mount = /^\/v1\/(memory_stores|artifacts)\/([^/?]+)$/u.exec(path)
		if (mount !== null) {
			const id = mount[2] ?? ""
			if (state.failing.has(id)) {
				return down
			}
			const resources =
				mount[1] === "artifacts" ? state.existing.artifacts : state.existing.memoryStores
			const found = resources.find((resource) => resource.id === id)
			return found === undefined ? gone : { body: found }
		}
		const skill = /^\/v1\/artifacts\/([^/?]+)\/skill(?:\?version=(\d+))?$/u.exec(path)
		if (skill !== null) {
			const id = skill[1] ?? ""
			if (state.failing.has(id)) {
				return down
			}
			const artifact = state.existing.artifacts.find((item) => item.id === id)
			const version = skill[2] === undefined ? artifact?.version : Number(skill[2])
			return artifact === undefined || version === undefined || version > artifact.version
				? gone
				: { body: { ok: true, version, name: artifact.name, description: "A test skill." } }
		}
		if (path.startsWith("/v1/memory_stores") || path.startsWith("/v1/artifacts")) {
			const resources = path.startsWith("/v1/memory_stores") ? state.memoryStores : state.artifacts
			return state.mountListsDown ? down : { body: page(resources) }
		}
		const one = /^\/v1\/vaults\/([^/?]+)\/credentials\/([^/?]+)$/u.exec(path)
		if (one !== null) {
			if (state.failing.has(one[2] ?? "")) {
				return down
			}
			const found = state.existing.credentials.find((held) => held.id === one[2])
			return found === undefined ? gone : { body: found }
		}
		const held = /^\/v1\/vaults\/([^/?]+)\/credentials/u.exec(path)?.[1]
		if (held !== undefined) {
			if (state.failingLists.has(held)) {
				return down
			}
			if (state.goneLists.has(held)) {
				return gone
			}
			return { body: page(state.credentials.get(held) ?? []) }
		}
		const id = /^\/v1\/vaults\/([^/?]+)$/u.exec(path)?.[1]
		if (id !== undefined) {
			if (state.failing.has(id)) {
				return down
			}
			const found = state.existing.vaults.find((vault) => vault.id === id)
			return found === undefined ? gone : { body: found }
		}
		if (path.startsWith("/v1/vaults")) {
			if (path.includes("page=vaults-next")) {
				return Promise.resolve(state.vaultsNextReady).then(() =>
					state.vaultsNextDown ? down : { body: page(state.vaultsNext ?? []) },
				)
			}
			return state.vaultsDown
				? down
				: {
						body: {
							data: state.vaults,
							next_page: state.vaultsNext === undefined ? null : "vaults-next",
						},
					}
		}
		if (path.startsWith("/v1/environments")) {
			const environment = (id: string, name: string) => ({
				id,
				type: "environment",
				name,
				archived_at: null,
				version: 1,
			})
			if (state.paginateResources) {
				return path.includes("page=next")
					? {
							body: page([
								environment("env_other_sameend", "   Default   "),
								environment("env_literal_label", "Default · env_first_sameend"),
								environment("env_blank_one", " "),
								environment("env_blank_two", "  "),
								environment("env_blank_literal", "· env_blank_one"),
							]),
						}
					: { body: { data: [environment("env_first_sameend", "Default")], next_page: "next" } }
			}
			return { body: page([environment("env_1", "Default")]) }
		}
		if (new URL(path, "https://dashboard.test").pathname === `/v1/agents/${state.agent.id}`) {
			const version = new URL(path, "https://dashboard.test").searchParams.get("version")
			return version === null
				? (state.pinnedOwnerRead ?? { body: state.pinnedOwner ?? state.agent })
				: { body: { ...state.agent, version: Number(version) } }
		}
		if (
			new URL(path, "https://dashboard.test").pathname === "/v1/agents" &&
			state.paginateResources
		) {
			return path.includes("page=next")
				? { body: page(state.others) }
				: { body: { data: [state.agent], next_page: "next" } }
		}
		const otherAgentId = /^\/v1\/agents\/([^/?]+)/u.exec(path)?.[1]
		if (otherAgentId !== undefined) {
			const found = state.others.find(({ id }) => id === otherAgentId)
			return found === undefined ? gone : { body: found }
		}
		return { body: page([state.agent, ...state.others]) }
	})
	return { state, fileId, sent, started: () => sent.filter((request) => request.method === "POST") }
}

const open = async (fileId?: string, initialAgent?: JsonAgent, testAccounts?: string) => {
	const props = {
		...(testAccounts === undefined ? {} : { mcp_accounts: testAccounts }),
		...(fileId === undefined ? {} : { file: fileId }),
		...(initialAgent === undefined
			? {}
			: { agent: initialAgent.id, agent_version: String(initialAgent.version) }),
	}
	const mounted = await mountView("/sessions/new", (container) =>
		BrowserHost.mountEffect(NewSession, props, container),
	)
	await mounted.findByRole("heading", { name: "New session" })
	await settle()
	return mounted
}

it("retries workspace verification and preserves the draft across failed and read-only refreshes", async () => {
	const { state, started } = server()
	state.role = "failed"
	const mounted = await open()
	const { container } = mounted
	try {
		const retry = () => mounted.findByRole("button", { name: "Retry access check" })
		await retry()
		expect(container.querySelector("textarea")).toBeNull()
		state.role = "member"
		await click(await retry())
		const task = await mounted.findByRole("textbox", { name: "Task" })
		await type(container.querySelector("textarea"), "Do not lose my task")
		await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
		state.role = "failed"
		const pending = Promise.withResolvers<void>()
		state.roleReady = pending.promise
		await refreshFromVisibility()
		await mounted.findByText("Checking workspace access…")
		expect(button(container, START).disabled).toBe(true)
		pending.resolve()
		await retry()
		expect(button(container, START).disabled).toBe(true)
		await submit(container.querySelector("form"))
		expect(started()).toEqual([])
		state.role = "viewer"
		await click(await retry())
		await mounted.findByText(/ask a workspace administrator for member access/u)
		expect(button(container, START).disabled).toBe(true)
		state.role = "root"
		await refreshFromVisibility()
		await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
		expect(container.querySelector("textarea")).toBe(task)
		expect(task).toHaveProperty("value", "Do not lose my task")
		await submit(container.querySelector("form"))
		await vi.waitFor(() => expect(started()).toHaveLength(1))
	} finally {
		await mounted.unmount()
	}
})

it("prefills the exact test account without admitting its whole Vault", async () => {
	const { state, started } = server()
	const selected = credential("vcrd_picked", "vlt_work")
	state.credentials.set(selected.vault_id, [selected, credential("vcrd_other", "vlt_work")])
	state.existing.credentials = [selected]
	const pinned = { ...state.agent, version: 2 }
	const mounted = await open(
		undefined,
		pinned,
		JSON.stringify([{ server: "github", vault_id: selected.vault_id, credential_id: selected.id }]),
	)
	try {
		await vi.waitFor(() => expect(credentialSelect(mounted.container).value).toBe(selected.id))
		await vi.waitFor(() => expect(button(mounted.container, START).disabled).toBe(false))
		await submit(mounted.container.querySelector("form"))
		await vi.waitFor(() =>
			expect(started()[0]?.body).toEqual({
				agent: { type: "agent", id: pinned.id, version: 2 },
				environment_id: "env_1",
				title: null,
				mcp_server_credentials: [{ mcp_server_name: "github", credential_id: selected.id }],
			}),
		)
	} finally {
		await mounted.unmount()
	}
})

it("keeps the selected Memory store, Artifact version and test account when removing a carried File", async () => {
	const { fileId, state, started } = server()
	const props = {
		file: fileId,
		agent: state.agent.id,
		agent_version: String(state.agent.version),
		environment: "env_1",
		memory_store: notes.id,
		artifact: report.id,
		artifact_version: String(report.version),
		mcp_accounts: JSON.stringify([
			{ server: "github", vault_id: "vlt_work", credential_id: "vcrd_work" },
		]),
	}
	const page = await mountView("/sessions/new?" + new URLSearchParams(props), (container) =>
		BrowserHost.mountEffect(NewSession, props, container),
	)
	try {
		const remove = await page.findByRole("button", { name: "Remove file", hidden: true })
		await click(remove)
		await vi.waitFor(() => {
			const search = new URL(page.location().url, "https://dashboard.test").searchParams
			const { file: _, ...kept } = props
			expect(Object.fromEntries(search)).toEqual(kept)
		})
		expect(started()).toEqual([])
	} finally {
		await page.unmount()
	}
})

it("keeps the exact pinned retry until the Agent owner confirms archival", async () => {
	const api = server()
	api.state.agent = { ...agent, version: 3, mcp_servers: [] }
	const pinned = { ...api.state.agent, version: 2 }
	const replacement = {
		...api.state.agent,
		id: "agent_replacement",
		name: "Replacement",
		version: 5,
	}
	api.state.others = [replacement]
	const mounted = await open(undefined, pinned)
	try {
		const { container } = mounted
		const screen = within(container)
		const start = () => button(container, "Start session")
		const choice = screen.getByRole<HTMLSelectElement>("combobox", { name: "Agent" })
		await vi.waitFor(() => expect(start().disabled).toBe(false))
		expect(choice.selectedOptions[0]?.textContent).toContain("v2")

		api.state.createStatus = 503
		await submit(container.querySelector("form"))
		await vi.waitFor(() => expect(start().disabled).toBe(false))
		api.state.createStatus = 409
		api.state.pinnedOwner = { ...api.state.agent, archived_at: AT }
		await submit(container.querySelector("form"))
		await vi.waitFor(() => expect(screen.getByText(/Agent.*no longer available/i)).toBeTruthy())
		expect(start().disabled).toBe(true)
		const previous = api.started()
		expect(previous).toHaveLength(2)
		expect(previous[0]?.body).toMatchObject({ agent: { type: "agent", id: pinned.id, version: 2 } })
		expect(previous[1]?.body).toEqual(previous[0]?.body)
		const heldKey = previous[0]?.headers.get("idempotency-key")
		expect(heldKey).toBeTruthy()
		expect(previous[1]?.headers.get("idempotency-key")).toBe(heldKey)

		api.state.createStatus = 201
		await choose(choice, replacement.id)
		await vi.waitFor(() => expect(start().disabled).toBe(false))
		await submit(container.querySelector("form"))
		expect(api.started()[2]?.body).toMatchObject({
			agent: { type: "agent", id: replacement.id, version: 5 },
		})
		expect(api.started()[2]?.headers.get("idempotency-key")).not.toBe(heldKey)
	} finally {
		await mounted.unmount()
	}
})

it("waits for the current Agent lookup and lets the user recover from a failed check", async () => {
	const api = server()
	const lookup = Promise.withResolvers<{ status: number; body: unknown }>()
	api.state.agent = { ...agent, version: 3, mcp_servers: [] }
	api.state.pinnedOwnerRead = lookup.promise
	const pinned = { ...api.state.agent, version: 2 }
	const mounted = await open(undefined, pinned)
	try {
		const screen = within(mounted.container)
		const start = () => button(mounted.container, "Start session")
		await screen.findByText("Checking the Agent…")
		expect(start().disabled).toBe(true)
		await flush(async () =>
			lookup.resolve({
				status: 503,
				body: { error: { type: "api_error", message: "Unavailable." } },
			}),
		)
		const retry = await screen.findByRole<HTMLButtonElement>("button", {
			name: "Retry selected agent",
		})
		expect(start().disabled).toBe(true)
		expect(api.started()).toEqual([])
		api.state.pinnedOwnerRead = undefined
		await click(retry)
		await vi.waitFor(() => expect(start().disabled).toBe(false))
		await submit(mounted.container.querySelector("form"))
		expect(api.started()[0]?.body).toMatchObject({ agent: { id: pinned.id, version: 2 } })
	} finally {
		await mounted.unmount()
	}
})

const selectAttachment = async (container: HTMLElement): Promise<void> => {
	const input = await vi.waitFor(async () => {
		await settle()
		const field = container.querySelector<HTMLInputElement>('input[type="file"]')
		expect(field).not.toBeNull()
		return field
	}, 10_000)
	if (input === null) {
		throw new Error("No file attachment field.")
	}
	await flush(async () => {
		Object.defineProperty(input, "files", {
			configurable: true,
			value: [new File(["bytes"], "input.bin")],
		})
		input.dispatchEvent(new Event("change", { bubbles: true }))
	})
	await settle()
}

const check = async (container: HTMLElement, label: string): Promise<void> => {
	const box = await vi.waitFor(() => {
		const field = [...container.querySelectorAll("label")]
			.find((candidate) => candidate.textContent?.includes(label) === true)
			?.querySelector("input")
		if (field === null || field === undefined) {
			throw new Error(`No checkbox "${label}".`)
		}
		return field
	})
	await click(box)
}

const credentialSelect = (container: HTMLElement): HTMLSelectElement => {
	const select = [...container.querySelectorAll("select")].find((candidate) =>
		[...candidate.options].some((option) => option.textContent?.includes("Match from") === true),
	)
	if (select === undefined) {
		throw new Error("No credential field.")
	}
	return select
}

const choose = async (select: HTMLSelectElement, value: string): Promise<void> => {
	await flush(async () => {
		Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value)
		select.dispatchEvent(new Event("change", { bubbles: true }))
	})
	await settle()
}

afterEach(() => {
	vi.unstubAllGlobals()
	document.body.innerHTML = ""
})

describe("starting a session", () => {
	it("sends the first task verbatim with the session create request", async () => {
		const api = server()
		const mounted = await open()
		try {
			const task = "Fix the failing test.\n\n  Preserve the existing behavior.\n"
			await type(mounted.container.querySelector("textarea"), task)
			await submit(mounted.container.querySelector("form"))
			expect(api.started().map((request) => request.body)).toEqual([
				{
					agent: { type: "agent", id: "agent_1", version: 1 },
					environment_id: "env_1",
					title: null,
					initial_events: [{ type: "user.message", content: [{ type: "text", text: task }] }],
				},
			])
		} finally {
			await mounted.unmount()
		}
	})

	it("selects namesake resources after later pages load and pins the displayed Agent revision", async () => {
		const api = server()
		api.state.paginateResources = true
		api.state.agent = { ...agent, id: "agent_first_sameend", mcp_servers: [], version: 7 }
		api.state.others = [
			{ ...api.state.agent, id: "agent_other_sameend", version: 7 },
			{ ...api.state.agent, id: "agent_unique", model: { id: "different-model" } },
		]
		const mounted = await open()
		try {
			const screen = within(mounted.container)
			const agentPicker = screen.getByRole<HTMLSelectElement>("combobox", { name: "Agent" })
			const envPicker = screen.getByRole<HTMLSelectElement>("combobox", { name: "Environment" })
			const agentLabel = `Triage v7 (${agent.model.id})`
			expect(within(agentPicker).getByRole("option", { name: agentLabel })).toBeTruthy()
			expect(within(envPicker).getByRole("option", { name: "Default" })).toBeTruthy()
			expect(agentPicker.value).toBe("")
			expect(envPicker.value).toBe("")
			await click(button(mounted.container, "Load more agents"))
			await click(button(mounted.container, "Load more environments"))
			expect(agentPicker.value).toBe("")
			expect(envPicker.value).toBe("")
			expect(api.started()).toEqual([])
			expect(
				within(agentPicker).getByRole("option", { name: `${agentLabel} · agent_first_sameend` }),
			).toBeTruthy()
			expect(
				within(agentPicker).getByRole("option", {
					name: "Triage v7 (different-model) · agent_unique",
				}),
			).toBeTruthy()
			expect(
				within(envPicker).getByRole("option", {
					name: "Default · env_first_sameend · env_first_sameend",
				}),
			).toBeTruthy()
			expect(
				within(envPicker).getByRole<HTMLOptionElement>("option", {
					name: "Default · env_first_sameend",
				}).value,
			).toBe("env_literal_label")
			expect(
				within(envPicker).getByRole<HTMLOptionElement>("option", {
					name: "· env_blank_one · env_blank_one",
				}).value,
			).toBe("env_blank_one")
			expect(
				within(envPicker).getByRole<HTMLOptionElement>("option", {
					name: "· env_blank_one",
				}).value,
			).toBe("env_blank_literal")
			const otherAgent = within(agentPicker).getByRole<HTMLOptionElement>("option", {
				name: `${agentLabel} · agent_other_sameend`,
			})
			const otherEnvironment = within(envPicker).getByRole<HTMLOptionElement>("option", {
				name: "Default · env_other_sameend",
			})
			await choose(agentPicker, otherAgent.value)
			await choose(envPicker, otherEnvironment.value)
			await submit(mounted.container.querySelector("form"))
			expect(api.started().map(({ body }) => body)).toEqual([
				{
					agent: { type: "agent", id: "agent_other_sameend", version: 7 },
					environment_id: "env_other_sameend",
					title: null,
				},
			])
		} finally {
			await mounted.unmount()
		}
	})

	it.each(["", " \n  \t"])(
		"creates a Session without an initial event for blank input %j",
		async (first) => {
			const api = server()
			const mounted = await open()
			try {
				await type(mounted.container.querySelector("textarea"), first)
				await submit(mounted.container.querySelector("form"))
				expect(api.started()).toHaveLength(1)
				expect(api.started()[0]?.body).not.toHaveProperty("initial_events")
			} finally {
				await mounted.unmount()
			}
		},
	)

	it("preserves initial message whitespace and enforces the UTF-16 limit", async () => {
		const api = server()
		const mounted = await open()
		try {
			const { container } = mounted
			const input = container.querySelector("textarea")
			const prefix = "  First line.\n"
			const suffix = "📝 "
			const message = `${prefix}${"x".repeat(MAX_MESSAGE_TEXT_LENGTH - prefix.length - suffix.length)}${suffix}`
			expect(message.length).toBe(MAX_MESSAGE_TEXT_LENGTH)
			await type(input, `${message}!`)
			expect(input?.getAttribute("aria-invalid")).toBe("true")
			expect(button(container, "Start session").disabled).toBe(true)
			await submit(container.querySelector("form"))
			expect(api.started()).toEqual([])
			await type(input, message)
			await submit(container.querySelector("form"))
			expect(api.started()).toHaveLength(1)
			expect(api.started()[0]?.body).toMatchObject({
				initial_events: [{ type: "user.message", content: [{ type: "text", text: message }] }],
			})
		} finally {
			await mounted.unmount()
		}
	})

	it.each(["", "   "])("submits a null Session title for %j", async (title) => {
		const api = server()
		const mounted = await open()
		try {
			await click(mounted.getByText("Session options"))
			const input = await mounted.findByRole<HTMLInputElement>("textbox", {
				name: "Title",
			})
			await type(input, title)
			await submit(mounted.container.querySelector("form"))
			expect(api.started()).toHaveLength(1)
			expect(api.started()[0]?.body).toMatchObject({ title: null })
		} finally {
			await mounted.unmount()
		}
	})

	it("validates the normalized Session title while keeping the draft editable", async () => {
		const api = server()
		const mounted = await open()
		try {
			const { container } = mounted
			await click(mounted.getByText("Session options"))
			const input = await mounted.findByRole<HTMLInputElement>("textbox", { name: "Title" })
			const form = container.querySelector("form")
			const title = "x".repeat(MAX_TITLE_LENGTH - 2) + "📝"
			await type(input, title + "!")
			expect(button(container, START).disabled).toBe(true)
			expect(input.getAttribute("aria-invalid")).toBe("true")
			expect(input.value).toBe(title + "!")
			await submit(form)
			expect(api.started()).toEqual([])

			await type(input, "  " + title + "  ")
			expect(button(container, START).disabled).toBe(false)
			await submit(form)
			expect(api.started()).toHaveLength(1)
			expect(api.started()[0]?.path).toBe("/v1/sessions")
			expect(api.started()[0]?.body).toMatchObject({ title })
		} finally {
			await mounted.unmount()
		}
	})

	it("reuses a lost initial-message request and gives a changed message its own request identity", async () => {
		const api = server()
		api.state.lostCreates = 2
		const mounted = await open()
		try {
			const { container } = mounted
			const input = container.querySelector("textarea")
			const form = container.querySelector("form")
			await type(input, "  Start with the notes.\n")
			await submit(form)
			await submit(form)
			await type(input, "Start with the report.")
			await submit(form)
			const requests = api.started()
			expect(requests).toHaveLength(3)
			const [first, replay, edited] = requests
			expect(first?.headers.get("idempotency-key")).toBeTruthy()
			expect(replay?.headers.get("idempotency-key")).toBe(first?.headers.get("idempotency-key"))
			expect(replay?.body).toEqual(first?.body)
			expect(edited?.headers.get("idempotency-key")).not.toBe(first?.headers.get("idempotency-key"))
			expect(edited?.body).toMatchObject({
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Start with the report." }] },
				],
			})
		} finally {
			await mounted.unmount()
		}
	})

	it.each([
		["a lost create", true],
		["an initial sign-in refusal", false],
	] as const)("recovers the Session draft after %s", async (_case, lost) => {
		let authenticated = lost
		let loseReply = lost
		const admitted = new Map<string, { readonly id: string; readonly body: unknown }>()
		const api = server({
			signIn: () => {
				authenticated = true
			},
			createSession: ({ body, headers }) => {
				if (!authenticated) {
					return {
						status: 401,
						body: { error: { type: "authentication_error", message: "Signed out." } },
					}
				}
				const key = headers.get("idempotency-key")
				if (key === null) {
					throw new Error("Expected a Session create key.")
				}
				const session = admitted.get(key) ?? { id: `sesn_${admitted.size + 1}`, body }
				admitted.set(key, session)
				if (loseReply) {
					loseReply = false
					throw new TypeError("The create response was lost.")
				}
				return { status: 201, body: { id: session.id, type: "session" } }
			},
		})
		const writes = () => api.started().filter(({ path }) => path === "/v1/sessions")
		const prompt = "Read the attached notes."
		const mounted = await open(api.fileId)
		try {
			const { container } = mounted
			await type(container.querySelector("textarea"), prompt)
			await click(mounted.getByText("Session options"))
			const spendLimit = () =>
				container.querySelector<HTMLInputElement>("#session-start-spend-limit")
			await vi.waitFor(() => expect(spendLimit()).not.toBeNull())
			await type(spendLimit(), "0.05")
			await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
			await click(button(container, START))
			if (lost) {
				await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
				expect(admitted.size).toBe(1)
				authenticated = false
				await click(button(container, START))
			}

			await mounted.findByRole("heading", { name: "Sign in to continue" })
			expect(admitted.size).toBe(lost ? 1 : 0)
			const beforeSignIn = writes().length
			const beforeRefresh = api.sent.length
			expect(beforeSignIn).toBe(lost ? 2 : 1)
			if (lost) {
				api.state.agent = { ...agent, name: "Updated triage", version: 2 }
				api.state.others = [{ ...agent, id: "agent_other", name: "Other Agent" }]
			}
			await type(container.querySelector("#sign-in-key"), "fixture-key")
			await click(button(container, "Sign in"))
			await mounted.findByRole("button", { name: START })
			await refreshFromVisibility()
			expect(writes()).toHaveLength(beforeSignIn)
			expect(mounted.location().url).toBe("/sessions/new")
			expect(container.querySelector("textarea")).toHaveProperty("value", prompt)
			expect(spendLimit()).toHaveProperty("value", "0.05")

			if (lost) {
				const agentChoice = mounted.getByRole<HTMLSelectElement>("combobox", { name: "Agent" })
				await vi.waitFor(() => expect(agentChoice.textContent).toContain("Other Agent"))
				await vi.waitFor(() =>
					expect(
						api.sent.slice(beforeRefresh).some(({ path }) => path === `/v1/agents/${agent.id}`),
					).toBe(true),
				)
				expect(agentChoice.value).toBe(agent.id)
				expect(agentChoice.selectedOptions[0]?.textContent).toContain(`${agent.name} v1`)
			}
			await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
			await click(button(container, START))
			await vi.waitFor(() => expect(mounted.location().url).toBe("/sessions/sesn_1"))

			const requests = writes()
			expect(requests).toHaveLength(beforeSignIn + 1)
			expect(admitted.size).toBe(1)
			expect([...admitted.values()]).toEqual([
				{
					id: "sesn_1",
					body: expect.objectContaining({
						agent: { type: "agent", id: agent.id, version: 1 },
						model_spend_limit_micro_usd: 50_000,
						resources: [{ type: "file", file_id: api.fileId }],
						initial_events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }],
					}),
				},
			])
			if (lost) {
				const [first, ...retries] = requests
				for (const retry of retries) {
					expect(retry.headers.get("idempotency-key")).toBe(first?.headers.get("idempotency-key"))
					expect(retry.body).toEqual(first?.body)
				}
			}
		} finally {
			await mounted.unmount()
		}
		if (lost) {
			const writeCount = writes().length
			const fresh = await open()
			try {
				expect(fresh.container.querySelector("textarea")).toHaveProperty("value", "")
				expect(fresh.container.querySelector("#session-options")).toHaveProperty("open", false)
				expect(fresh.container.querySelector("#session-options > summary")?.textContent).toBe(
					"Session options",
				)
				expect(writes()).toHaveLength(writeCount)
			} finally {
				await fresh.unmount()
			}
		}
	})

	it(
		"pins the agent version the form showed, though the agent changed before submit",
		{ timeout: 30_000 },
		async () => {
			const api = server()
			const mounted = await open()
			await check(mounted.container, "Vault vlt_work")
			await vi.waitFor(() => {
				expect(
					[...credentialSelect(mounted.container).options].map(({ value }) => value),
				).toContain("vcrd_work")
				expect(button(mounted.container, START).disabled).toBe(false)
			}, 10_000)
			api.state.agent = {
				...agent,
				version: 2,
				mcp_servers: [{ type: "url", name: "github", url: "https://mcp.other.example/mcp" }],
			}
			await submit(mounted.container.querySelector("form"))
			await vi.waitFor(() => expect(api.started()).toHaveLength(1), 10_000)
			expect(api.started().map((request) => request.body)).toEqual([
				{
					agent: { type: "agent", id: "agent_1", version: 1 },
					environment_id: "env_1",
					title: null,
					vault_ids: ["vlt_work"],
				},
			])
			await mounted.unmount()
		},
	)
})

describe("switching to an agent with no MCP servers", () => {
	it("drops the vaults chosen for the earlier agent, and a failed lookup no longer blocks it", async () => {
		const api = server()
		api.state.others = [{ ...agent, id: "agent_plain", name: "Plain", mcp_servers: [] }]
		api.state.failingLists.add("vlt_work")
		const mounted = await open()
		const agentSelect = agentField(mounted.container, "Plain")
		await choose(agentSelect, "agent_1")
		await check(mounted.container, "Vault vlt_work")
		await settle()
		expect(button(mounted.container, START).disabled).toBe(true)

		await choose(agentSelect, "agent_plain")
		expect(mounted.container.textContent).not.toContain("Vaults")
		expect(mounted.container.textContent).not.toContain("could not be loaded")
		expect(button(mounted.container, START).disabled).toBe(false)
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map((request) => request.body)).toEqual([
			{
				agent: { type: "agent", id: "agent_plain", version: 1 },
				environment_id: "env_1",
				title: null,
			},
		])
		await mounted.unmount()
	})
})

const agentField = (container: HTMLElement, name: string): HTMLSelectElement => {
	const select = [...container.querySelectorAll("select")].find((candidate) =>
		[...candidate.options].some((option) => option.textContent?.includes(name) === true),
	)
	if (select === undefined) {
		throw new Error("No agent field.")
	}
	return select
}

describe("switching between agents with MCP servers", () => {
	it("keeps no vault or credential chosen for one agent when another is selected", async () => {
		const api = server()
		api.state.others = [{ ...agent, id: "agent_second", name: "Second" }]
		const mounted = await open()
		const agentSelect = agentField(mounted.container, "Second")
		await choose(agentSelect, "agent_1")
		await check(mounted.container, "Vault vlt_work")
		await choose(credentialSelect(mounted.container), "vcrd_work")

		await choose(agentSelect, "agent_second")
		expect(credentialSelect(mounted.container).value).toBe("")
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map((request) => request.body)).toEqual([
			{
				agent: { type: "agent", id: "agent_second", version: 1 },
				environment_id: "env_1",
				title: null,
			},
		])
		await mounted.unmount()
	})
})

describe("refreshing the list of vaults", () => {
	it("shows a failed refresh with a retry, and rechecks a chosen vault by its own read", async () => {
		const api = server()
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")

		api.state.vaultsDown = true
		api.state.existing.vaults = [{ ...vault("vlt_work"), archived_at: AT }, vault("vlt_personal")]
		await refreshFromVisibility()

		expect(mounted.container.textContent).toContain("The vaults could not be loaded")
		expect(button(mounted.container, "Try again").disabled).toBe(false)
		expect(mounted.container.textContent).toContain("is no longer available.")
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])
		await mounted.unmount()
	})
})

describe("choosing vaults for a session", () => {
	it("identifies Vaults with equivalent names and preserves the selected ID across pages", async () => {
		const { state, started } = server()
		const chosen = { ...vault("vlt_primary"), display_name: "Production west" }
		const duplicate = { ...vault("vlt_secondary"), display_name: "Production  west" }
		const unique = { ...vault("vlt_other"), display_name: "Staging" }
		state.vaults = [chosen, unique]
		state.vaultsNext = [duplicate]
		state.existing.vaults = [chosen, duplicate, unique]
		const { container, unmount } = await open()
		try {
			const field = await within(container).findByRole("group", { name: "Vaults" })
			const vaults = within(field)
			await check(field, "Production west")
			await click(button(field, "Load more vaults"))
			const selected = await vaults.findByRole<HTMLInputElement>("checkbox", {
				name: "Production west · vlt_primary",
			})
			expect(selected.checked).toBe(true)
			expect(
				vaults.getByRole<HTMLInputElement>("checkbox", { name: "Production west · vlt_secondary" })
					.checked,
			).toBe(false)
			expect(vaults.getByRole("checkbox", { name: "Staging" })).toBeDefined()
			await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
			await submit(container.querySelector("form"))
			expect(started()[0]?.body).toMatchObject({ vault_ids: [chosen.id] })
		} finally {
			await unmount()
		}
	})

	it("keeps an empty Vault page open through a failed continuation and claims empty only at the end", async () => {
		const { state, sent } = server()
		const continuation = Promise.withResolvers<void>()
		state.vaults = [{ ...vault("vlt_archived"), archived_at: AT }]
		state.vaultsNext = []
		state.vaultsNextDown = true
		state.vaultsNextReady = continuation.promise
		const { container, unmount } = await open()
		try {
			const field = await within(container).findByRole("group", { name: "Vaults" })
			const next = await within(field).findByRole<HTMLButtonElement>("button", {
				name: "Load more vaults",
			})
			expect(field.textContent).not.toContain("No active vaults.")
			const loading = click(next)
			await vi.waitFor(() =>
				expect(sent.some(({ path }) => path.includes("page=vaults-next"))).toBe(true),
			)
			expect(field.textContent).not.toContain("No active vaults.")
			continuation.resolve()
			await loading
			await vi.waitFor(() => expect(field.textContent).toContain("More vaults could not be loaded"))
			expect(field.textContent).not.toContain("No active vaults.")
			state.vaultsNextDown = false
			await click(button(field, "Try again"))
			await vi.waitFor(() => expect(field.textContent).toContain("No active vaults."))
			expect(within(field).queryByRole("button", { name: "Load more vaults" })).toBeNull()
		} finally {
			continuation.resolve()
			await unmount()
		}
	})

	it.each([1, 2])("shows how an OpenAPI toolset matches %i prefix credentials", async (count) => {
		const api = server()
		const baseUrl = "https://billing.example.com/v1"
		api.state.agent = {
			...agent,
			mcp_servers: [],
			tools: [
				{
					type: "openapi_toolset",
					name: "billing",
					base_url: baseUrl,
					operations: [
						{
							name: "list",
							description: "List invoices",
							method: "get",
							path: "/invoices",
							parameters: [],
							input_schema: {},
						},
					],
				},
			],
		}
		const exact = credential("vcrd_exact", "vlt_work")
		const prefix = credential("vcrd_prefix", "vlt_work")
		api.state.credentials.set("vlt_work", [
			{ ...exact, auth: bearerScope({ match: "exact", targets: [baseUrl] }) },
			...[prefix, credential("vcrd_second", "vlt_work")].slice(0, count).map((entry) => ({
				...entry,
				auth: bearerScope({ match: "prefix", targets: [baseUrl] }),
			})),
		])
		const { container, unmount } = await open()
		try {
			await check(container, "Vault vlt_work")
			const select = await vi.waitFor(
				() => {
					const choice = [...container.querySelectorAll("select")].find((candidate) =>
						[...(candidate.labels ?? [])].some(
							(label) => label.textContent === "Credential for billing",
						),
					)
					if (
						choice === undefined ||
						![...choice.options].some((option) => option.value === prefix.id)
					) {
						throw new Error("The OpenAPI credential field is loading.")
					}
					return choice
				},
				{ timeout: 5000 },
			)
			expect([...select.options].map((option) => option.value)).toEqual(
				["", prefix.id, "vcrd_second"].slice(0, count + 1),
			)
			expect(select.selectedOptions[0]?.textContent).toBe("Match from the chosen vaults")
			await vi.waitFor(() =>
				expect(container.textContent).toContain(
					count === 1
						? "Matching account · Credential vcrd_prefix"
						: "More than one account matches this server.",
				),
			)
			api.state.createStatus = 503
			await submit(container.querySelector("form"))
			expect(api.started()[0]?.body).not.toHaveProperty("mcp_server_credentials")
			await choose(select, prefix.id)
			api.state.createStatus = 200
			await submit(container.querySelector("form"))
			expect(api.started()[1]?.body).toMatchObject({
				mcp_server_credentials: [{ mcp_server_name: "billing", credential_id: prefix.id }],
			})
		} finally {
			await unmount()
		}
	})

	it("stops at the API's limit of vaults, says why, and keeps the chosen ones removable", async () => {
		const api = server()
		const many = Array.from({ length: MAX_SESSION_VAULTS + 1 }, (_, index) =>
			vault(`vlt_${String(index).padStart(2, "0")}`),
		)
		api.state.vaults = many
		api.state.existing.vaults = many
		const mounted = await open()
		for (const chosen of many.slice(0, MAX_SESSION_VAULTS)) {
			await check(mounted.container, chosen.display_name)
		}
		const last = many[MAX_SESSION_VAULTS]
		const boxOf = (label: string) =>
			[...mounted.container.querySelectorAll("label")]
				.find((candidate) => candidate.textContent?.includes(label) === true)
				?.querySelector("input")
		expect(boxOf(last?.display_name ?? "")?.disabled).toBe(true)
		expect(boxOf(many[0]?.display_name ?? "")?.disabled).toBe(false)
		expect(mounted.container.textContent).toContain(
			`A session takes at most ${MAX_SESSION_VAULTS} vaults.`,
		)

		await check(mounted.container, many[0]?.display_name ?? "")
		expect(boxOf(last?.display_name ?? "")?.disabled).toBe(false)
		await mounted.unmount()
	})
})

describe("choosing credentials for the machine", () => {
	const prefixCredential = (id: string, vaultId: string): JsonVaultCredential => {
		const base = credential(id, vaultId)
		return {
			...base,
			auth: bearerScope({ match: "prefix", targets: ["https://mcp.github.com/"] }),
		}
	}

	it("keeps the explicit MCP binding after removing its vault without sending a machine grant", async () => {
		const { state, started } = server()
		const work = prefixCredential("vcrd_work", "vlt_work")
		state.credentials.set(work.vault_id, [work])
		state.existing.credentials = [work]
		const { container, unmount } = await open()
		try {
			await check(container, "Use vault credentials from the session")
			await check(container, "Vault vlt_work")
			await choose(credentialSelect(container), work.id)
			await check(container, "Credential vcrd_work")
			await check(container, "Vault vlt_work")
			await vi.waitFor(() => expect(button(container, START).disabled).toBe(true))
			expect(credentialSelect(container).value).toBe(work.id)
			await click(button(container, "Remove credential"))
			await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
			await submit(container.querySelector("form"))
			expect(started().map(({ body }) => body)).toEqual([
				{
					agent: { type: "agent", id: "agent_1", version: 1 },
					environment_id: "env_1",
					title: null,
					mcp_server_credentials: [{ mcp_server_name: "github", credential_id: work.id }],
				},
			])
		} finally {
			await unmount()
		}
	})

	it("blocks an over-limit selection when a previously selected vault is restored", async () => {
		const { state, started } = server()
		const work = Array.from({ length: MAX_MACHINE_CREDENTIALS }, (_, index) =>
			prefixCredential(`vcrd_work_${String(index).padStart(2, "0")}`, "vlt_work"),
		)
		const personal = prefixCredential("vcrd_personal", "vlt_personal")
		state.credentials.set("vlt_work", work)
		state.credentials.set("vlt_personal", [personal])
		const { container, unmount } = await open()
		try {
			await check(container, "Use vault credentials from the session")
			await check(container, "Vault vlt_work")
			for (const selected of work) {
				await check(container, `Credential ${selected.id}`)
			}
			await check(container, "Vault vlt_work")
			await check(container, "Vault vlt_personal")
			await check(container, `Credential ${personal.id}`)
			await check(container, "Vault vlt_work")
			await vi.waitFor(() =>
				expect(container.textContent).toContain(`at most ${MAX_MACHINE_CREDENTIALS} credentials`),
			)
			expect(button(container, START).disabled).toBe(true)
			await submit(container.querySelector("form"))
			expect(started()).toEqual([])
			await check(container, `Credential ${personal.id}`)
			await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
			await submit(container.querySelector("form"))
			expect(started()[0]?.body).toMatchObject({
				machine_credentials: work.map(({ id }) => ({ credential_id: id })),
			})
		} finally {
			await unmount()
		}
	})
})

describe("starting a session with a choice that stops existing", () => {
	it("keeps a credential archived elsewhere in view, and starts nothing until it is replaced", async () => {
		const api = server()
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")
		await check(mounted.container, "Vault vlt_personal")
		await choose(credentialSelect(mounted.container), "vcrd_work")

		api.state.credentials.set("vlt_work", [])
		api.state.existing.credentials = [
			{ ...credential("vcrd_work", "vlt_work"), custody: "erased", archived_at: AT },
			credential("vcrd_personal", "vlt_personal"),
		]
		await refreshFromVisibility()

		expect(mounted.container.textContent).toContain(
			"The selected credential for github is no longer available.",
		)
		expect(credentialSelect(mounted.container).value).toBe("vcrd_work")
		expect(button(mounted.container, "Start session").disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])

		await choose(credentialSelect(mounted.container), "")
		expect(button(mounted.container, "Start session").disabled).toBe(false)
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map((request) => request.body)).toEqual([
			{
				agent: { type: "agent", id: "agent_1", version: 1 },
				environment_id: "env_1",
				title: null,
				vault_ids: ["vlt_work", "vlt_personal"],
			},
		])
		await mounted.unmount()
	})

	it("keeps a vault archived elsewhere in view with a way to remove it, and sends it no more", async () => {
		const api = server()
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")
		await check(mounted.container, "Vault vlt_personal")

		api.state.vaults = [{ ...vault("vlt_work"), archived_at: AT }, vault("vlt_personal")]
		api.state.existing.vaults = api.state.vaults
		await refreshFromVisibility()

		expect(mounted.container.textContent).toContain("is no longer available.")
		expect(button(mounted.container, "Start session").disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])

		await click(button(mounted.container, "Remove"))
		expect(mounted.container.textContent).not.toContain("is no longer available.")
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map((request) => request.body)).toEqual([
			{
				agent: { type: "agent", id: "agent_1", version: 1 },
				environment_id: "env_1",
				title: null,
				vault_ids: ["vlt_personal"],
			},
		])
		await mounted.unmount()
	})

	it("says the same of a vault deleted elsewhere", async () => {
		const api = server()
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")

		api.state.vaults = [vault("vlt_personal")]
		api.state.existing.vaults = [vault("vlt_personal")]
		await refreshFromVisibility()

		expect(mounted.container.textContent).toContain("is no longer available.")
		expect(button(mounted.container, "Start session").disabled).toBe(true)
		await mounted.unmount()
	})

	it("keeps a chosen vault that only fell off the loaded page of vaults", async () => {
		const api = server()
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")
		await check(mounted.container, "Vault vlt_personal")

		api.state.vaults = [vault("vlt_newer"), vault("vlt_personal")]
		await refreshFromVisibility()

		expect(mounted.container.textContent).not.toContain("is no longer available.")
		expect(mounted.container.textContent).toContain("Vault vlt_work")
		expect(button(mounted.container, "Start session").disabled).toBe(false)
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map((request) => request.body)).toEqual([
			{
				agent: { type: "agent", id: "agent_1", version: 1 },
				environment_id: "env_1",
				title: null,
				vault_ids: ["vlt_work", "vlt_personal"],
			},
		])
		await mounted.unmount()
	})

	it("keeps a credential chosen by hand when its vault is unchecked", async () => {
		const api = server()
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")
		await choose(credentialSelect(mounted.container), "vcrd_work")

		await check(mounted.container, "Vault vlt_work")

		expect(mounted.container.textContent).not.toContain("is no longer available.")
		expect(credentialSelect(mounted.container).value).toBe("vcrd_work")
		expect(button(mounted.container, "Start session").disabled).toBe(false)
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map((request) => request.body)).toEqual([
			{
				agent: { type: "agent", id: "agent_1", version: 1 },
				environment_id: "env_1",
				title: null,
				mcp_server_credentials: [{ mcp_server_name: "github", credential_id: "vcrd_work" }],
			},
		])
		await mounted.unmount()
	})

	it("marks a credential chosen by hand unavailable once its unchecked vault is archived", async () => {
		const api = server()
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")
		await choose(credentialSelect(mounted.container), "vcrd_work")
		await check(mounted.container, "Vault vlt_work")
		api.state.existing.vaults = [{ ...vault("vlt_work"), archived_at: AT }, vault("vlt_personal")]
		await refreshFromVisibility()

		expect(mounted.container.textContent).toContain(
			"The selected credential for github is no longer available.",
		)
		expect(button(mounted.container, "Start session").disabled).toBe(true)
		await mounted.unmount()
	})
})

it("lets a running experiment choose the version unless the person picked one", async () => {
	const api = server()
	api.state.agent = { ...agent, version: 2, mcp_servers: [] }
	const answer = globalThis.fetch
	vi.stubGlobal("fetch", async (path: string, init?: RequestInit) =>
		path === "/v1/agents/agent_1/experiment"
			? Response.json({
					id: "exp_1",
					state: "running",
					share: 50,
					confirmation: "confirm_1",
					baseline: { ...noResults, version: 1 },
					candidate: { ...noResults, version: 2 },
				})
			: answer(path, init),
	)
	const mounted = await open()
	expect(mounted.container.textContent).toContain("this session gets v2 or v1.")
	await vi.waitFor(() => expect(button(mounted.container, START).disabled).toBe(false))
	await submit(mounted.container.querySelector("form"))
	expect(api.started()[0]?.body).toMatchObject({ agent: { type: "agent", id: "agent_1" } })
	expect(api.started()[0]?.body).not.toHaveProperty("agent.version")
	await mounted.unmount()

	const picked = await open(undefined, api.state.agent)
	expect(picked.container.textContent).not.toContain("Experiment running")
	await vi.waitFor(() => expect(button(picked.container, START).disabled).toBe(false))
	await submit(picked.container.querySelector("form"))
	expect(api.started()[1]?.body).toMatchObject({ agent: { id: "agent_1", version: 2 } })
	await picked.unmount()
})

it("sends no version when it could not learn whether an experiment runs", async () => {
	const api = server()
	api.state.agent = { ...agent, version: 2, mcp_servers: [] }
	const answer = globalThis.fetch
	vi.stubGlobal("fetch", async (path: string, init?: RequestInit) =>
		path === "/v1/agents/agent_1/experiment"
			? Response.json({ error: { type: "api_error", message: "Failed." } }, { status: 500 })
			: answer(path, init),
	)
	const mounted = await open()
	await vi.waitFor(() => expect(button(mounted.container, START).disabled).toBe(false))
	await submit(mounted.container.querySelector("form"))
	expect(api.started()[0]?.body).toMatchObject({ agent: { type: "agent", id: "agent_1" } })
	expect(api.started()[0]?.body).not.toHaveProperty("agent.version")
	await mounted.unmount()
})

describe("starting a session when the vaults cannot be listed", () => {
	it("starts an agent with no MCP servers, and asks for no vaults", async () => {
		const api = server()
		api.state.vaultsDown = true
		api.state.agent = { ...agent, mcp_servers: [] }
		const mounted = await open()
		expect(mounted.container.textContent).not.toContain("Vaults")
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toHaveLength(1)
		await mounted.unmount()
	})

	it("says the vaults could not be loaded and lets the user retry, beside an agent's servers", async () => {
		const api = server()
		api.state.vaultsDown = true
		const mounted = await open()
		expect(mounted.container.textContent).toContain("The vaults could not be loaded")
		api.state.vaultsDown = false
		await click(button(mounted.container, "Try again"))
		await settle()
		expect(mounted.container.textContent).toContain("Vault vlt_work")
		await mounted.unmount()
	})
})

const holdLookups = (): (() => void) => {
	const stubbed = globalThis.fetch
	let release = (): void => undefined
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
		if (/^\/v1\/vaults\/[^/?]+(?:\/credentials\/[^/?]+)?$/u.test(path)) {
			await gate
		}
		return stubbed(path, init)
	})
	return release
}

const withVaultOffPage = async (prepare: (api: ReturnType<typeof server>) => void) => {
	const api = server()
	const mounted = await open()
	await check(mounted.container, "Vault vlt_work")
	api.state.vaults = [vault("vlt_newer"), vault("vlt_personal")]
	prepare(api)
	await refreshFromVisibility()
	return { api, mounted }
}

const withCredentialOffList = async (prepare: (api: ReturnType<typeof server>) => void) => {
	const api = server()
	const mounted = await open()
	await check(mounted.container, "Vault vlt_work")
	await choose(credentialSelect(mounted.container), "vcrd_work")
	prepare(api)
	await check(mounted.container, "Vault vlt_work")
	return { api, mounted }
}

const START = "Start session"

describe("listing a chosen vault's credentials", () => {
	it("says a failed list failed instead of showing an empty vault, and lets the user retry it", async () => {
		const api = server()
		api.state.failingLists.add("vlt_work")
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")
		await settle()
		expect(mounted.container.textContent).toContain(
			"The credentials in vault vlt_work could not be loaded.",
		)
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])

		api.state.failingLists.clear()
		await click(button(mounted.container, "Try again"))
		await settle()
		expect(mounted.container.textContent).not.toContain("could not be loaded")
		expect(credentialSelect(mounted.container)?.textContent).toContain("Credential vcrd_work")
		expect(button(mounted.container, START).disabled).toBe(false)
		await mounted.unmount()
	})

	it("treats a vault whose credentials are gone as unavailable, and lets the user remove it", async () => {
		const api = server()
		api.state.goneLists.add("vlt_work")
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")
		await settle()
		expect(mounted.container.textContent).toContain("is no longer available.")
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])

		await click(button(mounted.container, "Remove"))
		await settle()
		expect(mounted.container.textContent).not.toContain("is no longer available.")
		expect(button(mounted.container, START).disabled).toBe(false)
		await mounted.unmount()
	})

	it("treats a failed recheck as failed though its last list is cached, and lets the user retry it", async () => {
		const api = server()
		const mounted = await open()
		await check(mounted.container, "Vault vlt_work")
		await settle()
		expect(button(mounted.container, START).disabled).toBe(false)

		api.state.failingLists.add("vlt_work")
		await refreshFromVisibility()
		expect(mounted.container.textContent).toContain(
			"The credentials in vault vlt_work could not be loaded.",
		)
		expect(button(mounted.container, START).disabled).toBe(true)

		api.state.failingLists.clear()
		await click(button(mounted.container, "Try again"))
		await settle()
		expect(mounted.container.textContent).not.toContain("could not be loaded")
		expect(button(mounted.container, START).disabled).toBe(false)
		await mounted.unmount()
	})
})

describe("reading a chosen vault by its id", () => {
	it("waits while the read is under way, then offers the vault", async () => {
		const api = server()
		const mounted = await open()
		const release = holdLookups()
		await check(mounted.container, "Vault vlt_work")
		expect(mounted.container.textContent).toContain("Checking your choices")
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])

		release()
		await settle()
		expect(mounted.container.textContent).not.toContain("Checking your choices")
		expect(mounted.container.textContent).toContain("Vault vlt_work")
		expect(button(mounted.container, START).disabled).toBe(false)
		await mounted.unmount()
	})

	it("says a failed read failed, and lets the user retry it", async () => {
		const { api, mounted } = await withVaultOffPage((api) => api.state.failing.add("vlt_work"))
		expect(mounted.container.textContent).toContain("could not be checked")
		expect(mounted.container.textContent).not.toContain("Checking your choices")
		expect(mounted.container.textContent).not.toContain("is no longer available.")
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])

		api.state.failing.clear()
		await click(button(mounted.container, "Try again"))
		expect(mounted.container.textContent).not.toContain("could not be checked")
		expect(button(mounted.container, START).disabled).toBe(false)
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map((request) => request.body)).toMatchObject([
			{ vault_ids: ["vlt_work"] },
		])
		await mounted.unmount()
	})

	it("lets the user remove a vault whose read failed", async () => {
		const { api, mounted } = await withVaultOffPage((api) => api.state.failing.add("vlt_work"))
		await click(button(mounted.container, "Remove"))
		expect(mounted.container.textContent).not.toContain("could not be checked")
		expect(button(mounted.container, START).disabled).toBe(false)
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map((request) => request.body)).toEqual([
			{ agent: { type: "agent", id: "agent_1", version: 1 }, environment_id: "env_1", title: null },
		])
		await mounted.unmount()
	})

	it("believes a 404 over the vault it read before", async () => {
		const { api, mounted } = await withVaultOffPage(() => undefined)
		expect(button(mounted.container, START).disabled).toBe(false)

		api.state.existing.vaults = [vault("vlt_personal")]
		await refreshFromVisibility()
		expect(mounted.container.textContent).toContain("is no longer available.")
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])
		await mounted.unmount()
	})
})

describe("reading a chosen credential by its id", () => {
	it("waits while the read is under way, then keeps the credential chosen", async () => {
		let release = (): void => undefined
		const { api, mounted } = await withCredentialOffList(() => {
			release = holdLookups()
		})
		expect(mounted.container.textContent).toContain("Checking your choices")
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])

		release()
		await settle()
		expect(credentialSelect(mounted.container).value).toBe("vcrd_work")
		expect(button(mounted.container, START).disabled).toBe(false)
		await mounted.unmount()
	})

	it("says a failed read failed, keeps the choice, and lets the user retry it", async () => {
		const { api, mounted } = await withCredentialOffList((api) =>
			api.state.failing.add("vcrd_work"),
		)
		expect(mounted.container.textContent).toContain(
			"The selected credential for github could not be checked.",
		)
		expect(mounted.container.textContent).not.toContain("Checking your choices")
		expect(credentialSelect(mounted.container).value).toBe("vcrd_work")
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])

		api.state.failing.clear()
		await click(button(mounted.container, "Try again"))
		expect(mounted.container.textContent).not.toContain("could not be checked")
		expect(button(mounted.container, START).disabled).toBe(false)
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map((request) => request.body)).toMatchObject([
			{ mcp_server_credentials: [{ mcp_server_name: "github", credential_id: "vcrd_work" }] },
		])
		await mounted.unmount()
	})

	it("lets the user drop a credential whose read failed for automatic matching", async () => {
		const { api, mounted } = await withCredentialOffList((api) =>
			api.state.failing.add("vcrd_work"),
		)
		await choose(credentialSelect(mounted.container), "")
		expect(mounted.container.textContent).not.toContain("could not be checked")
		expect(button(mounted.container, START).disabled).toBe(false)
		expect(api.started()).toEqual([])
		await mounted.unmount()
	})

	it("believes a 404 over the credential it read before", async () => {
		const { api, mounted } = await withCredentialOffList(() => undefined)
		expect(button(mounted.container, START).disabled).toBe(false)

		api.state.existing.credentials = [credential("vcrd_personal", "vlt_personal")]
		api.state.credentials.set("vlt_work", [])
		await refreshFromVisibility()
		expect(mounted.container.textContent).toContain(
			"The selected credential for github is no longer available.",
		)
		expect(credentialSelect(mounted.container).value).toBe("vcrd_work")
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])
		await mounted.unmount()
	})
})

const chosenMount = (container: HTMLElement, id: string): HTMLSelectElement => {
	const field = [...container.querySelectorAll("select")].find((select) =>
		[...select.options].some((option) => option.value === id),
	)
	if (field === undefined) {
		throw new Error(`Selected mount field for ${id} disappeared.`)
	}
	return field
}

it.each(["deleted", "archived"] as const)(
	"blocks a selected mount when its store was %s",
	async (state) => {
		const api = server()
		const mounted = await open()
		await click(button(mounted.container, "Memory store"))
		await choose(
			await vi.waitFor(() => chosenMount(mounted.container, notes.id), { timeout: 5000 }),
			notes.id,
		)
		await vi.waitFor(() => expect(button(mounted.container, START).disabled).toBe(false))
		api.state.memoryStores = []
		api.state.existing.memoryStores = state === "deleted" ? [] : [{ ...notes, archived_at: AT }]
		await refreshFromVisibility()
		expect(chosenMount(mounted.container, notes.id).value).toBe(notes.id)
		await vi.waitFor(() =>
			expect(mounted.container.textContent).toContain(
				"The store you chose is no longer available.",
			),
		)
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])
		await mounted.unmount()
	},
)

it.each(["Artifact files", "Skill"] as const)(
	"keeps selected %s when the listing fails and retries its detail",
	async (type) => {
		const api = server()
		const mounted = await open()
		await click(button(mounted.container, type))
		await choose(await vi.waitFor(() => chosenMount(mounted.container, report.id)), report.id)
		await vi.waitFor(() => expect(button(mounted.container, START).disabled).toBe(false))
		api.state.artifacts = []
		api.state.mountListsDown = true
		api.state.failing.add(report.id)
		await refreshFromVisibility()
		expect(chosenMount(mounted.container, report.id).value).toBe(report.id)
		expect(button(mounted.container, START).disabled).toBe(true)
		await submit(mounted.container.querySelector("form"))
		expect(api.started()).toEqual([])
		api.state.failing.delete(report.id)
		const failedCheck = within(mounted.container).getByText(/Could not check the selected/iu)
		await click(button(failedCheck, "Try again"))
		await vi.waitFor(() => expect(button(mounted.container, START).disabled).toBe(false))
		const field = chosenMount(mounted.container, report.id)
		expect(field.value).toBe(report.id)
		expect(field.selectedOptions[0]?.textContent).toBe(
			type === "Skill" ? "Report (v2)" : `Report (v2) · ${report.id}`,
		)
		expect(mounted.container.textContent?.includes("Mount directory")).toBe(type !== "Skill")
		expect(button(mounted.container, START).disabled).toBe(false)
		await submit(mounted.container.querySelector("form"))
		expect(api.started().map(({ body }) => body)).toEqual([
			expect.objectContaining({
				resources: [
					{
						type: type === "Skill" ? "skill" : "artifact",
						artifact_id: report.id,
					},
				],
			}),
		])
		await mounted.unmount()
	},
)

it("starts with two same-name Artifacts in distinct directories after correcting invalid input", async () => {
	const api = server()
	const previous = { ...report, id: "art_previous" }
	api.state.artifacts = [report, previous]
	api.state.existing.artifacts = [report, previous]
	const mounted = await open()
	const { container } = mounted
	for (const _ of [report, previous]) {
		await click(button(container, "Artifact files"))
	}
	const { first, second, today, yesterday, todayVersion, yesterdayVersion } = await vi.waitFor(
		() => {
			const [first, second] = [...container.querySelectorAll("select")].filter((select) =>
				[...select.options].some((option) => option.value === previous.id),
			)
			const inputs = (label: string) =>
				[...container.querySelectorAll("input")].filter((input) =>
					Array.from(input.labels ?? []).some((element) => element.textContent === label),
				)
			const [today, yesterday] = inputs("Mount directory")
			const [todayVersion, yesterdayVersion] = inputs("Version")
			if (!first || !second || !today || !yesterday || !todayVersion || !yesterdayVersion) {
				throw new Error("Missing Artifact resource fields.")
			}
			return { first, second, today, yesterday, todayVersion, yesterdayVersion }
		},
	)
	expect([...first.options].map((option) => option.textContent)).toEqual([
		"Choose an artifact",
		`Report (v2) · ${report.id}`,
		`Report (v2) · ${previous.id}`,
	])
	await choose(first, report.id)
	await choose(second, previous.id)
	await type(todayVersion, "2")
	await type(yesterdayVersion, "1")
	await type(today, "today")
	for (const invalid of ["../yesterday", "today"]) {
		await type(yesterday, invalid)
		expect(yesterday.getAttribute("aria-invalid")).toBe("true")
		expect(button(container, START).disabled).toBe(true)
		await submit(container.querySelector("form"))
		expect(api.started()).toEqual([])
	}
	await click(button(container, "Artifact files"))
	const last = [
		...container.querySelectorAll<HTMLButtonElement>('[aria-label="Remove artifact files"]'),
	].at(-1)
	if (last === undefined) {
		throw new Error("Missing Artifact remove control.")
	}
	await click(last)
	await type(yesterday, "yesterday")
	expect(first.value).toBe(report.id)
	expect(today.value).toBe("today")
	expect(button(container, START).disabled).toBe(false)
	await submit(container.querySelector("form"))
	expect(api.started().map(({ body }) => body)).toEqual([
		expect.objectContaining({
			resources: [
				{ type: "artifact", artifact_id: report.id, version: 2, mount_path: "today" },
				{ type: "artifact", artifact_id: previous.id, version: 1, mount_path: "yesterday" },
			],
		}),
	])
	await mounted.unmount()
})

it.each([undefined, "choices"])(
	"lists and selects saved Files separately from the File deep link (%s)",
	async (deepLink) => {
		const api = server()
		const fetch = globalThis.fetch
		const reads: Array<string | null> = []
		const mountChecks: Array<string> = []
		const files = [
			{
				id: "file_upload",
				type: "file",
				filename: "report.csv",
				size: 19,
				origin: { type: "upload" },
			},
			{
				id: "file_output",
				type: "file",
				filename: "report.csv",
				size: 11,
				origin: { type: "session", session_id: "sesn_old", turn: 1, path: "report.csv" },
			},
		]
		let uploads = 0
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(
				typeof input === "object" && "url" in input ? input.url : input,
				"https://dashboard.test",
			)
			if (url.pathname === "/v1/files") {
				if (init?.method === "POST") {
					uploads += 1
				}
				const cursor = url.searchParams.get("page")
				reads.push(cursor)
				return Response.json(
					cursor === null ? { data: [], next_page: "more +" } : { data: files, next_page: null },
				)
			}
			if (url.pathname === "/v1/files/choices") {
				return Response.json(
					{ error: { type: "not_found_error", message: "File not found." } },
					{ status: 404 },
				)
			}
			const file = files.find(({ id }) => url.pathname === `/v1/files/${id}`)
			if (file === undefined) {
				return fetch(input, init)
			}
			mountChecks.push(file.id)
			return Response.json(file)
		})
		const mounted = await open(deepLink)
		try {
			const { container } = mounted
			const screen = within(container)
			expect(reads).toEqual([])
			await click(button(container, "Choose a saved File"))
			await click(await screen.findByRole("button", { name: "Load more Files" }))
			const picker = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Saved File" })
			expect(picker.options[1]?.textContent).toContain("19 B · Upload · file_upload")
			expect(picker.options[2]?.textContent).toContain("11 B · Session output · file_output")
			expect(button(container, "Use file").disabled).toBe(true)
			await choose(picker, "file_output")
			const candidate = await screen.findByRole("link", {
				name: "Preview selected report.csv (new tab)",
			})
			expect(candidate.getAttribute("href")).toBe("/files?file=file_output")
			expect(candidate.getAttribute("target")).toBe("_blank")
			expect(mountChecks).toEqual([])
			await click(button(container, "Use file"))
			if (deepLink === undefined) {
				await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
				await submit(container.querySelector("form"))
				await vi.waitFor(
					() =>
						expect(api.started().map(({ body }) => body)).toEqual([
							expect.objectContaining({ resources: [{ type: "file", file_id: "file_output" }] }),
						]),
					{ timeout: 5000 },
				)
			} else {
				await screen.findByText("This saved file is no longer available.")
				const preview = await screen.findByRole("link", { name: "Preview report.csv (new tab)" })
				expect(preview.getAttribute("href")).toBe("/files?file=file_output")
				expect(preview.closest("p")?.textContent).toBe("report.csv · read-only")
				expect(button(container, START).disabled).toBe(true)
				expect(api.started()).toEqual([])
			}
			expect(reads).toEqual([null, "more +"])
			expect(uploads).toBe(0)
		} finally {
			await mounted.unmount()
		}
	},
)

it("distinguishes same-name Memory Stores and Skills by the IDs that will be mounted", async () => {
	const api = server()
	const store = { ...notes, name: "Shared" }
	const otherStore = { ...store, id: "mstore_peer" }
	const skill = { ...report, name: "Shared", version: 1 }
	const otherSkill = { ...skill, id: "art_skill_peer" }
	api.state.memoryStores = [store, otherStore]
	api.state.existing.memoryStores = [store, otherStore]
	api.state.artifacts = [skill, otherSkill]
	api.state.existing.artifacts = [skill, otherSkill]
	const page = await open()
	try {
		const { container } = page
		await click(button(container, "Memory store"))
		await click(button(container, "Skill"))
		const stores = await vi.waitFor(() => chosenMount(container, otherStore.id))
		const skills = await vi.waitFor(() => chosenMount(container, otherSkill.id))
		expect(
			Array.from(stores.options)
				.slice(1)
				.map((item) => item.textContent),
		).toEqual([`Shared · ${store.id}`, `Shared · ${otherStore.id}`])
		expect(
			Array.from(skills.options)
				.slice(1)
				.map((item) => item.textContent),
		).toEqual([`Shared (v1) · ${skill.id}`, `Shared (v1) · ${otherSkill.id}`])
		await choose(stores, otherStore.id)
		await choose(skills, otherSkill.id)
		await vi.waitFor(() => expect(button(container, START).disabled).toBe(false))
		await submit(container.querySelector("form"))
		expect(api.started().map(({ body }) => body)).toEqual([
			expect.objectContaining({
				resources: [
					{ type: "memory_store", memory_store_id: otherStore.id, access: "read_write" },
					{ type: "skill", artifact_id: otherSkill.id },
				],
			}),
		])
	} finally {
		await page.unmount()
	}
})

it("displays the checked version even when the picker still has an older listing", async () => {
	const api = server()
	api.state.existing.artifacts = [{ ...report, version: 3 }]
	const mounted = await open()
	await click(button(mounted.container, "Artifact files"))
	await choose(await vi.waitFor(() => chosenMount(mounted.container, report.id)), report.id)
	expect(chosenMount(mounted.container, report.id).selectedOptions[0]?.textContent).toBe(
		`Report (v3) · ${report.id}`,
	)
	expect(button(mounted.container, START).disabled).toBe(false)
	await mounted.unmount()
})

it.each([
	[401, "Sign in again"],
	[404, "This saved file is no longer available."],
] as const)(
	"keeps a saved File draft recoverable after an unavailable metadata read (%i)",
	async (status, message) => {
		const { state, fileId, started } = server()
		state.fileStatus = status
		const page = await open(fileId)
		try {
			await vi.waitFor(() => expect(page.container.textContent).toContain(message), {
				timeout: 5000,
			})
			expect(button(page.container, "Start session").disabled).toBe(true)
			expect(started()).toEqual([])
			expect(page.container.querySelector('[aria-label="Remove file"]')).not.toBeNull()
		} finally {
			await page.unmount()
		}
	},
)

it(
	"blocks offline start while a selected upload is unresolved and ignores its discarded result",
	{ timeout: 30_000 },
	async () => {
		const api = server()
		const respond = Promise.withResolvers<Response>()
		const fetch = globalThis.fetch
		let signal: AbortSignal | undefined
		vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
			if (input.startsWith("/v1/files?")) {
				signal = init?.signal ?? undefined
				return respond.promise
			}
			return fetch(input, init)
		})
		const mounted = await open()
		const online = navigator.onLine
		try {
			const { container } = mounted
			window.dispatchEvent(new Event("offline"))
			await selectAttachment(container)
			await vi.waitFor(() => {
				expect(signal).toBeDefined()
				expect(button(container, "Start session").disabled).toBe(true)
			}, 5000)
			await submit(container.querySelector("form"))
			expect(api.started()).toEqual([])
			await click(button(container, "Cancel attachment"))
			await vi.waitFor(() => expect(signal?.aborted).toBe(true), 5000)
			window.dispatchEvent(new Event("online"))
			respond.resolve(Response.json({ id: api.fileId, filename: "input.bin" }, { status: 201 }))
			await settle()
			expect(container.textContent).not.toContain("input.bin · read-only")
			await vi.waitFor(() => expect(button(container, "Start session").disabled).toBe(false), 5000)
			await submit(container.querySelector("form"))
			await vi.waitFor(() => expect(api.started()).toHaveLength(1), 5000)
			expect(api.started()[0]?.body).not.toHaveProperty("resources")
		} finally {
			window.dispatchEvent(new Event(online ? "online" : "offline"))
			await mounted.unmount()
			respond.resolve(new Response(null, { status: 503 }))
		}
	},
)

it("rechecks an uploaded File when the Session owner refuses it", { timeout: 30_000 }, async () => {
	const api = server()
	const fetch = globalThis.fetch
	vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
		input.startsWith("/v1/files?")
			? Response.json({ id: api.fileId, filename: "input.bin" }, { status: 201 })
			: fetch(input, init),
	)
	const mounted = await open()
	try {
		const { container } = mounted
		await selectAttachment(container)
		await vi.waitFor(async () => {
			await settle()
			expect(container.textContent).toContain("input.bin · read-only")
		}, 10_000)
		api.state.createStatus = 404
		await submit(container.querySelector("form"))
		expect(api.started()).toHaveLength(1)
		await vi.waitFor(async () => {
			await settle()
			expect(container.textContent).toContain("This saved file is no longer available.")
		}, 10_000)
		expect(button(container, "Start session").disabled).toBe(true)
	} finally {
		await mounted.unmount()
	}
})

it("retains the selected File and path when the owner refuses an explicit create", async () => {
	const { state, fileId, started } = server()
	const fetch = globalThis.fetch
	const refreshed = Promise.withResolvers<void>()
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		if (input === `/v1/files/${fileId}` && state.fileStatus === 404) {
			await refreshed.promise
		}
		return fetch(input, init)
	})
	const page = await open(fileId)
	try {
		await vi.waitFor(() => expect(page.container.textContent).toContain("input.bin · read-only"))
		const path = [...page.container.querySelectorAll("label")].find(
			(label) => label.textContent === "File mount path",
		)?.control
		if (!path || path.tagName !== "INPUT") {
			throw new Error("Missing File mount path input")
		}
		await type(path as HTMLInputElement, "reference/input.bin")
		state.createStatus = 503
		await click(button(page.container, "Start session"))
		await vi.waitFor(() => expect(started()).toHaveLength(1))
		await vi.waitFor(() => expect(button(page.container, "Start session").disabled).toBe(false))

		state.createStatus = 404
		await click(button(page.container, "Start session"))
		await vi.waitFor(() =>
			expect(page.container.textContent).toContain("Saved file has been deleted."),
		)
		expect(started()).toHaveLength(2)
		expect(started()[1]).toEqual(started()[0])
		expect(started()[0]?.body).toMatchObject({
			resources: [{ type: "file", file_id: fileId, mount_path: "reference/input.bin" }],
		})
		expect((path as HTMLInputElement).value).toBe("reference/input.bin")
		expect(page.container.textContent).toContain("Checking saved file…")
		expect(path.closest("fieldset")?.disabled).toBe(false)
		expect(button(page.container, "Start session").disabled).toBe(true)
		refreshed.resolve()
		await vi.waitFor(() =>
			expect(page.container.textContent).toContain("This saved file is no longer available."),
		)
		expect(button(page.container, "Start session").disabled).toBe(true)
		await submit(page.container.querySelector("form"))
		expect(started()).toHaveLength(2)
	} finally {
		refreshed.resolve()
		await page.unmount()
	}
})

it("keeps uploaded Files while fixing duplicate, nested and literal mount paths", async () => {
	const { fileId, started } = server()
	const fetch = globalThis.fetch
	const files = ["file_second", "file_third"]
	let uploads = 0
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		if (typeof input === "string" && input.startsWith("/v1/files?")) {
			const id = files[uploads++]
			return Response.json({ id, filename: "input.bin" }, { status: 201 })
		}
		if (typeof input === "string" && files.some((id) => input === `/v1/files/${id}`)) {
			return Response.json({ type: "file", id: input.split("/").at(-1), filename: "input.bin" })
		}
		return fetch(input, init)
	})
	const page = await open(fileId)
	try {
		const inputs = () =>
			[...page.container.querySelectorAll("input")].filter((input) =>
				[...(input.labels ?? [])].some((label) => label.textContent === "File mount path"),
			)
		await selectAttachment(page.container)
		await vi.waitFor(() => expect(inputs()).toHaveLength(2))
		await selectAttachment(page.container)
		await vi.waitFor(() => expect(inputs()).toHaveLength(3))
		const [second, third, saved] = inputs()
		expect(saved?.value).toBe("")
		const invalid = () => inputs().map((input) => input.getAttribute("aria-invalid"))
		await vi.waitFor(() => expect(invalid()).toEqual(["true", "true", "true"]))
		await type(third!, "input.bin/notes")
		expect(invalid()).toEqual(["true", "true", "true"])
		await submit(page.container.querySelector("form"))
		expect(started()).toEqual([])
		await type(second!, " input.bin")
		await type(third!, "input.bin ")
		await vi.waitFor(() => expect(button(page.container, START).disabled).toBe(false))
		await submit(page.container.querySelector("form"))
		expect(started().map(({ body }) => body)).toEqual([
			expect.objectContaining({
				resources: [
					{ type: "file", file_id: files[0], mount_path: " input.bin" },
					{ type: "file", file_id: files[1], mount_path: "input.bin " },
					{ type: "file", file_id: fileId },
				],
			}),
		])
		expect(uploads).toBe(2)
	} finally {
		await page.unmount()
	}
})

it("retries the same Session with a corrected repository credential", async () => {
	const api = server()
	const page = await open()
	try {
		const { container } = page
		await click(await vi.waitFor(() => button(container, "Repository"), { timeout: 15_000 }))
		const { url, token } = await vi.waitFor(
			() => {
				const url = container.querySelector<HTMLInputElement>(
					'input[placeholder="https://github.com/owner/repo"]',
				)
				const token = container.querySelector<HTMLInputElement>('input[type="password"]')
				if (url === null || token === null) {
					throw new Error("Expected URL and token inputs for the repository.")
				}
				return { url, token }
			},
			{ timeout: 15_000 },
		)
		await type(url, "https://github.com/example/source")
		await type(token, "first-fixture-token")
		api.state.createStatus = 503
		await click(button(container, "Start session"))
		await vi.waitFor(() => expect(container.textContent).toContain("Unavailable."))
		await type(url, "  https://github.com/example/source  ")
		await type(token, "corrected-fixture-token")
		await click(button(container, "Start session"))
		await vi.waitFor(() => expect(api.started()).toHaveLength(2))
		const [first, second] = api.started()
		const key = first?.headers.get("idempotency-key")
		expect(key).toEqual(expect.any(String))
		expect(second?.headers.get("idempotency-key")).toBe(key)
		expect(first?.body).toMatchObject({
			resources: [{ authorization_token: "first-fixture-token" }],
		})
		expect(second?.body).toMatchObject({
			resources: [{ authorization_token: "corrected-fixture-token" }],
		})

		await type(token, "")
		await click(button(container, "Start session"))
		await vi.waitFor(() => expect(api.started()).toHaveLength(3))
		const withoutToken = api.started()[2]
		expect(withoutToken?.headers.get("idempotency-key")).not.toBe(key)
		expect(withoutToken?.body).toMatchObject({ resources: [{ type: "github_repository" }] })
		expect(JSON.stringify(withoutToken?.body)).not.toContain("authorization_token")

		await type(token, "new-fixture-token")
		await click(button(container, "Start session"))
		await vi.waitFor(() => expect(api.started()).toHaveLength(4))
		const withToken = api.started()[3]
		expect(withToken?.headers.get("idempotency-key")).not.toBe(
			withoutToken?.headers.get("idempotency-key"),
		)
		expect(withToken?.body).toMatchObject({
			resources: [{ authorization_token: "new-fixture-token" }],
		})
	} finally {
		await page.unmount()
	}
}, 30_000)

it.each(["revoked elsewhere", "removed from the selected vaults", "refused on retry"] as const)(
	"keeps a machine credential %s visible and blocks start until it is removed",
	async (change) => {
		const api = server()
		api.state.agent = { ...agent, mcp_servers: [] }
		const machine = {
			...credential("vcrd_source", "vlt_work"),
			auth: {
				type: "static_secret" as const,
				scope: { match: "prefix" as const, targets: ["https://source.example/"] },
				send: { type: "header" as const, name: "Authorization", value: "Bearer {token}" },
			},
		}
		api.state.credentials.set("vlt_work", [machine])
		api.state.existing.credentials = [machine]
		const mounted = await open()
		try {
			await check(mounted.container, "Use vault credentials")
			await check(mounted.container, "Vault vlt_work")
			await check(mounted.container, "Credential vcrd_source")
			expect(button(mounted.container, "Start session").disabled).toBe(false)

			if (change === "refused on retry") {
				api.state.createStatus = 503
				await click(button(mounted.container, "Start session"))
				await vi.waitFor(() => expect(mounted.container.textContent).toContain("Unavailable."))
			}
			if (change !== "removed from the selected vaults") {
				api.state.credentials.set("vlt_work", [])
				api.state.existing.credentials = []
				await refreshFromVisibility()
			} else {
				await check(mounted.container, "Vault vlt_work")
			}
			if (change === "refused on retry") {
				expect(button(mounted.container, "Start session").disabled).toBe(false)
				api.state.createStatus = 400
				await click(button(mounted.container, "Start session"))
				await vi.waitFor(() =>
					expect(mounted.container.textContent).toContain(
						"The selected machine credential is no longer available.",
					),
				)
				const [original, retry] = api.started()
				expect(original?.headers.get("idempotency-key")).toEqual(expect.any(String))
				expect(retry).toEqual(original)
				api.state.createStatus = 200
			}
			const attempts = change === "refused on retry" ? 2 : 0
			expect(button(mounted.container, "Start session").disabled).toBe(true)
			expect(mounted.container.textContent).toContain("vcrd_source")
			await submit(mounted.container.querySelector("form"))
			expect(api.started()).toHaveLength(attempts)
			await click(button(mounted.container, "Remove credential"))
			expect(button(mounted.container, "Start session").disabled).toBe(false)
			await submit(mounted.container.querySelector("form"))
			expect(api.started()).toHaveLength(attempts + 1)
			expect(api.started()[attempts]?.body).not.toHaveProperty("machine_credentials")
		} finally {
			await mounted.unmount()
		}
	},
)

const openSetup = async () => {
	return open()
}

it.each(["/agents/new", "/sessions/new"])(
	"keeps the model key choice explicit on %s",
	async (route) => {
		const key = "pcrd_" + "3".repeat(32)
		const sent = stubApi(({ path, method }) => {
			if (path === "/v1/auth/verify") {
				return { body: { role: "member" } }
			}
			if (path === "/auth/session") {
				return { status: 204, headers: { "checkfu-dashboard-scope": "fixture" }, body: null }
			}
			if (method === "POST" && path === "/v1/agents") {
				return {
					status: 400,
					body: { error: { type: "invalid_request_error", message: "Choose again." } },
				}
			}
			return {
				body: page(
					path.startsWith("/v1/provider_credentials")
						? [{ id: key, provider: "openai", display_name: "Work" }]
						: [],
				),
			}
		})
		const view = route === "/agents/new" ? await mountRoute("/agents/new") : await openSetup()
		try {
			const fields = within(view.container)
			const name = await fields.findByLabelText<HTMLInputElement>(
				route === "/agents/new" ? "Name" : "Agent name",
			)
			await type(name, "Triage")
			await type(await fields.findByLabelText<HTMLInputElement>("Model"), "gpt-4o-mini")
			const select = await fields.findByLabelText<HTMLSelectElement>("Model credential")
			await fields.findByRole("option", { name: /Work · OpenAI/u })
			expect(select.selectedOptions[0]?.textContent).toBe("Automatic")
			expect(fields.queryByRole("button", { name: "Add provider key" })).toBeNull()
			const deployment = fields.getByRole<HTMLOptionElement>("option", {
				name: "Deployment credentials",
			})
			const automatic = select.value
			const post = async (index: number) => {
				const save = button(view.container, "Create agent")
				expect(save.disabled).toBe(false)
				if (route === "/agents/new") {
					await submit(save.closest("form"))
				} else {
					await click(save)
				}
				const writes = () =>
					sent.filter(({ method, path }) => method === "POST" && path === "/v1/agents")
				await vi.waitFor(() => expect(writes()).toHaveLength(index + 1))
				await settle()
				return writes()[index]?.body
			}
			await choose(select, key)
			expect(await post(0)).toMatchObject({ model: { provider_credential_id: key } })
			await choose(select, deployment.value)
			expect(await post(1)).toMatchObject({ model: { provider_credential_id: null } })
			await choose(select, automatic)
			expect(await post(2)).not.toHaveProperty("model.provider_credential_id")
		} finally {
			await view.unmount()
		}
	},
)

it("keeps each first-session setup draft during an empty inventory refresh", async () => {
	const created = { ...agent, name: "Reading room helper", mcp_servers: [] }
	const reads = new Set<string>()
	let refresh: Promise<{ body: ReturnType<typeof page> }> | undefined
	stubApi(({ method, path }) => {
		const [pathname] = path.split("?")
		if (method === "POST" && pathname === "/v1/agents") {
			return { status: 201, body: created }
		}
		if (pathname === `/v1/agents/${created.id}`) {
			return { body: created }
		}
		if (refresh !== undefined && (pathname === "/v1/agents" || pathname === "/v1/environments")) {
			reads.add(pathname)
			return refresh
		}
		return { body: page([]) }
	})
	const { container, unmount } = await openSetup()
	const fields = within(container)
	const editThroughRefresh = async (label: string, value: string) => {
		const field = await fields.findByRole<HTMLInputElement>("textbox", { name: label })
		await type(field, value)
		const pending = Promise.withResolvers<{ body: ReturnType<typeof page> }>()
		reads.clear()
		refresh = pending.promise
		try {
			await refreshFromVisibility()
			await vi.waitFor(() => expect(reads).toEqual(new Set(["/v1/agents", "/v1/environments"])))
			await settle()
			expect(fields.getByRole("textbox", { name: label })).toBe(field)
		} finally {
			refresh = undefined
			pending.resolve({ body: page([]) })
		}
		await settle()
		expect(fields.getByRole("textbox", { name: label })).toBe(field)
		expect(field.value).toBe(value)
	}
	try {
		await editThroughRefresh("Agent name", created.name)
		expect(fields.queryByRole("textbox", { name: "Environment name" })).toBeNull()
		await type(await fields.findByRole<HTMLInputElement>("textbox", { name: "Model" }), "fixture")
		await click(button(container, "Create agent"))
		await click(await fields.findByRole("button", { name: "New environment" }))
		await editThroughRefresh("Environment name", "Reading room workspace")
		expect(fields.queryByRole("textbox", { name: "Agent name" })).toBeNull()
	} finally {
		await unmount()
	}
})

it(
	"keeps inline creates selected while their choice lists catch up",
	{ timeout: 30_000 },
	async () => {
		const createdAgent = {
			...agent,
			id: "agent_inline",
			name: "Inline agent",
			version: 2,
			model: { id: "fixture-model" },
			mcp_servers: [],
		}
		const createdEnvironment = {
			type: "environment",
			id: "env_inline",
			name: "Inline workspace",
			version: 1,
			archived_at: null,
		}
		const otherAgent = { ...createdAgent, id: "agent_other", name: "Other agent" }
		const otherEnvironment = { ...createdEnvironment, id: "env_other", name: "Other workspace" }
		let otherChoices = false
		let loseAgentReply = true
		const missing = { type: "error", error: { type: "api_error", message: "Unavailable." } }
		const requests = stubApi(({ method, path }) => {
			if (method === "POST" && path === "/v1/agents") {
				if (loseAgentReply) {
					loseAgentReply = false
					return { status: 503, body: missing }
				}
				return { status: 201, body: createdAgent }
			}
			if (method === "POST" && path === "/v1/environments") {
				return { status: 201, body: createdEnvironment }
			}
			if (method === "POST" && path === "/v1/sessions") {
				return { status: 201, body: { id: "sess_inline", type: "session" } }
			}
			if (path === "/v1/agents/" + createdAgent.id) {
				return { status: 502, body: missing }
			}
			if (path === "/v1/environments/" + createdEnvironment.id) {
				return { status: 502, body: missing }
			}
			if (path.startsWith("/v1/agents")) {
				return { body: page(otherChoices ? [otherAgent] : []) }
			}
			if (path.startsWith("/v1/environments")) {
				return { body: page(otherChoices ? [otherEnvironment] : []) }
			}
			return { body: page([]) }
		})
		const mounted = await openSetup()
		const { container } = mounted
		const control = (label: string) =>
			[...container.querySelectorAll("label")].find((item) => item.textContent === label)?.control
		try {
			const task = "  Review the source carefully.\n"
			const taskField = control("Task")
			if (taskField?.tagName !== "TEXTAREA") {
				throw new Error("Expected a Task input.")
			}
			await type(taskField as HTMLTextAreaElement, task)
			const model = await vi.waitFor(() => {
				const field = control("Model")
				expect(field?.tagName).toBe("INPUT")
				return field as HTMLInputElement
			})
			await type(model, createdAgent.model.id)
			await click(button(container, "Create agent"))
			await vi.waitFor(() => expect(container.textContent).toContain("Unavailable."))
			await click(button(container, "Retry creating agent"))
			await vi.waitFor(() => expect(container.textContent).not.toContain("Create your first agent"))
			const agentWrites = requests.filter(
				({ method, path }) => method === "POST" && path === "/v1/agents",
			)
			expect(agentWrites).toHaveLength(2)
			expect(agentWrites[1]).toEqual(agentWrites[0])

			await click(button(container, "New environment"))
			await click(button(container, "Create environment"))
			await vi.waitFor(() =>
				expect(control("Environment")).toMatchObject({ value: createdEnvironment.id }),
			)
			otherChoices = true
			await refreshFromVisibility()
			await vi.waitFor(() => {
				expect(control("Agent")).toMatchObject({ value: createdAgent.id })
				expect(control("Environment")).toMatchObject({ value: createdEnvironment.id })
				expect(button(container, "Start session").disabled).toBe(false)
			})
			expect(
				requests.filter(({ method, path }) => method === "POST" && path === "/v1/environments"),
			).toHaveLength(1)

			const picker = control("Environment")
			if (picker?.tagName !== "SELECT") {
				throw new Error("Expected an Environment picker.")
			}
			await choose(picker as HTMLSelectElement, otherEnvironment.id)
			await click(button(container, "Start session"))
			const starts = requests.filter(
				({ method, path }) => method === "POST" && path === "/v1/sessions",
			)
			expect(starts.map((request) => request.body)).toEqual([
				{
					agent: { type: "agent", id: createdAgent.id, version: createdAgent.version },
					environment_id: otherEnvironment.id,
					title: null,
					initial_events: [{ type: "user.message", content: [{ type: "text", text: task }] }],
				},
			])
		} finally {
			await mounted.unmount()
		}
	},
)

it("starts in the workspace's default environment when it has none, and repeats a lost start as it was", async () => {
	let starts = 0
	const requests = stubApi(({ method, path }) => {
		if (method === "POST" && path === "/v1/sessions") {
			starts += 1
			return starts === 1
				? {
						status: 503,
						body: { type: "error", error: { type: "api_error", message: "Unavailable." } },
					}
				: { status: 201, body: { id: "sess_default", type: "session" } }
		}
		if (path === `/v1/agents/${agent.id}`) {
			return { body: { ...agent, mcp_servers: [] } }
		}
		if (path.startsWith("/v1/agents")) {
			return { body: page([{ ...agent, mcp_servers: [] }]) }
		}
		if (path.startsWith("/v1/environments")) {
			// The first start made the default environment before its answer was lost.
			return {
				body: page(
					starts === 0 ? [] : [{ id: "env_made", name: "default", version: 1, archived_at: null }],
				),
			}
		}
		return { body: page([]) }
	})
	const mounted = await openSetup()
	const { container } = mounted
	try {
		await vi.waitFor(() => expect(button(container, "Start session").disabled).toBe(false))
		expect(container.textContent).toContain("Runs in the workspace’s default environment.")
		expect(container.textContent).not.toContain("Create your first environment")
		await click(button(container, "Start session"))
		await vi.waitFor(() => expect(container.textContent).toContain("Unavailable."))
		await refreshFromVisibility()
		await vi.waitFor(() => expect(button(container, "Start session").disabled).toBe(false))
		await click(button(container, "Start session"))
		await vi.waitFor(() => expect(starts).toBe(2))
		const [first, second] = requests.filter(({ method }) => method === "POST")
		expect(first?.body).toEqual({
			agent: { type: "agent", id: agent.id, version: agent.version },
			title: null,
		})
		expect(second?.body).toEqual(first?.body)
		expect(second?.headers.get("idempotency-key")).toBe(first?.headers.get("idempotency-key"))
	} finally {
		await mounted.unmount()
	}
})

it("lets a peer's owner be used after a refused inline create", async () => {
	let peerCreated = false
	const requests = stubApi(({ method, path }) => {
		if (method === "POST" && path === "/v1/environments") {
			peerCreated = true
			return {
				status: 422,
				body: { type: "error", error: { type: "invalid_request_error", message: "Refused." } },
			}
		}
		if (method === "POST" && path === "/v1/sessions") {
			return { status: 201, body: { id: "sess_peer", type: "session" } }
		}
		if (path === `/v1/agents/${agent.id}`) {
			return { body: { ...agent, mcp_servers: [] } }
		}
		if (path.startsWith("/v1/agents")) {
			return { body: page([{ ...agent, mcp_servers: [] }]) }
		}
		if (path.startsWith("/v1/environments")) {
			return {
				body: page(
					peerCreated
						? [{ id: "env_peer", name: "Peer's workspace", version: 1, archived_at: null }]
						: [],
				),
			}
		}
		return { body: page([]) }
	})
	const mounted = await openSetup()
	const { container } = mounted
	try {
		const task = await vi.waitFor(() => {
			const input = container.querySelector("textarea")
			if (input === null) {
				throw new Error("Expected a Task input.")
			}
			return input
		})
		await type(task, "Keep the Task")
		await click(button(container, "New environment"))
		await click(button(container, "Create environment"))
		await vi.waitFor(() => expect(container.textContent).toContain("Refused."))
		await click(button(container, "Cancel"))
		const start = await vi.waitFor(() => {
			const control = button(container, "Start session")
			expect(control.disabled).toBe(false)
			return control
		})
		await click(start)
		const writes = requests.filter(({ method }) => method === "POST")
		expect(writes.map(({ path }) => path)).toEqual(["/v1/environments", "/v1/sessions"])
		expect(writes[1]?.body).toMatchObject({
			agent: { id: agent.id, version: agent.version },
			environment_id: "env_peer",
			initial_events: [
				{ type: "user.message", content: [{ type: "text", text: "Keep the Task" }] },
			],
		})
	} finally {
		await mounted.unmount()
	}
})

it.each([404, 200])(
	"retains a confirmed Agent detail through refresh failures (%i)",
	async (goneStatus) => {
		const created = { ...agent, id: "agent_created", name: "First version", mcp_servers: [] }
		const latest = { ...created, version: 2, name: "Second version" }
		const peak = { ...created, version: 3, name: "Third version" }
		const other = { ...created, id: "agent_other", name: "Other Agent" }
		const error = { type: "error", error: { type: "api_error", message: "Unavailable." } }
		let detail: "ready" | "unavailable" | "stalled" | "gone" = "ready"
		let listed = false
		let listedAgent: JsonAgent | undefined = created
		const stalled = Promise.withResolvers<{ status: number; body: unknown }>()
		let start: "accept" | "lost" | "archived" = "accept"
		const requests = stubApi(({ method, path }) => {
			if (method === "POST" && path === "/v1/agents") {
				return { status: 201, body: created }
			}
			if (method === "POST" && path === "/v1/sessions") {
				if (start === "lost") {
					return { status: 503, body: error }
				}
				if (start === "archived") {
					return {
						status: 409,
						body: {
							type: "error",
							error: { type: "invalid_request_error", message: "Agent is archived." },
						},
					}
				}
				return { status: 201, body: { id: "sess_replacement", type: "session" } }
			}
			if (path === "/v1/agents/" + created.id) {
				switch (detail) {
					case "ready":
						return { body: latest }
					case "unavailable":
						return { status: 502, body: error }
					case "stalled":
						return stalled.promise
					case "gone":
						return {
							status: goneStatus,
							body: goneStatus === 404 ? error : { ...peak, archived_at: AT },
						}
				}
			}
			if (path === `/v1/agents/${other.id}`) {
				return { body: other }
			}
			if (path.startsWith("/v1/agents")) {
				return {
					body: page(listed ? [...(listedAgent === undefined ? [] : [listedAgent]), other] : []),
				}
			}
			if (path.startsWith("/v1/environments")) {
				return {
					body: page([{ id: "env_ready", name: "Workspace", version: 1, archived_at: null }]),
				}
			}
			return { body: page([]) }
		})
		const mounted = await openSetup()
		const { container } = mounted
		const options = () =>
			[...container.querySelectorAll("option")].map((option) => option.textContent)
		try {
			const model = await vi.waitFor(() => {
				const input = [...container.querySelectorAll("label")].find(
					(label) => label.textContent === "Model",
				)?.control
				expect(input?.tagName).toBe("INPUT")
				return input as HTMLInputElement
			})
			await type(model, created.model.id)
			await click(button(container, "Create agent"))
			await vi.waitFor(() => expect(options()).toContainEqual(expect.stringContaining(latest.name)))

			listed = true
			detail = "unavailable"
			await refreshFromVisibility()
			expect(options()).toContainEqual(expect.stringContaining(latest.name))
			expect(options()).not.toContainEqual(expect.stringContaining(created.name))
			expect(button(container, "Start session").disabled).toBe(false)
			listedAgent = peak
			await refreshFromVisibility()
			expect(options()).toContainEqual(expect.stringContaining(peak.name))
			listedAgent = undefined
			detail = "ready"
			await refreshFromVisibility()
			expect(options()).toContainEqual(expect.stringContaining(peak.name))
			expect(options()).not.toContainEqual(expect.stringContaining(latest.name))

			const task = container.querySelector("textarea")
			if (task === null) {
				throw new Error("Expected a Session task input.")
			}
			await type(task, "Keep the draft task")
			start = "lost"
			await click(button(container, "Start session"))
			await vi.waitFor(() => expect(button(container, "Start session").disabled).toBe(false))
			detail = goneStatus === 404 ? "stalled" : "unavailable"
			start = "archived"
			await click(button(container, "Start session"))
			await vi.waitFor(() => expect(container.textContent).toContain("Agent is archived."))
			if (goneStatus === 200) {
				await type(task, "A different task")
				await click(button(container, "Start session"))
				await vi.waitFor(() => {
					expect(container.textContent).toContain("Agent is archived.")
					expect(button(container, "Start session").disabled).toBe(false)
				})
				await type(task, "Keep the draft task")
			}
			detail = "gone"
			if (goneStatus === 404) {
				stalled.resolve({ status: 404, body: error })
			} else {
				await refreshFromVisibility()
			}
			await vi.waitFor(() =>
				expect(options()).not.toContainEqual(expect.stringContaining(peak.name)),
			)
			expect(button(container, "Start session").disabled).toBe(true)
			expect(task.value).toBe("Keep the draft task")
			expect(options()).not.toContainEqual(expect.stringContaining(peak.name))
			detail = "unavailable"
			await refreshFromVisibility()
			expect(options()).not.toContainEqual(expect.stringContaining(created.name))
			expect(button(container, "Start session").disabled).toBe(true)
			const picker = [...container.querySelectorAll("label")].find(
				(label) => label.textContent === "Agent",
			)?.control
			if (picker?.tagName !== "SELECT") {
				throw new Error("Expected an Agent picker.")
			}
			await choose(picker as HTMLSelectElement, other.id)
			start = "accept"
			await click(button(container, "Start session"))
			const writes = requests.filter(
				({ path, method }) => path === "/v1/sessions" && method === "POST",
			)
			const replacement = writes.at(-1)
			expect(writes.slice(0, -1)).toMatchObject([
				{ body: { agent: { id: peak.id, version: peak.version } } },
				{ body: { agent: { id: peak.id, version: peak.version } } },
				...(goneStatus === 200
					? [{ body: { initial_events: [{ content: [{ text: "A different task" }] }] } }]
					: []),
			])
			expect(replacement).toMatchObject({
				body: {
					agent: { id: other.id, version: other.version },
					initial_events: [
						{ type: "user.message", content: [{ type: "text", text: "Keep the draft task" }] },
					],
				},
			})
			expect(writes[1]?.body).toEqual(writes[0]?.body)
			const firstKey = writes[0]?.headers.get("idempotency-key")
			expect(firstKey).toEqual(expect.any(String))
			expect(writes[1]?.headers.get("idempotency-key")).toBe(firstKey)
			if (goneStatus === 200) {
				expect(writes[2]?.headers.get("idempotency-key")).not.toBe(firstKey)
			}
			expect(replacement?.headers.get("idempotency-key")).not.toBe(firstKey)
		} finally {
			stalled.resolve({ status: 404, body: error })
			await mounted.unmount()
		}
	},
)

it.each([false, true])(
	"keeps a Session upload blocking after picking a saved File (failed %s)",
	async (failed) => {
		const api = server()
		const page = await open()
		try {
			await pickWhileUploading(page.container, START, failed, () =>
				api.started().map(({ body }) => body),
			)
		} finally {
			await page.unmount()
		}
	},
)
