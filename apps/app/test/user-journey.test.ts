// @vitest-environment happy-dom
import { CredentialId } from "../../../packages/domain/src/Vault/Credential.id.ts"
import { Checkfu } from "@checkfu/sdk"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { FileId, VaultId } from "@checkfu/sdk/Schemas"
import { File as HttpFile } from "node:buffer"
import { fireEvent, getByRole, waitFor as waitForDom } from "@testing-library/dom"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { EventSource as HttpEventSource } from "eventsource"
import { Headers as HttpHeaders, Request as HttpRequest, Response as HttpResponse } from "undici"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import dashboard from "../worker.ts"
import {
	button,
	click,
	flush,
	mountRoute,
	refreshFromVisibility,
	settle,
	submit,
	type,
} from "./native-dom.ts"

const ORIGIN = "https://dashboard.test"
const readAgentVersion = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.Finite }))
const readResourceId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))

// A lazy route or its HTTP reads can take longer than the DOM helper's default
// when the release suites run together. Each wait still requires the user-visible state.
const waitFor: typeof waitForDom = (check, options) =>
	waitForDom(check, { timeout: 5000, ...options })
let consoleErrors: Array<ReadonlyArray<unknown>> = []

const field = (container: HTMLElement, label: string) => {
	const named = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
		`[aria-label="${label}"]`,
	)
	if (named !== null) {
		return named
	}
	const match = [...container.querySelectorAll("label")].find(
		(element) => element.textContent === label,
	)
	const element = match?.control
	if (
		element === null ||
		element === undefined ||
		!["INPUT", "TEXTAREA"].includes(element.tagName)
	) {
		throw new Error(
			`No field labelled ${label}. Visible page: ${container.textContent?.slice(0, 5000)}`,
		)
	}
	return element as HTMLInputElement | HTMLTextAreaElement
}

const link = (container: HTMLElement, text: string) => {
	const element = [...container.querySelectorAll("a")].find(
		(element) => element.textContent?.trim() === text,
	)
	if (element === undefined) {
		throw new Error(`No link labelled ${text}`)
	}
	return element
}

const choose = async (container: HTMLElement, label: string, name: string) => {
	await waitFor(() => {
		const control = [...container.querySelectorAll("label")].find(
			(element) => element.textContent === label,
		)?.control
		if (control?.tagName !== "SELECT") {
			throw new Error(`No select labelled ${label}`)
		}
		const select = control as HTMLSelectElement
		const option = [...select.options].find((option) => option.textContent?.includes(name))
		if (option === undefined) {
			throw new Error(`No option ${name} in ${label}`)
		}
		fireEvent.change(select, { target: { value: option.value } })
	})
	await settle()
}

const open = async (
	apiFetch: typeof globalThis.fetch,
	path: string,
	publicApiUrl = () => "https://api.test",
) => {
	// The Worker runs in a server realm; a browser's Response hides Set-Cookie.
	vi.stubGlobal("Request", HttpRequest)
	vi.stubGlobal("Response", HttpResponse)
	vi.stubGlobal("Headers", HttpHeaders)
	const env = {
		CHECKFU_API_KEY: TEST_API_KEY,
		API: { fetch: apiFetch },
		ASSETS: {
			fetch: () => Promise.reject(new Error("Unexpected asset request in the DOM journey")),
		},
	}
	let cookie = ""
	const fetchDashboard: typeof globalThis.fetch = async (input, init) => {
		const body = init?.body
		// The DOM and Node use different Blob implementations; model the bytes sent over HTTP.
		const transport =
			body !== undefined &&
			body !== null &&
			typeof body === "object" &&
			"arrayBuffer" in body &&
			typeof body.arrayBuffer === "function"
				? { ...init, body: new Uint8Array(await body.arrayBuffer()) }
				: init
		const request = new Request(
			typeof input === "string" || "href" in input ? new URL(String(input), ORIGIN) : input,
			transport,
		)
		const headers = request.headers
		if (cookie !== "") {
			headers.set("cookie", cookie)
		}
		if (request.method !== "GET" && request.method !== "HEAD") {
			headers.set("origin", ORIGIN)
		}
		if (request.method === "POST" && new URL(request.url).pathname === "/v1/files") {
			// A browser's HTTP transport supplies this header for a File body.
			headers.set("content-length", String((await request.clone().arrayBuffer()).byteLength))
		}
		const response = await dashboard.fetch(request, {
			...env,
			CHECKFU_PUBLIC_API_URL: publicApiUrl(),
		})
		const saved = response.headers.get("set-cookie")
		if (saved !== null) {
			cookie = saved.split(";")[0] ?? ""
		}
		return response
	}
	const renewSignIn = async () => {
		const signedIn = await fetchDashboard(`${ORIGIN}/auth/sign-in`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ key: TEST_API_KEY }).toString(),
		})
		expect(signedIn.status).toBe(204)
		expect(cookie).not.toBe("")
		expect((await fetchDashboard(`${ORIGIN}/auth/session`)).status).toBe(204)
	}
	await renewSignIn()
	vi.stubGlobal("fetch", fetchDashboard)
	vi.stubGlobal(
		"EventSource",
		class extends HttpEventSource {
			constructor(url: string) {
				super(new URL(url, ORIGIN), { fetch: fetchDashboard })
			}
		},
	)
	const page = await mountRoute(path)
	const address = () => new URL(page.location().url, ORIGIN)
	return { ...page, address, fetchDashboard, renewSignIn }
}

const clickAndNavigate = async (page: Awaited<ReturnType<typeof open>>, element: HTMLElement) => {
	const seq = page.location().seq
	await click(element)
	await waitFor(() => expect(page.location().seq).toBeGreaterThan(seq))
}

const createModel = "create-recovery-model"
const standaloneCreates = [
	{ kind: "agents", route: "/agents/new", title: "New agent", action: "Create agent" },
	{
		kind: "environments",
		route: "/environments/new",
		title: "New environment",
		action: "Create environment",
	},
	{
		kind: "vaults",
		route: "/vaults/new?server=reading-room",
		title: "New vault",
		action: "Create vault",
	},
	{
		kind: "memory-stores",
		route: "/memory-stores/new",
		title: "New memory store",
		action: "Create store",
	},
] as const

const interruptedCreateJourney = async (
	apiFetch: typeof globalThis.fetch,
	{ kind, route, title, action }: (typeof standaloneCreates)[number],
	edit: boolean,
) => {
	const owner = new Checkfu({ baseUrl: "https://api.test", apiKey: TEST_API_KEY, fetch: apiFetch })
	const list = {
		agents: () => owner.agents.list(),
		environments: () => owner.environments.list(),
		vaults: () => owner.vaults.list(),
		"memory-stores": () => owner.memoryStores.list(),
	}[kind]
	const listedIds = async () => (await list()).data.map(({ id }) => id)
	const writes: Array<{ key: string | null; body: string }> = []
	const rejectedSessions: Array<number> = []
	let originalId: string | undefined
	let acceptedId: string | undefined
	let receiptReads = 0
	const endpoint = kind === "memory-stores" ? "/v1/memory_stores" : `/v1/${kind}`
	const interrupted: typeof globalThis.fetch = async (input, init) => {
		const request =
			typeof input === "object" && "method" in input ? input : new Request(input, init)
		const pathname = new URL(request.url).pathname
		if (
			request.method === "GET" &&
			acceptedId !== undefined &&
			pathname === `${endpoint}/${acceptedId}`
		) {
			receiptReads++
			if (receiptReads === 1) {
				return Response.json(
					{ error: { type: "rate_limit_error", message: "Try checking the change again." } },
					{ status: 429 },
				)
			}
		}
		if (request.method !== "POST" || pathname !== endpoint) {
			return apiFetch(input, init)
		}
		const response = await apiFetch(input, init)
		if (writes.length === 1) {
			expect(response.ok).toBe(true)
			originalId = readResourceId(await response.json()).id
			return Response.json(
				{ error: { type: "api_error", message: "The create response was lost." } },
				{ status: 503 },
			)
		}
		if (edit && writes.length === 3) {
			expect(response.ok).toBe(true)
			acceptedId = readResourceId(await response.json()).id
			const type = {
				agents: "agent",
				environments: "environment",
				vaults: "vault",
				"memory-stores": "memory_store",
			}[kind]
			return Response.json({ id: acceptedId, type, pending: true }, { status: 202 })
		}
		return response
	}
	const openCreate = async () => {
		const page = await open(interrupted, route)
		const fetchObserved: typeof fetch = async (input, init) => {
			const request = new Request(
				typeof input === "string" || "href" in input ? new URL(String(input), ORIGIN) : input,
				init,
			)
			const path = new URL(request.url).pathname
			if (request.method === "POST" && path === endpoint) {
				writes.push({
					key: request.headers.get("idempotency-key"),
					body: await request.clone().text(),
				})
			}
			const response = await page.fetchDashboard(request)
			if (
				path === "/auth/session" &&
				!request.headers.has(DASHBOARD_SCOPE_HEADER) &&
				response.status === 401
			) {
				rejectedSessions.push(response.status)
			}
			return response
		}
		vi.stubGlobal("fetch", fetchObserved)
		return page
	}
	const expire = async (page: Awaited<ReturnType<typeof open>>) => {
		expect((await page.fetchDashboard("/auth/sign-out", { method: "POST" })).status).toBe(204)
	}
	const page = await openCreate()
	const usesInlineSignIn = kind === "agents" || kind === "environments"
	const name = "Reading room"
	const submittedName = edit ? "Reading room annex" : name
	try {
		await waitFor(() => expect(page.container.querySelector("h1")?.textContent).toBe(title))
		await type(await waitFor(() => field(page.container, "Name")), name)
		if (kind === "agents") {
			await type(field(page.container, "Model"), createModel)
			await type(field(page.container, "System prompt"), "Summarize the reading room inventory.")
		} else if (kind !== "vaults") {
			await type(field(page.container, "Description"), "Keep the inventory for the reading room.")
			if (kind === "environments") {
				await choose(page.container, "Network access", "Limited")
			}
		}
		await click(button(page.container, action))
		await waitFor(() =>
			expect(page.container.textContent).toContain("The create response was lost."),
		)
		expect(originalId).toEqual(expect.any(String))
		await waitFor(async () => expect(await listedIds()).toEqual([originalId]))
		await expire(page)
		await click(button(page.container, action))
		if (usesInlineSignIn) {
			await waitFor(() => expect(field(page.container, "API key")).toBeDefined())
		} else {
			const signIn = await waitFor(() => link(page.container, "Sign in (new tab)"))
			expect(signIn.getAttribute("href")).toBe("/sign-in")
			expect(signIn.target).toBe("_blank")
			expect(signIn.rel).toBe("noopener noreferrer")
		}
		await refreshFromVisibility()
		await waitFor(() => expect(rejectedSessions).toEqual([401]))
		expect(page.address().href).toBe(new URL(route, ORIGIN).href)
		if (usesInlineSignIn) {
			await type(field(page.container, "API key"), TEST_API_KEY)
			await click(button(page.container, "Sign in"))
		} else {
			expect(field(page.container, "Name").value).toBe(name)
			await page.renewSignIn()
		}
		await refreshFromVisibility()
		await waitFor(() => expect(field(page.container, "Name").value).toBe(name))
		expect(writes).toHaveLength(2)
		expect(writes[0]?.key).toEqual(expect.any(String))
		expect(writes[1]).toEqual(writes[0])
		// A whitespace-only edit normalizes back to the original request.
		await type(field(page.container, "Name"), edit ? submittedName : ` ${name} `)
		await click(button(page.container, action))
		if (edit) {
			await waitFor(() =>
				expect(page.container.textContent).toContain(`Change accepted for ${acceptedId}`),
			)
			expect(acceptedId).toEqual(expect.any(String))
			expect(receiptReads).toBe(1)
			expect(button(page.container, action).disabled).toBe(true)
			await expire(page)
			await refreshFromVisibility()
			await waitFor(() => expect(rejectedSessions).toEqual([401, 401]))
			expect(page.address().href).toBe(new URL(route, ORIGIN).href)
			expect(page.container.textContent).toContain(`Change accepted for ${acceptedId}`)
			expect(receiptReads).toBe(1)
			if (kind === "environments") {
				await click(button(page.container, "Check change"))
				await waitFor(() => expect(field(page.container, "API key")).toBeDefined())
				expect(receiptReads).toBe(2)
				await type(field(page.container, "API key"), TEST_API_KEY)
				await click(button(page.container, "Sign in"))
			} else {
				await page.renewSignIn()
				await click(button(page.container, "Check change"))
			}
			await waitFor(() => expect(receiptReads).toBeGreaterThanOrEqual(2))
			expect(writes).toHaveLength(3)
			if (kind !== "agents") {
				const saved = await waitFor(() =>
					link(page.container, kind === "environments" ? "Open environment" : "Open resource"),
				)
				if (kind === "environments") {
					expect(receiptReads).toBe(3)
					await clickAndNavigate(page, saved)
				} else {
					expect(receiptReads).toBe(2)
					await page.navigate(saved.pathname + saved.search + saved.hash)
				}
			}
		}
		await waitFor(() => expect(page.container.querySelector("h1")?.textContent).toBe(submittedName))
		expect(writes).toHaveLength(3)
		if (edit) {
			expect(writes[2]?.key).toEqual(expect.any(String))
			expect(writes[2]?.key).not.toBe(writes[0]?.key)
			expect(writes[2]?.body).not.toBe(writes[0]?.body)
			expect(acceptedId).not.toBe(originalId)
			await waitFor(async () =>
				expect(new Set(await listedIds())).toEqual(new Set([originalId, acceptedId])),
			)
			expect(page.address().pathname).toBe(`/${kind}/${acceptedId}`)
		} else {
			expect(writes[2]).toEqual(writes[0])
			await waitFor(async () => expect(await listedIds()).toEqual([originalId]))
			expect(page.address().pathname).toBe(`/${kind}/${originalId}`)
		}
		expect(page.address().search).toBe(kind === "vaults" ? "?server=reading-room" : "")
		expect(page.location().hash).toBe(kind === "vaults" ? "#vault-credentials" : "")
	} finally {
		await page.unmount()
	}
	const fresh = await openCreate()
	try {
		await waitFor(() => expect(fresh.container.querySelector("h1")?.textContent).toBe(title))
		await waitFor(() => expect(field(fresh.container, "Name").value).toBe(""))
		expect(writes).toHaveLength(3)
		if (!edit && kind !== "agents") {
			await type(field(fresh.container, "Name"), name)
			await expire(fresh)
			await click(button(fresh.container, action))
			if (kind === "environments") {
				await waitFor(() => expect(field(fresh.container, "API key")).toBeDefined())
				await refreshFromVisibility()
				expect(fresh.address().pathname).toBe(route)
				await type(field(fresh.container, "API key"), TEST_API_KEY)
				await click(button(fresh.container, "Sign in"))
				await waitFor(() => expect(field(fresh.container, "Name").value).toBe(name))
			} else {
				await waitFor(() => expect(fresh.address().pathname).toBe("/sign-in"))
				expect(fresh.address().searchParams.get("redirect")).toBe(route)
			}
			expect(writes).toHaveLength(4)
			expect(writes[3]?.key).not.toBe(writes[0]?.key)
			expect((await list()).data.map(({ id }) => id)).toEqual([originalId])
		}
	} finally {
		await fresh.unmount()
	}
}

const memoryJourney = async (apiFetch: typeof globalThis.fetch) => {
	const otherUser = new Checkfu({
		baseUrl: "https://api.test",
		apiKey: TEST_API_KEY,
		fetch: apiFetch,
	})
	const page = await open(apiFetch, "/memory-stores/new")
	try {
		await waitFor(
			() => {
				expect(
					page.container.querySelector("h1")?.textContent,
					page.container.textContent ?? "",
				).toBe("New memory store")
			},
			{ timeout: 5000 },
		)
		await type(field(page.container, "Name"), "Shared handbook")
		await click(button(page.container, "Create store"))
		await waitFor(
			() => expect(page.container.querySelector("h1")?.textContent).toBe("Shared handbook"),
			{ timeout: 5000 },
		)
		await type(field(page.container, "Path"), "/notes/guide.md")
		await type(field(page.container, "Content"), "Original café 🧪\n")
		await click(button(page.container, "Add memory"))
		await waitFor(
			() => expect(page.container.querySelector("h1")?.textContent).toBe("/notes/guide.md"),
			{ timeout: 5000 },
		)
		await waitFor(() => expect(field(page.container, "Content").value).toBe("Original café 🧪\n"))
		await type(field(page.container, "Content"), "My unsaved draft\n")
		const stores = await otherUser.memoryStores.list()
		const store = stores.data[0]
		if (store === undefined) {
			throw new Error("The UI-created store was not persisted")
		}
		const listed = await otherUser.memoryStores.memories.list(store.id)
		const memory = listed.data[0]
		if (memory === undefined) {
			throw new Error("The UI-created memory was not persisted")
		}
		await otherUser.memoryStores.memories.update(store.id, memory.id, {
			content: "A teammate's new version\n",
		})
		await click(button(page.container, "Save"))
		await waitFor(() => expect(page.container.querySelector('[role="alert"]')).not.toBeNull())
		expect(field(page.container, "Content").value).toBe("My unsaved draft\n")
		expect((await otherUser.memoryStores.memories.retrieve(store.id, memory.id)).content).toBe(
			"A teammate's new version\n",
		)
		// Refetch through navigation, as a user returning to the file would.
		await click(link(page.container, "Shared handbook"))
		await waitFor(() => expect(link(page.container, "/notes/guide.md")).toBeDefined())
		await click(link(page.container, "/notes/guide.md"))
		await waitFor(() =>
			expect(field(page.container, "Content").value).toBe("A teammate's new version\n"),
		)
		await type(field(page.container, "Content"), "A deliberate new edit\n")
		await click(button(page.container, "Save"))
		await waitFor(async () =>
			expect((await otherUser.memoryStores.memories.retrieve(store.id, memory.id)).content).toBe(
				"A deliberate new edit\n",
			),
		)
	} finally {
		await page.unmount()
	}
}

const agentJourney = async (apiFetch: typeof globalThis.fetch) => {
	const otherUser = new Checkfu({
		baseUrl: "https://api.test",
		apiKey: TEST_API_KEY,
		fetch: apiFetch,
	})
	const writes: Array<{ readonly key: string | null; readonly body: string }> = []
	const loseCreateResponse: typeof globalThis.fetch = async (input, init) => {
		const request =
			typeof input === "object" && "method" in input ? input : new Request(input, init)
		if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/agents") {
			return apiFetch(input, init)
		}
		writes.push({
			key: request.headers.get("idempotency-key"),
			body: await request.clone().text(),
		})
		const response = await apiFetch(input, init)
		if (writes.length === 1) {
			expect(response.ok).toBe(true)
			await response.arrayBuffer()
			return Response.json(
				{
					error: {
						type: "api_error",
						message: "Connection interrupted after the Agent was accepted.",
					},
				},
				{ status: 502 },
			)
		}
		return response
	}
	await flush(async () => {
		const { loadAgentSource } = await import("../src/agent-source.ts")
		await loadAgentSource()
	})
	const page = await open(loseCreateResponse, "/agents/new")
	try {
		const yaml = await waitFor(
			() => {
				expect(page.container.querySelector("h1")?.textContent).toBe("New agent")
				return button(page.container, "YAML")
			},
			{ timeout: 3000 },
		)
		await click(yaml)
		await waitFor(() => expect(field(page.container, "Agent definition")).toBeDefined(), {
			timeout: 10_000,
		})
		const source = [
			"name: Shared reporter",
			"model: gpt-6.2-sol",
			"system: Original agent instructions.",
			"metadata: {team: reporting}",
			"tools:",
			"  - type: custom",
			"    name: lookup_report",
			"    description: Look up a report by its reference.",
			"    input_schema:",
			"      type: object",
			"      properties:",
			"        reference: {type: string}",
			"      required: [reference]",
			"  - type: openapi_toolset",
			"    name: reports",
			"    default_config:",
			"      permission_policy: {type: always_ask}",
			"    configs:",
			"      - {name: getReport, permission_policy: {type: always_allow}}",
			"      - {name: archiveReport, enabled: false}",
			"    document:",
			"      openapi: 3.1.0",
			"      info: {title: Reports, version: '1'}",
			"      servers: [{url: 'https://reports.example.com'}]",
			"      paths:",
			"        /reports:",
			"          get:",
			"            operationId: listReports",
			"            summary: List reports.",
			"            responses: {'200': {description: Success}}",
			"        /reports/latest:",
			"          get:",
			"            operationId: getReport",
			"            responses: {'200': {description: Success}}",
			"        /reports/archive:",
			"          post:",
			"            operationId: archiveReport",
			"            responses: {'200': {description: Success}}",
		].join("\n")
		await type(field(page.container, "Agent definition"), `${source}\nunknown_field: reject this\n`)
		await waitFor(() =>
			expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
				"unknown_field",
			),
		)
		expect(button(page.container, "Create agent").disabled).toBe(true)
		expect((await otherUser.agents.list()).data).toHaveLength(0)
		await type(field(page.container, "Agent definition"), source)
		await click(button(page.container, "Form"))
		expect(field(page.container, "Name").value).toBe("Shared reporter")
		await type(field(page.container, "Name"), "Team reporter")
		expect(button(page.container, "Create agent").disabled, page.container.textContent ?? "").toBe(
			false,
		)
		await submit(page.container.querySelector("form"))
		await waitFor(
			() => {
				expect(writes).toHaveLength(1)
				expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
					"Connection interrupted",
				)
				expect(button(page.container, "Create agent").disabled).toBe(false)
			},
			{ timeout: 10_000 },
		)
		expect(writes).toHaveLength(1)
		expect((await otherUser.agents.list()).data).toHaveLength(1)
		await submit(page.container.querySelector("form"))
		await waitFor(() => {
			expect(
				page.container.querySelector("h1")?.textContent,
				page.container.textContent ?? "",
			).toBe("Team reporter")
		})
		expect(writes).toHaveLength(2)
		expect(writes[0]?.key).toEqual(expect.any(String))
		expect(writes[1]).toEqual(writes[0])
		const { data: agents } = await otherUser.agents.list()
		expect(agents).toHaveLength(1)
		const agent = agents[0]
		if (agent === undefined) {
			throw new Error("The YAML-authored agent was not persisted")
		}
		expect(agent.metadata).toEqual({ team: "reporting" })
		expect(agent.tools).toEqual([
			expect.objectContaining({ type: "custom", name: "lookup_report" }),
			expect.objectContaining({
				type: "openapi_toolset",
				name: "reports",
				base_url: "https://reports.example.com",
				operations: [
					expect.objectContaining({ name: "listReports", method: "get", path: "/reports" }),
					expect.objectContaining({ name: "getReport", method: "get", path: "/reports/latest" }),
					expect.objectContaining({
						name: "archiveReport",
						method: "post",
						path: "/reports/archive",
					}),
				],
			}),
		])
		const savedOperations = async () => {
			const disclosure = await waitFor(() => {
				const summary = [...page.container.querySelectorAll("summary")].find(
					(summary) => summary.textContent === "3 operations",
				)
				expect(summary).toBeDefined()
				return summary!
			})
			expect(disclosure.parentElement?.hasAttribute("open")).toBe(false)
			const operations = disclosure.parentElement?.querySelector("ul")
			expect(operations).not.toBeNull()
			await click(disclosure)
			expect(disclosure.parentElement?.hasAttribute("open")).toBe(true)
			const rows = [...(operations?.querySelectorAll("li") ?? [])].map((row) =>
				[...row.children].map((part) => part.textContent),
			)
			expect(rows).toEqual([
				["listReports", "GET /reports", "Ask first"],
				["getReport", "GET /reports/latest", "Always run"],
				["archiveReport", "POST /reports/archive", "Disabled"],
			])
		}
		await savedOperations()
		await click(button(page.container, "Edit"))
		await type(field(page.container, "Description"), "My unsaved description")
		await otherUser.agents.update(agent.id, {
			version: 1,
			system: "A teammate's newer instructions.",
		})
		await click(button(page.container, "Save new version"))
		await waitFor(() => {
			expect(button(page.container, "Apply my edits to v2")).toBeDefined()
		})
		expect(field(page.container, "Description").value).toBe("My unsaved description")
		const before = await otherUser.agents.retrieve(agent.id)
		expect(before.description).toBeNull()
		expect(before.system).toBe("A teammate's newer instructions.")
		await click(button(page.container, "Apply my edits to v2"))
		await click(button(page.container, "Save new version"))
		await waitFor(() => {
			expect(button(page.container, "Edit")).toBeDefined()
		})
		const saved = await otherUser.agents.retrieve(agent.id)
		expect(saved.version).toBe(3)
		expect(saved.description).toBe("My unsaved description")
		expect(saved.system).toBe("A teammate's newer instructions.")
		expect(saved.tools).toEqual(agent.tools)
		expect(saved.metadata).toEqual(agent.metadata)
		await savedOperations()
		const historical = await otherUser.agents.retrieve(agent.id, { version: 1 })
		expect(historical.system).toBe("Original agent instructions.")
		expect(historical.description).toBeNull()
		expect(historical.tools).toEqual(agent.tools)
	} finally {
		await page.unmount()
	}
}

const integrationJourney = async (
	apiFetch: typeof globalThis.fetch,
	setup: "immediate" | "delayed" | "archived" = "immediate",
) => {
	const delayEnvironment = setup === "delayed"
	const observe = <A>(assert: () => A) => waitFor(assert, { timeout: 6000 })
	vi.stubGlobal("Request", HttpRequest)
	vi.stubGlobal("Response", HttpResponse)
	vi.stubGlobal("Headers", HttpHeaders)
	const owner = new Checkfu({ baseUrl: "https://api.test", apiKey: TEST_API_KEY, fetch: apiFetch })
	try {
		const agent = await owner.waitForPending(
			await owner.agents.create({ name: "Source reviewer", model: "gpt-6.2-sol" }),
		)
		await owner.agents.update(agent.id, { version: 1, system: "Review the source carefully." })
		const initial = `/agents/${agent.id}?version=1`
		let createAttempts = 0
		let sessionWrites = 0
		let pendingId: string | undefined
		let environmentState: "signed-out" | "archived" | "active" = "signed-out"
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const { pathname } = new URL(request.url)
			if (request.method === "POST" && pathname === "/v1/sessions") {
				sessionWrites += 1
			}
			if (request.method === "POST" && pathname === "/v1/environments") {
				createAttempts += 1
				if (delayEnvironment && createAttempts === 1) {
					return Response.json(
						{ error: { type: "invalid_request_error", message: "Try the environment again." } },
						{ status: 400 },
					)
				}
				const saved = await apiFetch(request)
				if (!saved.ok || setup === "immediate") {
					return saved
				}
				const receipt = (await saved.clone().json()) as { id: string }
				if (setup === "archived") {
					const created = await owner.environments.retrieve(receipt.id)
					await owner.waitForPending(await owner.environments.archive(receipt.id, { version: 1 }))
					return Response.json(created, { status: 201 })
				}
				pendingId = receipt.id
				return Response.json({ id: pendingId, pending: true }, { status: 202 })
			}
			if (
				request.method === "GET" &&
				pendingId !== undefined &&
				pathname === `/v1/environments/${pendingId}`
			) {
				if (environmentState === "signed-out") {
					return Response.json(
						{ error: { type: "authentication_error", message: "Sign in again." } },
						{ status: 401 },
					)
				}
				if (environmentState === "archived") {
					const visible = await owner.environments.retrieve(pendingId)
					return Response.json({ ...visible, archived_at: "2026-12-01T00:00:00.000Z" })
				}
				return apiFetch(request)
			}
			return apiFetch(request)
		}
		const empty = await open(forward, initial)
		try {
			await observe(() => expect(button(empty.container, "Code examples")).toBeTruthy())
			await click(button(empty.container, "Code examples"))
			await observe(() => expect(button(empty.container, "Create an environment")).toBeTruthy())
			expect(empty.container.querySelector('[aria-label="Integration examples"] code')).toBeNull()
			const task = "Relis les notes dans le dossier 日本語."
			await type(field(empty.container, "Example task"), task)
			await click(button(empty.container, "CLI"))
			await click(button(empty.container, "Create an environment"))
			await observe(() =>
				expect(empty.container.ownerDocument.activeElement).toBe(field(empty.container, "Name")),
			)
			await click(button(empty.container, "Cancel environment setup"))
			await observe(() =>
				expect(empty.container.ownerDocument.activeElement).toBe(
					button(empty.container, "Create an environment"),
				),
			)
			expect(field(empty.container, "Example task").value).toBe(task)
			await click(button(empty.container, "Create an environment"))
			const environmentName = await observe(() => field(empty.container, "Name"))
			await type(environmentName, "Workspace from code examples")
			await submit(environmentName.closest("form"))
			if (setup === "archived") {
				await observe(() => expect(button(empty.container, "Reload environments")).toBeTruthy())
				expect(empty.container.querySelector("pre code")).toBeNull()
				expect(button(empty.container, "Create an environment")).toBeTruthy()
				expect(field(empty.container, "Example task").value).toBe(task)
				expect(empty.location().url).toContain(initial)
				expect(createAttempts).toBe(1)
				expect(sessionWrites).toBe(0)
				return
			}
			if (delayEnvironment) {
				await observe(() =>
					expect(empty.container.textContent).toContain("Try the environment again."),
				)
				expect(field(empty.container, "Example task").value).toBe(task)
				expect(field(empty.container, "Name").value).toBe("Workspace from code examples")
				await submit(environmentName.closest("form"))
				await observe(() =>
					expect(empty.container.textContent).toContain("Your Environment was accepted."),
				)
				expect(
					[...empty.container.querySelectorAll("button")].some(
						(item) =>
							!item.disabled &&
							["Create environment", "Cancel environment setup"].includes(item.textContent ?? ""),
					),
				).toBe(false)
				expect(empty.container.querySelector("pre code")).toBeNull()
				environmentState = "archived"
				await type(field(empty.container, "API key"), TEST_API_KEY)
				await click(button(empty.container, "Sign in"))
				await observe(() =>
					expect(empty.container.textContent).toContain("This environment is archived."),
				)
				expect(
					[...empty.container.querySelectorAll("button")].some(
						(item) => item.textContent === "Use this environment",
					),
				).toBe(false)
				expect(button(empty.container, "Cancel environment setup")).toHaveProperty(
					"disabled",
					false,
				)
				expect(empty.container.querySelector("pre code")).toBeNull()
				environmentState = "active"
				await click(button(empty.container, "Check change"))
				const useEnvironment = await observe(() => button(empty.container, "Use this environment"))
				await click(useEnvironment)
			}
			await observe(() =>
				expect(empty.container.querySelector("pre code")?.textContent).toContain(task),
			)
			const { data } = await owner.environments.list()
			const created = data.filter(({ name }) => name === "Workspace from code examples")
			expect(created).toHaveLength(1)
			expect(createAttempts).toBe(delayEnvironment ? 2 : 1)
			expect(sessionWrites).toBe(0)
			expect(empty.location().url).toContain(initial)
			expect(field(empty.container, "Example task").value).toBe(task)
			expect(button(empty.container, "CLI").getAttribute("aria-pressed")).toBe("true")
			expect(empty.container.querySelector("pre code")?.textContent).toContain(created[0]?.id)
			expect(empty.container.querySelector("pre code")?.textContent).toContain('"version":1')
			expect(empty.container.ownerDocument.activeElement).toBe(
				empty.container.querySelector("#agent-example-environment"),
			)
		} finally {
			await empty.unmount()
		}
		if (delayEnvironment) {
			return
		}
		const name = "Reports workspace"
		const first = await owner.waitForPending(await owner.environments.create({ name }))
		const chosen = await owner.waitForPending(await owner.environments.create({ name }))
		const supportedUrl = "https://api.test/workspace/v1/v1"
		let endpoint = supportedUrl
		const page = await open(apiFetch, `/agents/${agent.id}`, () => endpoint)
		try {
			await observe(() => expect(button(page.container, "Code examples")).toBeTruthy())
			await click(button(page.container, "Code examples"))
			await observe(() => expect(page.container.querySelector("pre code")).not.toBeNull())
			const control = [...page.container.querySelectorAll("label")].find(
				(label) => label.textContent === "Example environment",
			)?.control
			if (control?.tagName !== "SELECT") {
				throw new Error("No environment selector")
			}
			for (const environment of [first, chosen]) {
				const option = getByRole(page.container, "option", {
					name: `${name} · ${environment.id}`,
				})
				await flush(async () => {
					fireEvent.change(control, { target: { value: option.getAttribute("value") } })
				})
				expect(
					page.container.querySelector('[aria-label="Integration examples"] code')?.textContent,
				).toContain(environment.id)
			}
			const message = "  Review O'Brien's source; $(echo literal)\n<script>literal</script> 🧪  "
			await type(field(page.container, "Example task"), message)
			const copied: Array<string> = []
			vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => {
				copied.push(text)
			})
			for (const language of ["TypeScript", "HTTP", "CLI"]) {
				await click(button(page.container, language))
				const code = page.container.querySelector(
					'[aria-label="Integration examples"] code',
				)?.textContent
				const copy = page.container.querySelector<HTMLButtonElement>(
					`[aria-label="Copy ${language} example"]`,
				)
				if (copy === null) {
					throw new Error("No copy button")
				}
				await click(copy)
				expect(copied.at(-1)).toBe(code)
				expect(code).toContain(supportedUrl + (language === "HTTP" ? "/sessions" : ""))
				expect(code).toContain(agent.id)
				expect(code).toContain(chosen.id)
				expect(code).toContain(language === "CLI" ? '"version":2' : '"version": 2')
				expect(code).not.toContain(TEST_API_KEY)
			}
			expect(page.container.querySelector("script")).toBeNull()
			const fits = "a".repeat(MAX_MESSAGE_TEXT_LENGTH - 2) + "📎"
			const taskField = field(page.container, "Example task")
			await type(taskField, fits)
			expect(
				page.container.querySelector('[aria-label="Integration examples"] code'),
			).not.toBeNull()
			await type(taskField, fits + "a")
			expect(taskField.value).toBe(fits + "a")
			expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
				"Enter up to 16,384 UTF-16 code units.",
			)
			expect(page.container.querySelector('[aria-label="Integration examples"] code')).toBeNull()
			expect(page.container.querySelector('[aria-label^="Copy"][aria-label$="example"]')).toBeNull()
			await type(taskField, message)
			expect(
				page.container.querySelector('[aria-label="Integration examples"] code'),
			).not.toBeNull()
			expect((await owner.sessions.list()).data).toHaveLength(0)
			endpoint = "http://api.example.test"
			await flush(async () => {
				const now = Date.now()
				vi.setSystemTime(now + 61_000)
				try {
					await refreshFromVisibility()
				} finally {
					vi.setSystemTime(now)
				}
			})
			await observe(() => expect(page.container.textContent).toContain("Use https:// instead."))
			expect(page.container.querySelector('[aria-label="Integration examples"] code')).toBeNull()
			expect(page.container.querySelector('[aria-label^="Copy"][aria-label$="example"]')).toBeNull()
			endpoint = supportedUrl
			await click(button(page.container, "Retry"))
			await observe(() =>
				expect(
					page.container.querySelector('[aria-label="Integration examples"] code'),
				).not.toBeNull(),
			)
			await type(field(page.container, "Example task"), "  ")
			expect(page.container.querySelector('[aria-label="Integration examples"] code')).toBeNull()
		} finally {
			await page.unmount()
		}
	} finally {
		await owner.close()
	}
}

const sessionJourney = async (apiFetch: typeof globalThis.fetch) => {
	const otherUser = new Checkfu({
		baseUrl: "https://api.test",
		apiKey: TEST_API_KEY,
		fetch: apiFetch,
	})
	const agent = await otherUser.waitForPending(
		await otherUser.agents.create({ name: "Resource reader", model: "gpt-6.2-sol" }),
	)
	await otherUser.waitForPending(
		await otherUser.environments.create({ name: "Resource environment" }),
	)
	const memory = await otherUser.waitForPending(
		await otherUser.memoryStores.create({ name: "Shared notes" }),
	)
	const input = await otherUser.artifacts.create({
		name: "Report input",
		files: [{ path: "input.csv", content: "value\n42\n" }],
	})
	const skill = await otherUser.artifacts.create({
		name: "Report skill",
		files: [
			{
				path: "SKILL.md",
				content:
					"---\nname: report-reader\ndescription: Read the report input.\n---\n\nKeep the exact source bytes.",
			},
		],
	})
	const releaseOutputs = Promise.withResolvers<void>()
	let requestedOutputs = false
	const page = await open(async (input, init) => {
		const url = new URL(typeof input === "string" || "href" in input ? String(input) : input.url)
		if (/^\/v1\/sessions\/sess_[^/]+\/outputs$/u.test(url.pathname)) {
			requestedOutputs = true
			await releaseOutputs.promise
		}
		return apiFetch(input, init)
	}, "/sessions/new")
	try {
		await waitFor(() => expect(page.container.querySelector("h1")?.textContent).toBe("New session"))
		await click(page.getByText("Title and spend limit"))
		await type(await waitFor(() => field(page.container, "Title")), "Shared report")
		const firstMessage = "  Read the mounted input and summarize it.\nKeep the original values. "
		await type(field(page.container, "Task"), firstMessage)
		await click(button(page.container, "Memory store"))
		await choose(page.container, "Store", "Shared notes")
		await click(button(page.container, "Artifact files"))
		await choose(page.container, "Artifact", "Report input")
		await click(button(page.container, "Skill"))
		await choose(page.container, "Skill", "Report input")
		await click(button(page.container, "Start session"))
		await waitFor(() =>
			expect(page.container.querySelector('[role="alert"]')?.textContent).toContain("SKILL.md"),
		)
		expect((await otherUser.sessions.list()).data).toHaveLength(0)
		expect(field(page.container, "Title").value).toBe("Shared report")
		expect(field(page.container, "Task").value).toBe(firstMessage)
		await choose(page.container, "Skill", "Report skill")
		await click(button(page.container, "Start session"))
		await waitFor(
			() => {
				expect(page.container.querySelector("h1")?.textContent).toBe("Shared report")
				expect(page.container.textContent).toContain("Read the mounted input and summarize it.")
				expect(page.address().pathname).toMatch(/^\/sessions\/sess_/u)
				expect(requestedOutputs).toBe(true)
				expect(page.container.textContent).toContain("Loading saved files")
			},
			{ timeout: 10_000 },
		)
		releaseOutputs.resolve()
		await waitFor(() => expect(page.container.textContent).not.toContain("Loading saved files"))
		await flush(async () => {
			const listed = (await otherUser.sessions.list()).data
			expect(listed).toHaveLength(1)
			const session = listed[0]
			if (session === undefined) {
				throw new Error("The corrected session was not persisted")
			}
			const saved = await otherUser.sessions.retrieve(session.id)
			expect(saved.agent).toMatchObject({ id: agent.id, version: agent.version })
			const history = await otherUser.sessions.events.list(session.id)
			expect(history.data.filter(({ type }) => type === "user.message")).toEqual([
				expect.objectContaining({ content: [{ type: "text", text: firstMessage }] }),
			])
			expect(saved.resources.map((resource) => resource.type)).toEqual([
				"memory_store",
				"artifact",
				"skill",
			])
			expect(saved.resources[0]).toMatchObject({ memory_store_id: memory.id, access: "read_write" })
			expect(saved.resources[1]).toMatchObject({ artifact_id: input.id, version: 1 })
			expect(saved.resources[2]).toMatchObject({
				artifact_id: skill.id,
				version: 1,
				name: "report-reader",
			})
		})
	} finally {
		releaseOutputs.resolve()
		await page.unmount()
	}
}

const scheduleSessionJourney = async (apiFetch: typeof globalThis.fetch) => {
	vi.stubGlobal("Request", HttpRequest)
	vi.stubGlobal("Response", HttpResponse)
	vi.stubGlobal("Headers", HttpHeaders)
	const owner = new Checkfu({ baseUrl: "https://api.test", apiKey: TEST_API_KEY, fetch: apiFetch })
	try {
		const models = (await owner.models.list({ limit: 2 })).data
		const model = models[0]
		const replacementModel = models[1]
		if (model === undefined || replacementModel === undefined) {
			throw new Error("No fixture model")
		}
		const agent = await owner.waitForPending(
			await owner.agents.create({
				name: "Repository reviewer",
				model: model.id,
				mcp_servers: [{ type: "url", name: "docs", url: "https://docs.example/mcp" }],
			}),
		)
		const environment = await owner.waitForPending(
			await owner.environments.create({ name: "Review environment" }),
		)
		const memory = await owner.memoryStores.create({ name: "Shared notes" })
		const artifact = await owner.artifacts.create({
			name: "Review guide",
			files: [{ path: "guide.md", content: "Original guide." }],
		})
		const skill = await owner.artifacts.create({
			name: "Review skill",
			files: [
				{
					path: "SKILL.md",
					content:
						"---\nname: source-review\ndescription: Review source carefully.\n---\n\nKeep literal code.",
				},
			],
		})
		const sourceBytes = new TextEncoder().encode("export const value = 42\n\n")
		const upload = await apiFetch("https://api.test/v1/files?filename=source.ts", {
			method: "POST",
			headers: {
				authorization: `Bearer ${TEST_API_KEY}`,
				"content-type": "application/octet-stream",
				"content-length": String(sourceBytes.byteLength),
			},
			body: sourceBytes,
		})
		expect(upload.status).toBe(201)
		const uploaded = Schema.decodeUnknownSync(Schema.Struct({ id: FileId }))(await upload.json())
		const vault = await owner.waitForPending(
			await owner.vaults.create({ display_name: "Docs access" }),
		)
		const credential = await owner.waitForPending(
			await owner.vaults.credentials.create(vault.id, {
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: ["https://docs.example/mcp"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: Redacted.make("fixture-schedule-docs-secret"),
				},
			}),
		)
		const machineVault = await owner.waitForPending(
			await owner.vaults.create({ display_name: "Machine access" }),
		)
		const machineCredential = await owner.waitForPending(
			await owner.vaults.credentials.create(machineVault.id, {
				display_name: "Source service",
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: ["https://source.example/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: Redacted.make("fixture-schedule-machine-secret"),
				},
			}),
		)

		const task = {
			type: "user.message" as const,
			content: [
				{ type: "text" as const, text: "  Review the mounted source café.\n" },
				{ type: "text" as const, text: "" },
				{ type: "text" as const, text: "Keep literal code and version pins.\n" },
			],
		}
		const source = await owner.waitForPending(
			await owner.sessions.create({
				title: "Review source",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [task],
				vault_ids: [VaultId.make(vault.id), VaultId.make(machineVault.id)],
				machine_credentials: [
					{ credential_id: CredentialId.make(machineCredential.id), env: "SOURCE_TOKEN" },
				],
				resources: [
					{
						type: "github_repository",
						url: "https://github.com/acme/source",
						checkout: { type: "commit", sha: "a".repeat(40) },
						mount_path: "/workspace/source",
						access: "read_only",
						authorization_token: "fixture-session-repository-secret",
					},
					{
						type: "memory_store",
						memory_store_id: memory.id,
						access: "read_only",
						instructions: "  Keep the source indentation.\n",
					},
					{ type: "artifact", artifact_id: artifact.id, version: 1, mount_path: "guides" },
					{ type: "skill", artifact_id: skill.id, version: 1 },
					{ type: "file", file_id: FileId.make(uploaded.id), mount_path: "input/source.ts" },
				],
			}),
		)
		await owner.sessions.events.send(source.id, {
			events: [
				{
					type: "user.message",
					content: [{ type: "text", text: "A later follow-up is not the recurring task." }],
				},
			],
		})
		await waitFor(async () => {
			const current = await owner.sessions.retrieve(source.id)
			expect([current.status, current.turn]).toEqual(["idle", 2])
		})
		const originalEvents = (await owner.sessions.events.list(source.id, { order: "asc" })).data
		const admittedTask = originalEvents.find((event) => event.type === "user.message")
		if (admittedTask === undefined) {
			throw new Error("The source session has no persisted task")
		}
		expect(admittedTask.content.map((block) => block.text).join("\n")).toBe(
			task.content.map((block) => block.text).join("\n"),
		)
		await owner.waitForPending(
			await owner.agents.update(agent.id, {
				version: 1,
				name: "Reviewer v2",
				model: replacementModel.id,
				mcp_servers: [],
			}),
		)
		await owner.artifacts.versions.create(artifact.id, {
			version: 1,
			files: [{ path: "guide.md", content: "A newer guide." }],
		})
		const writes: Array<{ readonly key: string | null; readonly body: string }> = []
		const loseFirstSaveReply: typeof globalThis.fetch = async (input, init) => {
			const request =
				typeof input === "object" && "method" in input ? input : new Request(input, init)
			const creating =
				request.method === "POST" && new URL(request.url).pathname === "/v1/automations"
			if (creating) {
				writes.push({
					key: request.headers.get("idempotency-key"),
					body: await request.clone().text(),
				})
			}
			const response = await apiFetch(input, init)
			if (creating && writes.length === 1 && response.ok) {
				await response.body?.cancel()
				return new Response(null, { status: 503 })
			}
			return response
		}
		const page = await open(loseFirstSaveReply, `/sessions/${source.id}`)
		try {
			await waitFor(() =>
				expect(page.container.querySelector("h1")?.textContent).toBe("Review source"),
			)
			await waitFor(() =>
				expect(link(page.container, "Schedule this session").getAttribute("href")).toBe(
					`/automations/new?from_session=${source.id}`,
				),
			)
			await clickAndNavigate(page, link(page.container, "Schedule this session"))
			await waitFor(() =>
				expect(page.container.querySelector("h1")?.textContent).toBe("New automation"),
			)
			expect(Object.fromEntries(page.address().searchParams)).toEqual({ from_session: source.id })
			await waitFor(() => expect(field(page.container, "Name").value).toBe("Review source"))
			expect(field(page.container, "Message").value).toBe(
				task.content.map((block) => block.text).join("\n"),
			)
			const review = button(page.container, "Resources and credentials")
			expect(review.getAttribute("aria-expanded")).toBe("false")
			expect(page.container.textContent).not.toContain("File mount path")
			await waitFor(() =>
				expect(page.container.textContent).toContain(
					"Review resources and credentials to continue.",
				),
			)
			expect(button(page.container, "Create automation").disabled).toBe(true)
			await click(review)
			expect(review.isConnected).toBe(false)
			expect(document.activeElement?.getAttribute("aria-label")).toBe("Resources and credentials")
			await waitFor(() =>
				expect(field(page.container, "File mount path").value).toBe("input/source.ts"),
			)
			await waitFor(() => {
				expect(button(page.container, "Create automation").disabled).toBe(true)
				expect(
					[...page.container.querySelectorAll("label")].some(
						(label) => label.textContent === "Docs access",
					),
				).toBe(true)
			})
			await waitFor(() =>
				expect(page.container.textContent).toContain(
					"Select Vaults for copied credential bindings.",
				),
			)
			expect(writes).toHaveLength(0)
			await click(field(page.container, "Machine access"))
			await waitFor(() => expect(button(page.container, "Create automation").disabled).toBe(false))

			await flush(async () => {
				expect((await owner.automations.list()).data).toEqual([])
			})
			expect(field(page.container, "Mount directory").value).toBe("guides")
			expect(page.container.textContent).toContain("Runs use agent v1.")
			const selectedAgent = [...page.container.querySelectorAll("label")].find(
				(label) => label.textContent === "Agent",
			)?.control
			if (selectedAgent?.tagName !== "SELECT") {
				throw new Error("No agent selector")
			}
			expect((selectedAgent as HTMLSelectElement).value).toBe(source.agent.id)
			expect(page.container.textContent).toContain("Repository credentials are not copied")
			expect(page.container.querySelector('input[type="password"]')).toBeNull()
			await type(field(page.container, "Schedule"), "17 9 * * 1-5")
			await type(field(page.container, "Timezone"), "UTC")
			await waitFor(() => expect(button(page.container, "Create automation").disabled).toBe(false))
			await click(button(page.container, "Create automation"))
			await waitFor(async () => {
				expect(writes).toHaveLength(1)
				expect(button(page.container, "Create automation").disabled).toBe(false)
				expect((await owner.automations.list()).data).toHaveLength(1)
			})
			await clickAndNavigate(page, button(page.container, "Create automation"))
			await waitFor(() =>
				expect(page.container.querySelector("h1")?.textContent).toBe("Review source"),
			)
			await waitFor(() => expect(page.container.textContent).toContain("No runs yet."))
			await waitFor(() => expect(button(page.container, "Use v2")).toBeTruthy())
			expect(writes).toHaveLength(2)
			expect(writes[0]?.key).toEqual(expect.any(String))
			expect(writes[1]).toEqual(writes[0])
			expect(JSON.parse(writes[0]?.body ?? "{}")).toMatchObject({
				initial_events: [
					{
						type: "user.message",
						content: [{ type: "text", text: task.content.map((block) => block.text).join("\n") }],
					},
				],
			})
			const savedAutomations = (await owner.automations.list()).data
			expect(savedAutomations).toHaveLength(1)
			const automation = savedAutomations[0]
			if (automation === undefined) {
				throw new Error("No automation was created")
			}
			expect(automation.agent).toEqual({ id: agent.id, version: 1 })
			expect(automation.environment_id).toBe(environment.id)
			expect(automation.initial_events).toEqual([
				{
					type: "user.message",
					content: [
						{ type: "text", text: admittedTask.content.map((block) => block.text).join("\n") },
					],
				},
			])
			expect(automation.schedule).toEqual({
				type: "cron",
				expression: "17 9 * * 1-5",
				timezone: "UTC",
			})
			expect(automation.vault_ids).toEqual([machineVault.id])
			expect(automation.machine_credentials).toEqual([
				{ credential_id: CredentialId.make(machineCredential.id), env: "SOURCE_TOKEN" },
			])
			expect(automation.mcp_server_credentials).toEqual([
				{ mcp_server_name: "docs", credential_id: credential.id },
			])
			expect(automation.resources).toEqual([
				{
					type: "github_repository",
					url: "https://github.com/acme/source",
					checkout: { type: "commit", sha: "a".repeat(40) },
					mount_path: "/workspace/source",
					access: "read_only",
				},
				{
					type: "memory_store",
					memory_store_id: memory.id,
					access: "read_only",
					instructions: "  Keep the source indentation.\n",
				},
				{ type: "artifact", artifact_id: artifact.id, version: 1, mount_path: "guides" },
				{ type: "skill", artifact_id: skill.id, version: 1 },
				{ type: "file", file_id: uploaded.id, mount_path: "input/source.ts" },
			])
			expect((await owner.sessions.retrieve(source.id)).resources).toEqual(source.resources)
			expect((await owner.sessions.retrieve(source.id)).machine_credentials).toEqual(
				source.machine_credentials,
			)
			expect((await owner.sessions.events.list(source.id, { order: "asc" })).data).toEqual(
				originalEvents,
			)
			expect(JSON.stringify([automation, page.container.textContent])).not.toContain(
				"fixture-session-repository-secret",
			)
			expect(JSON.stringify([automation, page.container.textContent])).not.toContain(
				"fixture-schedule-docs-secret",
			)
			expect(JSON.stringify([automation, page.container.textContent])).not.toContain(
				"fixture-schedule-machine-secret",
			)
		} finally {
			await page.unmount()
		}
	} finally {
		await owner.close()
	}
}

const automationContextJourney = async (apiFetch: typeof globalThis.fetch) => {
	vi.stubGlobal("Request", HttpRequest)
	vi.stubGlobal("Response", HttpResponse)
	vi.stubGlobal("Headers", HttpHeaders)
	const owner = new Checkfu({ baseUrl: "https://api.test", apiKey: TEST_API_KEY, fetch: apiFetch })
	const model = (await owner.models.list({ limit: 1 })).data[0]
	if (model === undefined) {
		throw new Error("The fixture deployment has no model")
	}
	const agent = await owner.waitForPending(
		await owner.agents.create({
			name: "Source reviewer",
			model: model.id,
			mcp_servers: [{ type: "url", name: "docs", url: "https://docs.example/mcp" }],
		}),
	)
	const environment = await owner.waitForPending(
		await owner.environments.create({ name: "Review workspace" }),
	)
	const spareAgent = await owner.waitForPending(
		await owner.agents.create({ name: "Second reviewer", model: model.id }),
	)
	const spareEnvironment = await owner.waitForPending(
		await owner.environments.create({ name: "Second workspace" }),
	)
	const memory = await owner.memoryStores.create({ name: "Review notes" })
	const vault = await owner.waitForPending(
		await owner.vaults.create({ display_name: "Review access" }),
	)
	const credential = await owner.waitForPending(
		await owner.vaults.credentials.create(vault.id, {
			display_name: "Docs access",
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: ["https://docs.example/mcp"] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				token: Redacted.make("fixture-docs-secret"),
			},
		}),
	)
	const writes: Array<{ readonly key: string | null; readonly body: unknown }> = []
	let loseOpeningReply = true
	let choicesUnavailable = false
	let reorderChoices = false
	const uploadGate = Promise.withResolvers<void>()
	let uploading = false
	const interrupted: typeof globalThis.fetch = async (input, init) => {
		const request =
			typeof input === "object" && "method" in input ? input : new Request(input, init)
		const path = new URL(request.url).pathname
		if (request.method === "GET" && (path === "/v1/agents" || path === "/v1/environments")) {
			if (choicesUnavailable) {
				return Response.json({ data: [], next_page: null })
			}
			return Response.json({
				data:
					path === "/v1/agents"
						? reorderChoices
							? [spareAgent, agent]
							: [agent, spareAgent]
						: reorderChoices
							? [spareEnvironment, environment]
							: [environment, spareEnvironment],
				next_page: null,
			})
		}
		const create = request.method === "POST" && new URL(request.url).pathname === "/v1/automations"
		if (create) {
			writes.push({
				key: request.headers.get("idempotency-key"),
				body: await request.clone().json(),
			})
			if (writes.length === 2) {
				return new Response(null, { status: 401 })
			}
		}
		const response = await apiFetch(input, init)
		if (request.method === "POST" && new URL(request.url).pathname === "/v1/files") {
			uploading = true
			await uploadGate.promise
		}
		if (create && loseOpeningReply && response.ok) {
			loseOpeningReply = false
			await response.body?.cancel()
			return new Response(null, { status: 503 })
		}
		return response
	}
	const page = await open(interrupted, "/automations/new")
	const exerciseRepositoryEditor = async (submitLabel: string) => {
		await click(await waitFor(() => button(page.container, "Repository")))
		const url = await waitFor(() => field(page.container, "Repository URL"))
		await type(url, "https://github.com/example/source")
		await choose(page.container, "Checkout", "Branch")
		expect(field(page.container, "Branch name").value).toBe("")
		expect(button(page.container, submitLabel).disabled).toBe(true)
		await type(field(page.container, "Branch name"), "report")
		await click(getByRole(page.container, "button", { name: "Remove repository" }))
	}
	const refreshChoices = refreshFromVisibility
	const expectOriginalChoices = () => {
		expect(getByRole<HTMLSelectElement>(page.container, "combobox", { name: "Agent" }).value).toBe(
			agent.id,
		)
		expect(
			getByRole<HTMLSelectElement>(page.container, "combobox", { name: "Environment" }).value,
		).toBe(environment.id)
	}
	try {
		await waitFor(() =>
			expect(page.container.querySelector("h1")?.textContent).toBe("New automation"),
		)
		await type(field(page.container, "Name"), "Review source daily")
		await type(
			field(page.container, "Message"),
			"Review the mounted source and retain useful notes.",
		)
		await choose(page.container, "Agent", agent.name)
		await choose(page.container, "Environment", environment.name)
		expectOriginalChoices()
		reorderChoices = true
		await refreshChoices()
		await waitFor(() =>
			expect(
				page.getByRole<HTMLSelectElement>("combobox", { name: "Agent" }).options[1]?.value,
			).toBe(spareAgent.id),
		)
		await waitFor(() =>
			expect(
				page.getByRole<HTMLSelectElement>("combobox", { name: "Environment" }).options[1]?.value,
			).toBe(spareEnvironment.id),
		)
		expectOriginalChoices()
		await click(button(page.container, "Resources and credentials"))
		await exerciseRepositoryEditor("Create automation")
		await click(button(page.container, "Memory store"))
		await choose(page.container, "Store", "Review notes")
		const instructions = "  Keep exact code indentation.\n\n"
		await type(field(page.container, "Instructions"), "Temporary instructions")
		await waitFor(() => expect(page.container.querySelector('input[type="file"]')).not.toBeNull())
		const input = page.container.querySelector<HTMLInputElement>('input[type="file"]')
		if (input === null) {
			throw new Error("No upload control")
		}
		const bytes =
			"export const total = (values: number[]) => values.reduce((a, b) => a + b, 0)\n// café\n"
		fireEvent.change(input, {
			target: { files: [new HttpFile([bytes], "total.ts", { type: "text/plain" })] },
		})
		await waitFor(() => expect(uploading).toBe(true))
		expect(button(page.container, "Create automation").disabled).toBe(true)
		await type(field(page.container, "Instructions"), instructions)
		uploadGate.resolve()
		await waitFor(() => expect(page.container.textContent).toContain("total.ts · read-only"))
		await type(field(page.container, "File mount path"), "input/total.ts")
		const vaultControl = [...page.container.querySelectorAll("label")].find(
			(label) => label.textContent === "Review access",
		)?.control
		if (vaultControl === null || vaultControl === undefined) {
			throw new Error("No vault choice")
		}
		await click(vaultControl)
		await choose(page.container, "Credential for docs", "Docs access")
		await choose(page.container, "Application tools", "Wait for my application")
		await click(button(page.container, "Create automation"))
		await waitFor(() => expect(page.container.querySelector('[role="alert"]')).not.toBeNull())
		expect((await owner.automations.list()).data).toHaveLength(1)
		expect(field(page.container, "Name").value).toBe("Review source daily")
		// The first write committed. The visible Agent advances before the same submission retries.
		await owner.waitForPending(
			await owner.agents.update(agent.id, {
				version: 1,
				name: "Source reviewer v2",
				mcp_servers: [],
			}),
		)
		await refreshFromVisibility()
		expectOriginalChoices()
		choicesUnavailable = true
		await refreshChoices()
		expect(page.container.textContent).toContain("Retry uses agent v1 from the original request.")
		expectOriginalChoices()
		expect(button(page.container, "Create automation").disabled).toBe(false)
		await click(button(page.container, "Create automation"))
		const signIn = await page.findByLabelText<HTMLInputElement>("API key")
		expect(page.address().pathname).toBe("/automations/new")
		await type(signIn, TEST_API_KEY)
		await submit(signIn.form)
		expect(writes).toHaveLength(2)
		await click(await page.findByRole("button", { name: "Retry creation" }))
		await waitFor(() =>
			expect(page.container.querySelector("h1")?.textContent).toBe("Review source daily"),
		)
		expect(writes).toHaveLength(3)
		expect(writes[0]?.key).toBeTruthy()
		expect(writes[1]).toEqual(writes[0])
		expect(writes[2]).toEqual(writes[0])
		choicesUnavailable = false
		await refreshChoices()
		const saved = (await owner.automations.list()).data[0]
		if (saved === undefined) {
			throw new Error("No saved automation")
		}
		const uploaded = (await owner.files.list()).data[0]
		if (uploaded === undefined) {
			throw new Error("No saved source file")
		}
		expect(saved.agent).toEqual({ id: agent.id, version: 1 })
		expect(saved.vault_ids).toEqual([vault.id])
		expect(saved.mcp_server_credentials).toEqual([
			{ mcp_server_name: "docs", credential_id: credential.id },
		])
		expect(saved.custom_tools).toBe("wait")
		expect(saved.resources).toEqual([
			{
				type: "memory_store",
				memory_store_id: memory.id,
				access: "read_write",
				instructions: instructions.trim(),
			},
			{ type: "file", file_id: uploaded.id, mount_path: "input/total.ts" },
		])
		const content = await apiFetch(`https://api.test/v1/files/${uploaded.id}/content`, {
			headers: { authorization: `Bearer ${TEST_API_KEY}` },
		})
		expect(await content.text()).toBe(bytes)
		const context = page.container.querySelector<HTMLDetailsElement>(
			'details[aria-label="Run context"]',
		)
		const summary = context?.querySelector("summary")
		if (summary === undefined || summary === null) {
			throw new Error("No declared Session inputs disclosure")
		}
		await click(summary)
		expect(context?.open).toBe(true)
		expect(context?.textContent).toContain("input/total.ts")
		expect(page.container.textContent).not.toContain("fixture-docs-secret")
		await click(button(page.container, "Edit"))
		await waitFor(() => expect(page.container.textContent).toContain("Runs use agent v1."))
		const selected = [...page.container.querySelectorAll("label")].find(
			(label) => label.textContent === "Agent",
		)?.control
		if (selected?.tagName !== "SELECT") {
			throw new Error("No agent selector")
		}
		expect((selected as HTMLSelectElement).value).toBe(agent.id)
		await waitFor(() => expect(page.container.textContent).toContain("total.ts · read-only"))
		await exerciseRepositoryEditor("Save")
		await type(field(page.container, "File mount path"), "input/review.ts")
		await owner.waitForPending(
			await owner.automations.update(saved.id, {
				revision: saved.revision,
				vault_ids: [],
				custom_tools: "refuse",
			}),
		)
		await click(button(page.container, "Save"))
		await waitFor(() => expect(page.container.querySelector("form")).toBeNull())
		await waitFor(() => expect(button(page.container, "Use v2")).toBeTruthy())
		const changed = await owner.automations.retrieve(saved.id)
		expect(changed.agent).toEqual(saved.agent)
		expect(changed.vault_ids).toEqual([])
		expect(changed.custom_tools).toBe("refuse")
		expect(changed.mcp_server_credentials).toEqual(saved.mcp_server_credentials)
		expect(changed.resources).toEqual([
			saved.resources[0],
			{ type: "file", file_id: uploaded.id, mount_path: "input/review.ts" },
		])
		// The domain accepts a rename even after an untouched mount disappears.
		await owner.files.delete(uploaded.id)
		await waitFor(
			async () =>
				await expect(owner.files.retrieve(uploaded.id)).rejects.toBeInstanceOf(
					Checkfu.NotFoundError,
				),
		)
		await click(button(page.container, "Edit"))
		await waitFor(() => expect(page.container.textContent).toContain("Saved credential"))
		await refreshFromVisibility()
		expect(button(page.container, "Save").disabled).toBe(false)
		await type(field(page.container, "Name"), "Reviewed source daily")
		await click(button(page.container, "Save"))
		await waitFor(() =>
			expect(page.container.querySelector("h1")?.textContent).toBe("Reviewed source daily"),
		)
		const renamed = await owner.automations.retrieve(saved.id)
		expect(renamed.mcp_server_credentials).toEqual(saved.mcp_server_credentials)
		expect(renamed.resources).toEqual(changed.resources)
	} finally {
		uploadGate.resolve()
		await page.unmount()
		await owner.close()
	}
}

const fileJourney = async (apiFetch: typeof globalThis.fetch) => {
	vi.stubGlobal("Request", HttpRequest)
	vi.stubGlobal("Response", HttpResponse)
	vi.stubGlobal("Headers", HttpHeaders)
	const owner = new Checkfu({ baseUrl: "https://api.test", apiKey: TEST_API_KEY, fetch: apiFetch })
	try {
		const suggestion = (await owner.models.list({ limit: 1 })).data[0]
		if (suggestion === undefined) {
			throw new Error("The test deployment has no configured model")
		}
		const agent = await owner.waitForPending(
			await owner.agents.create({ name: "File reader", model: suggestion.id }),
		)
		const environment = await owner.waitForPending(
			await owner.environments.create({ name: "File reader environment" }),
		)
		const first = await owner.waitForPending(
			await owner.sessions.create({
				title: "Source workspace",
				agent: agent.id,
				environment_id: environment.id,
			}),
		)
		const bytes = new Uint8Array([0, 127, 255])
		const uploaded = await apiFetch("https://api.test/v1/files?filename=source.bin", {
			method: "POST",
			headers: {
				authorization: `Bearer ${TEST_API_KEY}`,
				"content-type": "application/octet-stream",
				"content-length": String(bytes.byteLength),
			},
			body: bytes,
		})
		const uploadedText = await uploaded.text()
		expect(uploaded.status, uploadedText).toBe(201)
		const file = JSON.parse(uploadedText) as Awaited<ReturnType<Checkfu["files"]["retrieve"]>>
		const path = `/sessions/${first.id}`
		const browserRequests: Array<{ method: string; path: string }> = []
		const browserFetch: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(input, init)
			const pathname = new URL(request.url).pathname
			browserRequests.push({ method: request.method, path: pathname })
			if (pathname === `/v1/sessions/${first.id}/outputs`) {
				return Response.json({
					type: "session_outputs",
					session_id: first.id,
					status: "saved",
					turn: 1,
					reason: null,
					recorded_at: file.created_at,
					files: [file],
					skipped: [],
				})
			}
			return apiFetch(request)
		}
		const page = await open(browserFetch, path)

		try {
			const fileAction = () =>
				page.container.querySelector<HTMLAnchorElement>(
					'[aria-label="Use in new session: source.bin"]',
				)
			await waitFor(() => expect(fileAction()).not.toBeNull())
			const action = fileAction()
			if (action === null) {
				throw new Error("Missing saved File action")
			}
			expect(new URL(action.getAttribute("href") ?? "", ORIGIN).searchParams.get("file")).toBe(
				file.id,
			)
			action.focus()
			expect(document.activeElement).toBe(action)
			await clickAndNavigate(page, action)
			await waitFor(() => {
				expect(page.container.textContent).toContain("source.bin · read-only")
				expect(page.container.querySelector('input[type="file"]')).not.toBeNull()
				expect(page.container.textContent).not.toContain("Loading credential choices")
			})
			expect(page.address().pathname).toBe("/sessions/new")
			expect(
				browserRequests.filter(
					(request) => request.method === "POST" && request.path === "/v1/sessions",
				),
			).toHaveLength(0)
			await type(field(page.container, "File mount path"), "../outside")
			expect(button(page.container, "Start session").disabled).toBe(true)
			await type(field(page.container, "File mount path"), "reference/source.bin")
			await click(page.getByText("Title and spend limit"))
			await type(await waitFor(() => field(page.container, "Title")), "Uses saved File")
			await clickAndNavigate(page, button(page.container, "Start session"))
			await waitFor(() => {
				expect(page.container.querySelector("h1")?.textContent).toBe("Uses saved File")
				expect(page.address().pathname).toMatch(/^\/sessions\/sess_/u)
				expect(page.address().pathname).not.toBe(path)
			})
			const id = page.address().pathname.split("/").at(-1)
			if (id === undefined) {
				throw new Error("The second session ID was missing")
			}
			await flush(async () => {
				expect((await owner.sessions.retrieve(id)).resources).toMatchObject([
					{
						type: "file",
						file_id: file.id,
						mount_path: "/mnt/session/uploads/reference/source.bin",
					},
				])
				expect((await owner.files.retrieve(file.id)).sha256).toBe(file.sha256)
			})
			expect(
				browserRequests.filter(
					(request) => request.method === "POST" && request.path === "/v1/sessions",
				),
			).toHaveLength(1)
			expect(
				browserRequests.filter((request) => request.path.includes(`/files/${file.id}/content`)),
			).toEqual([])
		} finally {
			await page.unmount()
		}
	} finally {
		await owner.close()
	}
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
	consoleErrors = []
	vi.spyOn(console, "error").mockImplementation((...args: ReadonlyArray<unknown>) => {
		consoleErrors.push(args)
	})
})

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
	document.body.innerHTML = ""
})

describe("dashboard journeys through the production HTTP boundary and domain", () => {
	describe.each(standaloneCreates)("$title", (create) => {
		it.each([
			{ intent: "recovers the original request", edit: false },
			{ intent: "uses a new key for changed input", edit: true },
		])(
			"$intent after signing in again",
			{ timeout: 30_000, tags: ["acceptance", `ui-${create.kind}-create-reauth`] },
			async ({ edit }) => {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { apiFetch } = yield* makeTestServer.pipe(
							Effect.provideService(IsSupportedAgentModel, (id) => id === createModel),
						)
						yield* Effect.promise(() => interruptedCreateJourney(apiFetch, create, edit))
					}).pipe(Effect.scoped),
				)
				expect(consoleErrors).toEqual([])
			},
		)
	})
	it(
		"schedules a session's first task with its admitted versions, paths and exact credential choices",
		{ timeout: 30_000, tags: ["acceptance", "ui-schedule-session"] },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const server = yield* makeTestServer
					yield* Effect.promise(() => scheduleSessionJourney(server.apiFetch))
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)
	it(
		"copies deployment-specific runnable examples for the selected environment and agent version without creating a session",
		{ timeout: 20_000, tags: ["acceptance", "ui-integration-examples"] },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const server = yield* makeTestServer
					yield* Effect.promise(() => integrationJourney(server.apiFetch))
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)
	it(
		"keeps the first Environment setup on the Agent through a failed create and delayed receipt",
		{ timeout: 20_000, tags: ["acceptance", "ui-integration-examples"] },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const server = yield* makeTestServer
					yield* Effect.promise(() => integrationJourney(server.apiFetch, "delayed"))
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)
	it(
		"keeps an Environment archived before the refreshed inventory out of Agent examples",
		{ timeout: 20_000, tags: ["acceptance", "ui-integration-examples"] },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const server = yield* makeTestServer
					yield* Effect.promise(() => integrationJourney(server.apiFetch, "archived"))
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)
	it(
		"creates automation context, retries a lost opening reply, and preserves pinned inputs through concurrent edits",
		{ timeout: 30_000, tags: ["acceptance", "ui-automation-context"] },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const server = yield* makeTestServer
					yield* Effect.promise(() => automationContextJourney(server.apiFetch))
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)
	it(
		"creates missing setup inline and recovers a committed task start without sending it twice",
		{ timeout: 25_000, tags: ["acceptance", "ui-task-start"] },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const other = new Checkfu({
							baseUrl: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const writes: Array<{ readonly key: string | null; readonly body: string }> = []
						const setupWrites: Array<{ readonly key: string | null; readonly body: string }> = []
						const agentVersions = new Map<string, number>()
						let laggingChoices = true
						let loseAgentReply = true
						let loseReply = true
						const interrupted: typeof globalThis.fetch = async (input, init) => {
							const request =
								typeof input === "object" && "method" in input ? input : new Request(input, init)
							const pathname = new URL(request.url).pathname
							if (
								laggingChoices &&
								request.method === "GET" &&
								(pathname === "/v1/agents" || pathname === "/v1/environments")
							) {
								return Response.json({ data: [], next_page: null })
							}
							const opening = request.method === "POST" && pathname === "/v1/sessions"
							const creatingAgent = request.method === "POST" && pathname === "/v1/agents"
							if (creatingAgent) {
								setupWrites.push({
									key: request.headers.get("idempotency-key"),
									body: await request.clone().text(),
								})
							}
							if (opening) {
								writes.push({
									key: request.headers.get("idempotency-key"),
									body: await request.clone().text(),
								})
							}
							const response = await apiFetch(input, init)
							if (
								response.ok &&
								request.method === "GET" &&
								/^\/v1\/agents\/[^/]+$/u.test(pathname)
							) {
								const { version } = readAgentVersion(await response.clone().json())
								agentVersions.set(pathname, version)
							}
							if (creatingAgent && loseAgentReply) {
								expect(response.ok).toBe(true)
								loseAgentReply = false
								await response.body?.cancel()
								throw new TypeError("Connection interrupted after the agent was accepted.")
							}
							if (opening && loseReply) {
								expect(response.ok).toBe(true)
								loseReply = false
								await response.body?.cancel()
								throw new TypeError("Connection interrupted after the session was accepted.")
							}
							return response
						}
						const page = await open(interrupted, "/sessions/new")
						const task = "Fix the failing test.\n\n  Keep the existing public behavior.\n"
						try {
							await waitFor(() =>
								expect(page.container.querySelector("h1")?.textContent).toBe("New session"),
							)
							await type(field(page.container, "Task"), task)
							await waitFor(() => expect(button(page.container, "Create agent")).toBeDefined())
							await type(field(page.container, "Model"), "gpt-6.2-sol")
							await click(button(page.container, "Create agent"))
							await waitFor(() => {
								expect(loseAgentReply).toBe(false)
								expect(page.container.querySelector('[role="alert"]')).not.toBeNull()
							})
							await click(button(page.container, "Retry creating agent"))
							await waitFor(() =>
								expect(page.container.textContent).not.toContain("Create your first agent"),
							)
							await click(button(page.container, "Create environment"))
							await waitFor(() =>
								expect(page.container.querySelector('input[type="file"]')).not.toBeNull(),
							)
							await waitFor(() =>
								expect(button(page.container, "Start session").disabled).toBe(false),
							)
							const agent = (await other.agents.list()).data[0]
							const environment = (await other.environments.list()).data[0]
							if (agent === undefined || environment === undefined) {
								throw new Error("The inline setup did not create both resources.")
							}
							await flush(async () => {
								await other.waitForPending(
									await other.agents.create({ name: "Another agent", model: agent.model.id }),
								)
								await other.waitForPending(
									await other.environments.create({ name: "Another workspace" }),
								)
								laggingChoices = false
								await refreshFromVisibility()
							})
							const selected = (label: string) =>
								[...page.container.querySelectorAll("label")].find(
									(element) => element.textContent === label,
								)?.control
							expect(selected("Agent")).toMatchObject({ value: agent.id })
							expect(selected("Environment")).toMatchObject({ value: environment.id })
							const peerEnvironment = (await other.environments.list()).data.find(
								(item) => item.name === "Another workspace",
							)
							const picker = selected("Environment")
							if (peerEnvironment === undefined || picker?.tagName !== "SELECT") {
								throw new Error("The new Environment was not available in the picker.")
							}
							await flush(async () => {
								fireEvent.change(picker, { target: { value: peerEnvironment.id } })
							})
							await settle()
							expect(selected("Environment")).toMatchObject({ value: peerEnvironment.id })
							expect(field(page.container, "Task").value).toBe(task)
							await click(button(page.container, "Start session"))
							await waitFor(() => expect(loseReply).toBe(false))
							await waitFor(() =>
								expect(page.container.querySelector('[role="alert"]')).not.toBeNull(),
							)
							expect(field(page.container, "Task").value).toBe(task)
							const accepted = (await other.sessions.list()).data
							expect(accepted).toHaveLength(1)
							const session = accepted[0]
							if (session === undefined) {
								throw new Error("The task session was not persisted.")
							}
							await flush(async () => {
								await other.waitForPending(
									await other.agents.update(agent.id, { version: 1, name: "Assistant v2" }),
								)
							})
							await vi.waitFor(
								async () => {
									await refreshFromVisibility()
									expect(agentVersions.get(`/v1/agents/${agent.id}`)).toBe(2)
								},
								{ timeout: 5000 },
							)
							const agentPicker =
								page.container.querySelector<HTMLSelectElement>("#workspace-agent")
							expect(agentPicker?.selectedOptions[0]?.textContent).toContain(
								`${agent.name} v${agent.version}`,
							)
							await clickAndNavigate(page, button(page.container, "Start session"))
							await waitFor(() => expect(page.address().pathname).toBe(`/sessions/${session.id}`))
							await flush(async () => {
								const sessions = (await other.sessions.list()).data
								expect(sessions).toHaveLength(1)
								expect(writes).toHaveLength(2)
								expect(writes[0]?.key).toEqual(expect.any(String))
								expect(writes[1]).toEqual(writes[0])
								const opened = await other.sessions.retrieve(session.id)
								expect(opened.agent).toMatchObject({ id: agent.id, version: 1 })
								expect(opened.environment_id).toBe(peerEnvironment?.id)
								expect(setupWrites).toHaveLength(2)
								expect(setupWrites[0]?.key).toEqual(expect.any(String))
								expect(setupWrites[1]).toEqual(setupWrites[0])
								const messages = (await other.sessions.events.list(session.id)).data.filter(
									(event) => event.type === "user.message",
								)
								expect(messages).toHaveLength(1)
								expect(messages[0]).toMatchObject({ content: [{ type: "text", text: task }] })
								expect((await other.agents.list()).data).toHaveLength(2)
								expect((await other.environments.list()).data).toHaveLength(2)
							})
						} finally {
							await page.unmount()
							await other.close()
						}
					})
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)
	it(
		"opens a draft from a saved File row and admits its identity without moving bytes",
		{ timeout: 25_000 },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const server = yield* makeTestServer
					yield* Effect.promise(() => fileJourney(server.apiFetch))
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)

	it(
		"rejects an invalid skill without partial admission and preserves the form to create a corrected session",
		{ timeout: 20_000, tags: ["acceptance", "ui-session-admission"] },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const server = yield* makeTestServer
					yield* Effect.promise(() => sessionJourney(server.apiFetch))
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)
	it(
		"authors YAML in the UI and explicitly rebases a stale edit without losing tools or historical versions",
		{ timeout: 45_000, tags: ["acceptance", "ui-agent-conflict"] },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const server = yield* makeTestServer
					yield* Effect.promise(() => agentJourney(server.apiFetch))
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)
	it(
		"creates a memory, preserves a conflicting draft, and saves only after loading the newer version",
		{ timeout: 20_000, tags: ["acceptance", "ui-memory-conflict"] },
		async () => {
			await Effect.runPromise(
				Effect.gen(function* () {
					const server = yield* makeTestServer
					yield* Effect.promise(() => memoryJourney(server.apiFetch))
				}).pipe(Effect.scoped),
			)
			expect(consoleErrors).toEqual([])
		},
	)
})
