// @vitest-environment happy-dom
import * as codec from "@checkfu/authoring/document"
import { connectors } from "@checkfu/integrations/connectors"
import type { JsonAgent, JsonSession } from "@checkfu/sdk/client"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { waitFor, within } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import * as AgentSource from "../src/agent-source.ts"
import { draftOf, problemsOf } from "../src/agent-draft.ts"
import { bodyOf } from "../src/agent-draft-write.ts"
import { Draft } from "../src/effect-ui/AgentData.ts"
import { AgentToolFields } from "../src/pages/AgentToolFields.ts"
import {
	button,
	choose,
	click,
	mountRoute,
	mountView,
	refreshFromVisibility,
	settle,
	stubApi,
	submit,
	type,
} from "./native-dom.ts"

const AT = "2026-11-24T00:00:00.000Z"
const dashboardSession = {
	status: 204,
	body: null,
	headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-dashboard-scope" },
}

const agent: JsonAgent = {
	type: "agent",
	metadata: {},
	harness: "pi",
	id: "agent_1",
	version: 1,
	name: "Triage",
	model: { id: "claude-sonnet-5-5" },
	system: null,
	description: null,
	mcp_servers: [{ type: "url", name: "git", url: "https://git.example.com/mcp" }],
	skills: [],
	subagents: null,
	tools: [
		{
			type: "mcp_toolset",
			mcp_server_name: "git",
			default_config: { permission_policy: { type: "always_allow" } },
		},
	],
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

const Changed = UiSchema.TaggedEnum({ Draft: { draft: Draft } })

const open = async (initial = agent, openApiVisible = false) => {
	const held = { draft: draftOf(initial) }
	const Form = Html.component({ name: "AgentToolFixture", model: Draft, message: Changed }).make({
		init: () => held.draft,
		update: {
			Draft: (_, { draft }) => {
				held.draft = draft
				return draft
			},
		},
		view: (h, draft) =>
			h.div.children(
				AgentToolFields(
					h,
					draft,
					problemsOf(draft),
					(next) => Changed.Draft({ draft: next }),
					{ accounts: {}, choose: () => Changed.Draft({ draft }) },
					{ visible: openApiVisible, toggle: Changed.Draft({ draft }), service: undefined },
				),
			),
	})
	const mounted = await mountView("/", (container) =>
		BrowserHost.mountEffect(Form, Effect.succeed({}), container),
	)
	await waitFor(() => expect(names(mounted.container)).toHaveLength(initial.mcp_servers.length), {
		timeout: 5000,
	})
	return { ...mounted, held }
}

const names = (container: HTMLElement): ReadonlyArray<HTMLInputElement> => [
	...container.querySelectorAll<HTMLInputElement>('input[placeholder="github"]'),
]

const permissionFields = (container: HTMLElement): ReadonlyArray<HTMLSelectElement> =>
	within(container).getAllByRole<HTMLSelectElement>("combobox", { name: "Permissions" })

const permissions = (container: HTMLElement): ReadonlyArray<string> =>
	permissionFields(container).map((select) => select.value)

afterEach(() => vi.unstubAllGlobals())

const validInputSchemaText = `{
  "type": "object",
  "properties": {
    "a": {"type":"number", "maximum":1e4},
    "b": {"type":["string","null"], "default":null}
  },
  "required": ["a", "b"]
}`
const validInputSchema = {
	type: "object",
	properties: {
		a: { type: "number", maximum: 10_000 },
		b: { type: ["string", "null"], default: null },
	},
	required: ["a", "b"],
}

it("rejects duplicate schema members during Agent creation and preserves the corrected request on retry", async () => {
	const saved = { ...agent, name: "Schema author" }
	let writes = 0
	const sent = stubApi(({ path, method }) => {
		switch (new URL(path, "https://dashboard.test").pathname) {
			case "/auth/session":
				return dashboardSession
			case "/v1/provider_credentials":
			case "/v1/models":
				return { body: { data: [], next_page: null } }
			case "/v1/agents":
				if (method === "POST" && ++writes === 1) {
					return {
						status: 502,
						body: { error: { type: "api_error", message: "The save response was interrupted." } },
					}
				}
				return { body: saved }
			case `/v1/agents/${saved.id}`:
				return { body: saved }
			default:
				throw new Error(`Unexpected request ${path}`)
		}
	})
	const posts = () => sent.filter(({ path, method }) => path === "/v1/agents" && method === "POST")
	const view = await mountRoute("/agents/new")
	await view.findByRole("heading", { name: "New agent" })
	await view.findByRole("textbox", { name: "Name" })
	const input = (id: string) => view.container.querySelector<HTMLInputElement>(`#${id}`)
	const schema = () =>
		view.container.querySelector<HTMLTextAreaElement>("#agent-custom-tool-0-schema")
	await type(input("agent-name"), saved.name)
	await type(input("agent-model"), "configured-model")
	await click(view.getByRole("button", { name: "Add custom tool" }))
	const name = () => input("agent-custom-tool-0-name")
	await waitFor(() => expect(name()).not.toBeNull())
	await type(name(), "?")
	await type(input("agent-custom-tool-0-description"), "Look up a value.")
	await view.findByText("Use 1 to 64 letters, digits, underscores or hyphens.")
	expect(name()?.getAttribute("aria-describedby")).toBe("agent-custom-tool-0-name-error")
	await type(name(), "lookup")
	const duplicate = String.raw`{
  "type":"object", "required":["a"], "\u0072equired":["b"]
}`
	await type(schema(), duplicate)
	await submit(view.container.querySelector("form"))
	expect(posts()).toHaveLength(0)
	await view.findByText(/Duplicate object member at line 2, column \d+\./)
	expect(schema()?.value).toBe(duplicate)
	expect(schema()?.getAttribute("aria-invalid")).toBe("true")
	expect(schema()?.getAttribute("aria-describedby")).toContain("agent-custom-tool-0-schema-error")
	expect(name()?.getAttribute("aria-describedby")).toBeNull()
	expect(button(view.container, "Create agent").disabled).toBe(true)

	await type(schema(), validInputSchemaText)
	await submit(view.container.querySelector("form"))
	await view.findByText("The save response was interrupted.")
	expect(posts()).toHaveLength(1)
	expect(posts()[0]?.body).toEqual({
		name: saved.name,
		harness: "pi",
		model: { id: "configured-model" },
		description: null,
		system: null,
		tools: [
			{
				type: "custom",
				name: "lookup",
				description: "Look up a value.",
				input_schema: validInputSchema,
			},
		],
	})
	expect(schema()?.value).toBe(validInputSchemaText)
	const key = posts()[0]?.headers.get("idempotency-key")
	expect(key).toBeTruthy()
	await submit(view.container.querySelector("form"))
	await view.findByRole("heading", { name: saved.name })
	expect(posts()).toHaveLength(2)
	expect(posts()[1]?.headers.get("idempotency-key")).toBe(key)
	expect(posts()[1]?.body).toEqual(posts()[0]?.body)
})

describe("the agent form's MCP servers", () => {
	it("uses the catalog URL as the agent server's credential match", async () => {
		const form = await open()
		await click(button(form.container, "Add server"))
		await waitFor(() => expect(names(form.container)).toHaveLength(2))
		await choose(form.container.querySelector('select:has(option[value="linear"])'), "linear")
		expect(bodyOf(form.held.draft).mcp_servers).toContainEqual({
			type: "url",
			name: "linear",
			url: "https://mcp.linear.app/mcp",
		})
		expect(permissions(form.container)).toEqual(["always_allow", ""])
		await form.unmount()
	})

	it("follows the chosen preset until the author edits the name", async () => {
		const form = await open()
		try {
			await click(button(form.container, "Add server"))
			await waitFor(() => expect(names(form.container)).toHaveLength(2))
			const connector = () =>
				form.container.querySelector<HTMLSelectElement>('select:has(option[value="linear"])')
			const name = () => names(form.container)[1] ?? null
			const url = () =>
				form.container.querySelectorAll<HTMLInputElement>('input[type="url"]')[1] ?? null
			const servers = () => bodyOf(form.held.draft).mcp_servers ?? []
			const toolsets = () => bodyOf(form.held.draft).tools ?? []
			expect(name()?.value).toBe("")

			await choose(connector(), "linear")
			expect(name()?.value).toBe("linear")
			await choose(permissionFields(form.container)[1] ?? null, "always_ask")
			await choose(connector(), "github")
			expect(name()?.value).toBe("github")
			expect(servers()[1]).toMatchObject({ name: "github", url: connectors.github.mcp.url })
			expect(toolsets()).toEqual([
				agent.tools[0],
				{
					type: "mcp_toolset",
					mcp_server_name: "github",
					default_config: { permission_policy: { type: "always_ask" } },
				},
			])

			await choose(connector(), "")
			expect(name()?.value).toBe("")
			await type(url(), "https://custom.example.test/mcp")
			expect(name()?.value).toBe("")
			await type(url(), connectors.github.mcp.url)
			expect(name()?.value).toBe("github")
			await choose(connector(), "linear")
			expect(name()?.value).toBe("linear")
			await type(name(), "lin")
			await type(name(), "linear")
			await choose(connector(), "github")
			expect(servers()[1]).toMatchObject({ name: "linear", url: connectors.github.mcp.url })
			await type(url(), "https://custom.example.test/mcp")
			expect(servers()[1]).toMatchObject({ name: "linear", url: "https://custom.example.test/mcp" })
			expect(toolsets()[1]).toMatchObject({ mcp_server_name: "linear" })
			expect(servers()[0]).toEqual(agent.mcp_servers[0])
			expect(toolsets()[0]).toEqual(agent.tools[0])
		} finally {
			await form.unmount()
		}
	})

	it("leaves git's permission on git while a second server is typed past its name to github", async () => {
		const form = await open()
		await click(button(form.container, "Add server"))
		await waitFor(() => expect(names(form.container)).toHaveLength(2))
		for (const typed of ["g", "gi", "git", "gith", "github"]) {
			await type(names(form.container)[1] ?? null, typed)
			expect(permissions(form.container)).toEqual(["always_allow", ""])
			expect(names(form.container)[0]?.value).toBe("git")
		}
		expect(bodyOf(form.held.draft).tools).toEqual(agent.tools)
		await form.unmount()
	})

	it("renames a server with its permission, and removes the permission with the server", async () => {
		const form = await open()
		await type(names(form.container)[0] ?? null, "scm")
		expect(permissions(form.container)).toEqual(["always_allow"])
		expect(bodyOf(form.held.draft).tools).toEqual([{ ...agent.tools[0], mcp_server_name: "scm" }])

		await click(button(form.container, "Add server"))
		await waitFor(() => expect(names(form.container)).toHaveLength(2))
		await type(names(form.container)[1] ?? null, "git")
		expect(permissions(form.container)).toEqual(["always_allow", ""])
		await click(
			form.container.querySelector<HTMLButtonElement>('button[aria-label="Remove scm"]') ??
				form.container,
		)
		expect(permissions(form.container)).toEqual([""])
		expect(bodyOf(form.held.draft).tools).toEqual([])
		await form.unmount()
	})
	it("supports review policy for MCP servers and built-in bot tools in the form", async () => {
		const form = await open()
		try {
			await choose(permissionFields(form.container)[0] ?? null, "review")
			const summary = await waitFor(() => {
				const element = [...form.container.querySelectorAll("summary")].find(
					(node) => node.textContent === "Workspace tools",
				)
				if (element === undefined) {
					throw new Error("Missing Workspace tools summary")
				}
				return element
			})
			await click(summary)
			const defaultApproval = await waitFor(() => {
				const element = form.container.querySelector<HTMLSelectElement>(
					"#workspace-default-approval",
				)
				expect(element).not.toBeNull()
				return element
			})
			await choose(defaultApproval, "review")
			const choice = form.container.querySelector<HTMLSelectElement>("#workspace-tool-choice")
			expect([...(choice?.options ?? [])].map((option) => option.value)).toEqual(
				expect.arrayContaining(["web_search", "web_fetch", "remember"]),
			)
			await choose(choice, "web_search")
			await choose(
				form.container.querySelector<HTMLSelectElement>("#workspace-tool-web_search-approval"),
				"review",
			)
			await choose(choice, "web_fetch")
			await choose(
				form.container.querySelector<HTMLSelectElement>("#workspace-tool-web_fetch-approval"),
				"always_ask",
			)
			await choose(choice, "remember")
			await choose(
				form.container.querySelector<HTMLSelectElement>("#workspace-tool-remember-availability"),
				"disabled",
			)
			expect(bodyOf(form.held.draft).tools).toEqual([
				{
					type: "mcp_toolset",
					mcp_server_name: "git",
					default_config: { permission_policy: { type: "review" } },
				},
				{
					type: "agent_toolset",
					default_config: { permission_policy: { type: "review" } },
					configs: [
						{ name: "web_search", permission_policy: { type: "review" } },
						{ name: "web_fetch", permission_policy: { type: "always_ask" } },
						{ name: "remember", enabled: false },
					],
				},
			])
		} finally {
			await form.unmount()
		}
	})

	it("preserves and edits review policies on OpenAPI operations", async () => {
		const withOpenApi: JsonAgent = {
			...agent,
			tools: [
				...agent.tools,
				{
					type: "openapi_toolset",
					name: "billing",
					base_url: "https://billing.example.com",
					default_config: { permission_policy: { type: "always_ask" } },
					configs: [{ name: "refund", permission_policy: { type: "review" } }],
					operations: [
						{
							name: "refund",
							description: "Issue a refund.",
							method: "post",
							path: "/refunds",
							parameters: [],
							input_schema: { type: "object" },
						},
						{
							name: "listRefunds",
							description: "List refunds.",
							method: "get",
							path: "/refunds",
							parameters: [],
							input_schema: { type: "object" },
						},
					],
				},
			],
		}
		const form = await open(withOpenApi, true)
		try {
			const reviewButton = await waitFor(() => button(form.container, "Review billing"), {
				timeout: 5000,
			})
			await click(reviewButton)
			const refundSelect = await waitFor(() => {
				const element = form.container.querySelector<HTMLSelectElement>("#openapi-policy-refund")
				expect(element).not.toBeNull()
				return element
			})
			expect(refundSelect?.value).toBe("review")
			const listSelect = form.container.querySelector<HTMLSelectElement>(
				"#openapi-policy-listRefunds",
			)
			expect(listSelect?.value).toBe("always_ask")
			await choose(listSelect, "review")
			await click(button(form.container, "Use selected operations"))
			const saved = bodyOf(form.held.draft).tools.find((tool) => tool.type === "openapi_toolset")
			expect(saved).toMatchObject({
				type: "openapi_toolset",
				name: "billing",
				default_config: { permission_policy: { type: "always_ask" } },
				configs: [
					{ name: "refund", permission_policy: { type: "review" } },
					{ name: "listRefunds", permission_policy: { type: "review" } },
				],
			})
		} finally {
			await form.unmount()
		}
	})
})

describe("the default MCP permission", () => {
	it("says every tool asks first, read-only ones included, in the form and on the saved agent", async () => {
		const form = await open()
		await click(button(form.container, "Add server"))
		await waitFor(() => expect(names(form.container)).toHaveLength(2))
		const selects = permissionFields(form.container)
		const chosen = selects[1]?.selectedOptions[0]?.textContent ?? ""
		expect(chosen).toBe("Ask first (default)")
		expect(form.container.textContent).not.toMatch(/read-only/iu)
		await form.unmount()
	})
})

describe("agent revision navigation", () => {
	const routeRenderWait = { timeout: 3000 }
	const revision: JsonAgent = {
		...agent,
		model: { id: "historical-model" },
		system: "Original instructions",
	}
	const head: JsonAgent = {
		...agent,
		version: 2,
		model: { id: "current-model" },
		system: "Current instructions",
		mcp_servers: [],
		tools: [],
	}
	const agentPath = `/agents/${agent.id}`
	const agentApiPath = `/v1${agentPath}`
	const session: JsonSession = {
		id: "sesn_1",
		type: "session",
		title: "Run using version one",
		agent: revision,
		environment_id: "env_1",
		mcp_server_credentials: [],
		machine_credentials: [],
		vault_ids: [],
		metadata: {},
		resources: [],
		status: "idle",
		turn: 1,
		usage: { input_tokens: 1, output_tokens: 1 },
		created_at: AT,
		updated_at: AT,
		archived_at: null,
	}

	const openRoute = async (
		initialPath: string,
		initialAgent = head,
		history: ReadonlyArray<JsonAgent> = [revision],
		beforeRevisionRead?: (version: string) => Promise<void>,
	) => {
		let current = initialAgent
		vi.stubGlobal(
			"EventSource",
			class {
				addEventListener(): void {}
				close(): void {}
			},
		)
		const sent = stubApi(async ({ path, method, body }) => {
			const url = new URL(path, "https://dashboard.test")
			switch (url.pathname) {
				case "/auth/session":
					return dashboardSession
				case "/v1/sessions":
					return { body: { data: [session], next_page: null } }
				case `/v1/sessions/${session.id}`:
					return { body: session }
				case `/v1/sessions/${session.id}/events`:
					return { body: { data: [], next_page: null } }
				case `${agentApiPath}/versions`:
					return { body: { data: [current, ...history], next_page: null } }
				case `${agentApiPath}/archive`:
					return {
						status: 409,
						body: {
							error: {
								type: "conflict_error",
								message:
									url.searchParams.get("version") === String(current.version)
										? "This agent is still in use."
										: "Agent changed.",
							},
						},
					}
				case agentApiPath: {
					if (method === "POST") {
						const { version, ...changes } = body as {
							version: number
							name?: string
							system?: string
						}
						if (version !== current.version) {
							return {
								status: 409,
								body: { error: { type: "conflict_error", message: "Agent changed." } },
							}
						}
						current = { ...current, ...changes, version: version + 1 }
						return { body: current }
					}
					const pinned = url.searchParams.get("version")
					if (pinned === null) {
						return { body: current }
					}
					await beforeRevisionRead?.(pinned)
					const saved = history.find(({ version }) => pinned === String(version))
					if (saved !== undefined) {
						return { body: saved }
					}
					return {
						status: 404,
						body: { error: { type: "not_found_error", message: "Agent revision not found." } },
					}
				}
				default:
					throw new Error(`Unexpected request ${path}`)
			}
		})
		const view = await mountRoute(initialPath)
		return {
			...view,
			followLink: click,
			current: () => current,
			advanceAgent: (changes: Partial<JsonAgent>) => {
				current = { ...current, ...changes, version: current.version + 1 }
			},
			updateAgent: async (changes: Partial<JsonAgent>) => {
				current = { ...current, ...changes, version: current.version + 1 }
				await refreshFromVisibility()
			},
			posts: () =>
				sent
					.filter(({ path, method }) => path === agentApiPath && method === "POST")
					.map(({ body }) => body),
			agentRequests: () =>
				sent.filter(({ path }) => path.startsWith(agentApiPath)).map(({ path }) => path),
			archives: () =>
				sent
					.filter(
						({ path, method }) => path.startsWith(`${agentApiPath}/archive`) && method === "POST",
					)
					.map(({ path }) => path),
		}
	}

	it.each(["success", "failure"] as const)(
		"refreshes the open YAML revision after a superseded render returns %s",
		async (outcome) => {
			const render = { timeout: 10_000 }
			const stale = Promise.withResolvers<AgentSource.AgentSourceCodec>()
			const source = vi
				.spyOn(AgentSource, "loadAgentSource")
				.mockImplementationOnce(() => stale.promise)
			const view = await openRoute(agentPath, { ...agent, system: "Earlier instructions" })
			try {
				await click(await view.findByRole("button", { name: "YAML" }, render))
				await waitFor(() => expect(source).toHaveBeenCalledTimes(1), render)
				await view.updateAgent({ name: "Updated Agent", system: "New revision instructions" })
				await view.findByRole("heading", { name: "Updated Agent" }, render)
				await view.findByText("Loading YAML…", undefined, render)
				expect(view.queryByRole("button", { name: "Copy agent YAML" })).toBeNull()

				if (outcome === "success") {
					stale.resolve(codec)
				} else {
					stale.reject(new Error("Superseded render failed."))
				}
				const copy = await view.findByRole("button", { name: "Copy agent YAML" }, render)
				const text = view.container.querySelector('[aria-label="Agent YAML"] code')?.textContent
				expect(text).toContain("New revision instructions")
				expect(text).not.toContain("Earlier instructions")
				expect(view.queryByText("Superseded render failed.")).toBeNull()
				expect(source).toHaveBeenCalledTimes(2)

				const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
				try {
					await click(copy)
					expect(clipboard).toHaveBeenCalledWith(text)
				} finally {
					clipboard.mockRestore()
				}
			} finally {
				source.mockRestore()
				await view.unmount()
			}
		},
		20_000,
	)

	it("shows the default permission for a saved server without an explicit policy", async () => {
		const view = await openRoute(agentPath, {
			...agent,
			mcp_servers: [
				...agent.mcp_servers,
				{ type: "url", name: "docs", url: "https://docs.example.com/mcp" },
			],
		})
		await view.findByText("All tools · Ask first (default)", undefined, routeRenderWait)
		expect(view.container.textContent).not.toMatch(/read-only/iu)
	})

	it("shows review policies on saved MCP servers and OpenAPI operations", async () => {
		const view = await openRoute(agentPath, {
			...agent,
			tools: [
				{
					type: "mcp_toolset",
					mcp_server_name: "git",
					default_config: { permission_policy: { type: "review" } },
				},
				{
					type: "openapi_toolset",
					name: "billing",
					base_url: "https://billing.example.com",
					default_config: { permission_policy: { type: "always_ask" } },
					configs: [{ name: "refund", permission_policy: { type: "review" } }],
					operations: [
						{
							name: "refund",
							description: "Issue a refund.",
							method: "post",
							path: "/refunds",
							parameters: [],
							input_schema: { type: "object" },
						},
					],
				},
			],
		})
		await view.findByText("All tools · Review first (fail closed)", undefined, routeRenderWait)
		await view.findByText("Review first", undefined, routeRenderWait)
	})

	it("refreshes the shown version after archive refusal and preserves dependency errors", async () => {
		const view = await openRoute(agentPath)
		await click(await view.findByRole("button", { name: "Archive" }, routeRenderWait))
		const confirm = await view.findByRole("button", { name: "Archive agent" }, routeRenderWait)
		expect(view.archives()).toEqual([])
		view.advanceAgent({ name: "New agent name" })
		await click(confirm)
		await view.findByText("Agent changed.", undefined, routeRenderWait)
		await view.findByRole("heading", { name: "New agent name" }, routeRenderWait)
		expect(view.archives()).toEqual([`${agentApiPath}/archive?version=2`])
		await click(button(view.container, "Archive"))
		await click(await view.findByRole("button", { name: "Archive agent" }, routeRenderWait))
		await view.findByText("This agent is still in use.", undefined, routeRenderWait)
		expect(view.archives()).toEqual([
			`${agentApiPath}/archive?version=2`,
			`${agentApiPath}/archive?version=3`,
		])
		expect(new URL(view.location().url, "https://dashboard.test").pathname).toBe(agentPath)
	})

	it.each([
		{ path: "/sessions", name: `${revision.name} v${revision.version}` },
		{ path: `/sessions/${session.id}`, name: `${revision.name} v${revision.version}` },
	])("opens the pinned revision from $path", async ({ path, name }) => {
		const view = await openRoute(path, head)
		const link = await view.findByRole("link", { name }, routeRenderWait)
		const pinnedRead = `${agentApiPath}?version=1`
		expect(link.getAttribute("href")).toBe(`${agentPath}?version=1`)
		const initialReads = view.agentRequests().length
		await view.followLink(link)
		await view.findByText("historical-model", undefined, routeRenderWait)
		expect(view.getByText("Original instructions")).toBeDefined()
		expect(view.queryByRole("button", { name: "Edit" })).toBeNull()
		expect(view.queryByRole("button", { name: "Archive" })).toBeNull()
		expect(view.agentRequests().slice(initialReads)).toEqual([pinnedRead])
	})

	it("waits for the pinned Agent response before rendering revision details", async () => {
		const requested = Promise.withResolvers<string>()
		const reply = Promise.withResolvers<void>()
		const view = await openRoute("/sessions", head, [revision], (version) => {
			requested.resolve(version)
			return reply.promise
		})
		const link = await view.findByRole(
			"link",
			{ name: `${revision.name} v${revision.version}` },
			routeRenderWait,
		)
		const navigation = view.followLink(link)
		try {
			expect(await requested.promise).toBe("1")
			await navigation
			expect(view.queryByText("historical-model")).toBeNull()
			expect(view.queryByText("Current instructions")).toBeNull()
		} finally {
			reply.resolve()
			await navigation
		}
		expect(await view.findByText("Original instructions", undefined, routeRenderWait)).toBeDefined()
		expect(view.location().url).toBe(`${agentPath}?version=1`)
		expect(view.agentRequests()).toEqual([`${agentApiPath}?version=1`])
	})

	it("keeps a directly loaded revision and the current editor separate through history", async () => {
		const view = await openRoute(`${agentPath}?version=1`)
		await view.findByText("historical-model", undefined, routeRenderWait)
		await view.followLink(view.getByRole("link", { name: "View current agent" }))
		await view.findByText("current-model", undefined, routeRenderWait)
		expect(view.location().url).toBe(agentPath)
		await click(view.getByRole("button", { name: "Edit" }))
		await view.findByRole("button", { name: "Save new version" }, routeRenderWait)
		await view.back()
		await settle()
		await view.findByText("historical-model", undefined, routeRenderWait)
		expect(view.location().url).toBe(`${agentPath}?version=1`)
		await Effect.runPromise(view.router.forward)
		await settle()
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.location().url).toBe(agentPath)
		expect(view.getByText("Current instructions")).toBeDefined()
		expect(view.agentRequests()).toEqual([
			`${agentApiPath}?version=1`,
			agentApiPath,
			`${agentApiPath}?version=1`,
			agentApiPath,
		])
	})

	it("opens the version list on demand and fetches individual revisions when selected", async () => {
		const latest = { ...head, version: 3, system: "Latest instructions" }
		const view = await openRoute(agentPath, latest, [head, revision])
		const history = await view.findByRole("button", { name: "Version history" }, routeRenderWait)
		vi.useFakeTimers()
		try {
			history.focus()
			await vi.advanceTimersByTimeAsync(51)
			expect(document.activeElement).toBe(history)
			expect(view.agentRequests()).toEqual([agentApiPath])
		} finally {
			vi.useRealTimers()
		}
		await click(history)
		const previous = await view.findByRole("link", { name: "Version 2" }, routeRenderWait)
		expect(previous.getAttribute("href")).toBe(`${agentPath}?version=2&view=versions`)
		const latestSaved = view.getByRole("link", { name: "Version 3 (current)" })
		expect(latestSaved.getAttribute("href")).toBe(`${agentPath}?version=3&view=versions`)
		expect(latestSaved.getAttribute("aria-current")).toBe("page")
		expect(view.agentRequests()).toEqual([agentApiPath, `${agentApiPath}/versions?limit=10`])
		await view.followLink(previous)
		await view.findByText("Current instructions", undefined, routeRenderWait)
		expect(view.location().url).toBe(`${agentPath}?version=2&view=versions`)
		const viewing = await view.findByRole("link", { name: "Version 2" }, routeRenderWait)
		expect(viewing.getAttribute("aria-current")).toBe("page")
		await view.followLink(await view.findByRole("link", { name: "Version 1" }, routeRenderWait))
		await view.findByText("Original instructions", undefined, routeRenderWait)
		expect(view.location().url).toBe(`${agentPath}?version=1&view=versions`)
		expect(view.queryByRole("link", { name: "Version 0" })).toBeNull()
		expect(view.queryByRole("button", { name: "Edit" })).toBeNull()
		await view.followLink(view.getByRole("link", { name: "View current agent" }))
		await view.findByText("Latest instructions", undefined, routeRenderWait)
		expect(view.location().url).toBe(`${agentPath}?view=versions`)
		const toggle = view.getByRole("button", { name: "Version history" })
		expect(toggle.getAttribute("aria-expanded")).toBe("true")
		await click(toggle)
		expect(view.location().url).toBe(agentPath)
		expect(view.queryByRole("link", { name: "Version 2" })).toBeNull()
		expect(view.agentRequests().filter((path) => !path.includes("/versions?"))).toEqual([
			agentApiPath,
			`${agentApiPath}?version=2`,
			`${agentApiPath}?version=1`,
			agentApiPath,
		])
		expect(view.posts()).toEqual([])
	}, 20_000)

	const exactAgent: JsonAgent = {
		...head,
		name: " Padded ",
		description: "",
		system: "  Keep the original prompt.\n\n",
		mcp_servers: [{ type: "url", name: "reports", url: "https://reports.example/mcp" }],
		tools: [
			{
				type: "custom",
				name: "before",
				description: "Read the report.",
				input_schema: { type: "object" },
			},
			{ type: "mcp_toolset", mcp_server_name: "reports" },
			{
				type: "custom",
				name: "after",
				description: "Save the report.",
				input_schema: { type: "object" },
			},
		],
	}

	const sourceIn = async (view: Awaited<ReturnType<typeof openRoute>>) => {
		await click(view.getByRole("button", { name: "YAML" }))
		await view.findByRole("textbox", { name: "Agent definition" }, routeRenderWait)
		const field = view.container.querySelector("textarea")
		if (field === null) {
			throw new Error("Missing editor for the agent definition")
		}
		return field
	}

	const editExactAgent = async () => {
		const view = await openRoute(agentPath, exactAgent)
		await click(await view.findByRole("button", { name: "Edit" }, routeRenderWait))
		return view
	}

	it("preserves invalid schema text during a concurrent Agent edit and saves only a corrected schema", async () => {
		const view = await editExactAgent()
		const schema = () =>
			view.container.querySelector<HTMLTextAreaElement>("#agent-custom-tool-0-schema")
		const otherSchema = () =>
			view.container.querySelector<HTMLTextAreaElement>("#agent-custom-tool-1-schema")
		const invalid = '{\n  "type":"object", "properties":{"a":{"maximum":1e400}}\n}'
		await type(schema(), invalid)
		const reformatted = '{ "type": "object" }'
		await type(otherSchema(), reformatted)
		await submit(view.container.querySelector("form"))
		expect(view.posts()).toHaveLength(0)
		await view.findByText(/finite numbers/)
		expect(schema()?.getAttribute("aria-describedby")).toContain("agent-custom-tool-0-schema-error")
		const latestTools = exactAgent.tools.map((tool) =>
			tool.type === "custom" && tool.name === "after"
				? { ...tool, description: "Store the report for later." }
				: tool,
		)
		await view.updateAgent({ tools: latestTools })
		const apply = await view.findByRole("button", { name: "Apply my edits to v3" }, routeRenderWait)
		expect(apply.hasAttribute("disabled")).toBe(true)
		expect(schema()?.value).toBe(invalid)
		expect(view.posts()).toHaveLength(0)

		await type(schema(), validInputSchemaText)
		await waitFor(() => expect(button(view.container, "Apply my edits to v3").disabled).toBe(false))
		await click(button(view.container, "Apply my edits to v3"))
		expect(schema()?.value).toBe(validInputSchemaText)
		expect(otherSchema()?.value).toBe(reformatted)
		await submit(view.container.querySelector("form"))
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.posts()).toEqual([
			{
				version: 3,
				mcp_servers: exactAgent.mcp_servers,
				tools: latestTools.map((tool) =>
					tool.type === "custom" && tool.name === "before"
						? { ...tool, input_schema: validInputSchema }
						: tool,
				),
			},
		])
	})

	it("saves an explicit selection of available MCP tools", async () => {
		const view = await openRoute(agentPath, agent)
		await click(await view.findByRole("button", { name: "Edit" }, routeRenderWait))
		await choose(
			await view.findByRole<HTMLSelectElement>("combobox", { name: "Available tools" }),
			"selected",
		)
		await click(view.getByRole("button", { name: "Rule for one tool" }))
		await type(await view.findByRole<HTMLInputElement>("textbox", { name: /^Tool$/u }), "get_issue")
		await submit(view.container.querySelector("form"))
		await view.findByText(/Only selected tools · 1 included/u, {}, routeRenderWait)
		expect(view.posts()).toEqual([
			{
				version: agent.version,
				mcp_servers: agent.mcp_servers,
				tools: [
					{
						type: "mcp_toolset",
						mcp_server_name: "git",
						default_config: { enabled: false, permission_policy: { type: "always_allow" } },
						configs: [
							{ name: "get_issue", enabled: true, permission_policy: { type: "always_ask" } },
						],
					},
				],
			},
		])
	})

	it.each(["server default", "named tool"] as const)(
		"preserves disabled tools when saving the %s permission",
		async (target) => {
			const disabledToolset = {
				type: "mcp_toolset",
				mcp_server_name: "git",
				default_config: { enabled: false, permission_policy: { type: "always_ask" } },
				configs: [{ name: "delete", enabled: false, permission_policy: { type: "always_ask" } }],
			} as const
			const saved = { ...agent, version: 2, tools: [disabledToolset] }
			const view = await openRoute(agentPath, saved)
			await click(await view.findByRole("button", { name: "Edit" }, routeRenderWait))
			const selector = view.getByRole("combobox", {
				name: target === "server default" ? "Permissions" : "Permission",
			})
			if (selector.tagName !== "SELECT") {
				throw new Error("Missing permission selector")
			}
			await choose(selector as HTMLSelectElement, "always_allow")
			await submit(view.container.querySelector("form"))
			await view.findByRole("button", { name: "Edit" }, routeRenderWait)
			const permission_policy = { type: "always_allow" }
			expect(view.posts()).toEqual([
				{
					version: saved.version,
					mcp_servers: saved.mcp_servers,
					tools: [
						{
							...disabledToolset,
							...(target === "server default"
								? { default_config: { enabled: false, permission_policy } }
								: { configs: [{ name: "delete", enabled: false, permission_policy }] }),
						},
					],
				},
			])
		},
	)

	it("saves untouched YAML without writing or changing the saved representation", async () => {
		const view = await editExactAgent()
		const source = await sourceIn(view)
		expect(codec.parseAgentDefinition(source.value)).toMatchObject({
			name: exactAgent.name,
			system: exactAgent.system,
			description: "",
			mcp_servers: exactAgent.mcp_servers,
			tools: exactAgent.tools,
		})
		await submit(view.container.querySelector("form"))
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.posts()).toEqual([])
		expect(view.current()).toEqual(exactAgent)
	})

	it("retains an edited YAML definition through mode switches and sends a sparse update", async () => {
		const view = await editExactAgent()
		const source = await sourceIn(view)
		const edited = codec.agentDefinitionYaml({
			...codec.parseAgentDefinition(source.value),
			system: "Use recent data.",
		})
		await type(source, edited)
		await click(view.getByRole("button", { name: "Form" }))
		await waitFor(() =>
			expect(view.getByRole("textbox", { name: "System prompt" })).toHaveProperty(
				"value",
				"Use recent data.",
			),
		)
		expect((await sourceIn(view)).value).toBe(edited)
		await submit(view.container.querySelector("form"))
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.posts()).toEqual([{ version: exactAgent.version, system: "Use recent data." }])
		expect(view.current()).toEqual({
			...exactAgent,
			system: "Use recent data.",
			version: exactAgent.version + 1,
		})
	})

	it("saves a metadata-only YAML edit as a versioned patch", async () => {
		const saved = { ...exactAgent, metadata: { team: "reports" } }
		const view = await openRoute(agentPath, saved)
		await click(await view.findByRole("button", { name: "Edit" }, routeRenderWait))
		const source = await sourceIn(view)
		await type(
			source,
			codec.agentDefinitionYaml({
				...codec.parseAgentDefinition(source.value),
				metadata: { team: "analysis" },
			}),
		)
		await submit(view.container.querySelector("form"))
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.posts()).toEqual([{ version: saved.version, metadata: { team: "analysis" } }])
		expect(view.current()).toEqual({
			...saved,
			version: saved.version + 1,
			metadata: { team: "analysis" },
		})
	})

	it("rebuilds YAML from the new saved version and the explicitly rebased edit", async () => {
		const view = await editExactAgent()
		const source = await sourceIn(view)
		await type(
			source,
			codec.agentDefinitionYaml({
				...codec.parseAgentDefinition(source.value),
				system: "My new prompt.",
			}),
		)
		await view.updateAgent({ description: "New description from a teammate." })
		await click(await view.findByRole("button", { name: "Apply my edits to v3" }, routeRenderWait))
		expect(codec.parseAgentDefinition((await sourceIn(view)).value)).toMatchObject({
			name: exactAgent.name,
			system: "My new prompt.",
			description: "New description from a teammate.",
			tools: exactAgent.tools,
		})
		await submit(view.container.querySelector("form"))
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.posts()).toEqual([{ version: 3, system: "My new prompt." }])
	})

	it.each(["before", "after"])(
		"rebases a custom tool edit across a teammate's %s edit",
		async (editedByTeammate) => {
			const view = await editExactAgent()
			const source = await sourceIn(view)
			const describe = (tools: JsonAgent["tools"], name: string, description: string) =>
				tools.map((tool) =>
					tool.type === "custom" && tool.name === name ? { ...tool, description } : tool,
				)
			const mine = describe(exactAgent.tools, "before", "Read the draft.")
			await type(
				source,
				codec.agentDefinitionYaml({ ...codec.parseAgentDefinition(source.value), tools: mine }),
			)
			const added = {
				type: "custom" as const,
				name: "audit",
				description: "Audit it.",
				input_schema: { type: "object" },
			}
			const latest = [...describe(exactAgent.tools, editedByTeammate, "Check the report."), added]
			await view.updateAgent({ tools: latest })
			await view.findByText(
				editedByTeammate === "before"
					? /replace the newer custom tool before/u
					: /can be applied to the newer version/u,
			)
			await click(
				await view.findByRole("button", { name: "Apply my edits to v3" }, routeRenderWait),
			)
			await submit(view.container.querySelector("form"))
			await view.findByRole("button", { name: "Edit" }, routeRenderWait)
			expect(view.posts()).toEqual([
				{
					version: 3,
					mcp_servers: exactAgent.mcp_servers,
					tools: describe(latest, "before", "Read the draft."),
				},
			])
		},
	)

	it.each(["Form", "YAML"])(
		"keeps mixed tool order after editing a tool and server from %s",
		async (mode) => {
			const view = await editExactAgent()
			const url = "https://reports.example/new"
			await type(await view.findByRole<HTMLInputElement>("textbox", { name: "URL" }), url)
			const toolDescription = await waitFor(() => {
				const field = view
					.getAllByLabelText<HTMLInputElement>("Description", { exact: true })
					.find(({ value }) => value === "Read the report.")
				if (field === undefined) {
					throw new Error("Missing tool description")
				}
				return field
			})
			await type(toolDescription, "Review the report.")
			const tools = exactAgent.tools.map((tool) =>
				tool.type === "custom" && tool.name === "before"
					? { ...tool, description: "Review the report." }
					: tool,
			)
			const mcp_servers = [{ type: "url", name: "reports", url }]
			if (mode === "YAML") {
				expect(codec.parseAgentDefinition((await sourceIn(view)).value)).toMatchObject({
					tools,
					mcp_servers,
				})
			}
			await submit(view.container.querySelector("form"))
			await view.findByRole("button", { name: "Edit" }, routeRenderWait)
			expect(view.posts()).toEqual([{ version: exactAgent.version, tools, mcp_servers }])
		},
	)

	it("keeps an explicit YAML name and tool order across form edits and a concurrent save", async () => {
		const view = await editExactAgent()
		const source = await sourceIn(view)
		const ordered = [...exactAgent.tools].reverse()
		const name = "  Revised report  "
		await type(
			source,
			codec.agentDefinitionYaml({
				...codec.parseAgentDefinition(source.value),
				name,
				tools: ordered,
			}),
		)
		await click(view.getByRole("button", { name: "Form" }))
		await type(view.container.querySelector("textarea"), "My new prompt.")
		expect(codec.parseAgentDefinition((await sourceIn(view)).value)).toMatchObject({
			name,
			system: "My new prompt.",
			tools: ordered,
		})
		const added = {
			type: "custom" as const,
			name: "audit",
			description: "Audit the report.",
			input_schema: { type: "object" },
		}
		await view.updateAgent({ tools: [...exactAgent.tools, added] })
		await click(await view.findByRole("button", { name: "Apply my edits to v3" }, routeRenderWait))
		const tools = [...ordered, added]
		expect(codec.parseAgentDefinition((await sourceIn(view)).value)).toMatchObject({
			name,
			system: "My new prompt.",
			tools,
		})
		await submit(view.container.querySelector("form"))
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.posts()).toEqual([
			{
				version: 3,
				name,
				system: "My new prompt.",
				mcp_servers: exactAgent.mcp_servers,
				tools,
			},
		])
	})
	it.each([
		["invalid", "Agent version must be a positive integer.", []],
		["0", "Agent version must be a positive integer.", []],
		["99", "Agent revision not found.", [`${agentApiPath}?version=99`]],
	])("shows a route error for requested revision %s", async (version, message, requests) => {
		const view = await openRoute(`${agentPath}?version=${version}`)
		await view.findByText(message, undefined, routeRenderWait)
		expect(view.queryByText("current-model")).toBeNull()
		expect(view.agentRequests()).toEqual(requests)
	})
})
