// @vitest-environment happy-dom
import { duplicateJsonMember } from "@checkfu/authoring/json-members"
import * as codec from "@checkfu/authoring/document"
import { connectors } from "@checkfu/integrations/connectors"
import { SESSION_AUTOMATION_MCP_SERVER } from "@checkfu/sdk/AgentInput"
import type { JsonAgent, JsonAutomation, JsonSession } from "@checkfu/sdk/client"
import type { FetchResult } from "@checkfu/sdk/fetch"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { waitFor, within } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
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
	draft: null,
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

const open = async (initial = agent) => {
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
					problemsOf(draft, duplicateJsonMember),
					(next) => Changed.Draft({ draft: next }),
					{ accounts: {}, choose: () => Changed.Draft({ draft }) },
					{ visible: false, toggle: Changed.Draft({ draft }), service: undefined },
				),
			),
	})
	const mounted = await mountView("/", (container) =>
		BrowserHost.mountEffect(Form, Effect.succeed({}), container),
	)
	await waitFor(() => expect(names(mounted.container)).toHaveLength(1), { timeout: 5000 })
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

it.each([true, false])(
	"retains caller tokens set to %s only for the saved URL",
	async (send_caller_token) => {
		const saved = {
			type: "url",
			name: "git",
			url: "https://git.example.com/mcp",
			send_caller_token,
		} as const
		const form = await open({ ...agent, mcp_servers: [saved] })
		try {
			const server = () => bodyOf(form.held.draft).mcp_servers?.[0]
			await type(names(form.container)[0] ?? null, "issues")
			expect(server()).toEqual({ ...saved, name: "issues" })
			const url = within(form.container).getByLabelText<HTMLInputElement>("URL")
			await type(url, "https://other.example.com/mcp")
			expect(server()).not.toHaveProperty("send_caller_token")
			await type(url, saved.url)
			expect(server()).toEqual({ ...saved, name: "issues" })
		} finally {
			await form.unmount()
		}
	},
)

it("changes visibility without changing prefix rules, exceptions or tool retries", async () => {
	const configs = [
		{ name: "get", match: "prefix", permission_policy: { type: "always_ask" } },
		{ name: "get_status", match: "exclude" },
		{ name: "get", enabled: true, idempotent: false },
	] as const
	const form = await open({
		...agent,
		tools: [
			{
				type: "mcp_toolset",
				mcp_server_name: "git",
				default_config: { idempotent: true },
				configs: [...configs],
			},
		],
	})
	try {
		expect(within(form.container).getByText(/Tools starting with get/u)).toBeDefined()
		expect(problemsOf(form.held.draft, duplicateJsonMember).servers.size).toBe(0)
		await choose(
			within(form.container).getByRole<HTMLSelectElement>("combobox", { name: "Available tools" }),
			"selected",
		)
		expect(bodyOf(form.held.draft).tools).toEqual([
			{
				type: "mcp_toolset",
				mcp_server_name: "git",
				default_config: { enabled: false, idempotent: true },
				configs,
			},
		])
	} finally {
		await form.unmount()
	}
})

it("enables Session follow-ups with the reserved MCP connector and default approval", async () => {
	const form = await open()
	try {
		expect(bodyOf(form.held.draft).mcp_servers).toEqual(agent.mcp_servers)
		await click(button(form.container, "Add server"))
		await waitFor(() => expect(names(form.container)).toHaveLength(2))
		const field = within(form.container).getByRole<HTMLSelectElement>("combobox", {
			name: "Connector",
		})
		await choose(field, SESSION_AUTOMATION_MCP_SERVER.name)
		expect(bodyOf(form.held.draft).mcp_servers).toEqual([
			...agent.mcp_servers,
			{ type: "url", ...SESSION_AUTOMATION_MCP_SERVER },
		])
		expect(permissions(form.container)).toEqual(["always_allow", ""])
		await waitFor(() =>
			expect(within(form.container).getByText(/needs no Vault credential/u)).toBeDefined(),
		)
	} finally {
		await form.unmount()
	}
})

it("shows a server's problem at the field that has it", async () => {
	const form = await open()
	const errorOf = (label: string) => {
		const field = within(form.container).getAllByLabelText<HTMLInputElement>(label).at(-1)
		return form.container.querySelector(`[id="${field?.id}-error"]`)?.textContent
	}
	try {
		await click(button(form.container, "Add server"))
		await waitFor(() => expect(names(form.container)).toHaveLength(2))
		await waitFor(() => expect(errorOf("Name")).toContain("letters, digits"))
		await type(
			within(form.container).getAllByLabelText<HTMLInputElement>("Name").at(-1) ?? null,
			"tracker",
		)
		await waitFor(() => expect(errorOf("URL")).toBe("Give the server's URL."))
		expect(errorOf("Name")).toBeUndefined()
	} finally {
		await form.unmount()
	}
})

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

it("gives a new tool's name the focus only while the button that added it still has it", async () => {
	stubApi(({ path }) =>
		new URL(path, "https://dashboard.test").pathname === "/auth/session"
			? dashboardSession
			: { body: { data: [], next_page: null } },
	)
	const view = await mountRoute("/agents/new")
	await view.findByRole("textbox", { name: "Name" })
	const field = (id: string) => view.container.querySelector<HTMLElement>(`#${id}`)
	const frames: Array<FrameRequestCallback> = []
	const add = async () => {
		const button = view.getByRole("button", { name: "Add custom tool" })
		button.focus()
		await click(button)
	}
	await add()
	await waitFor(() => expect(document.activeElement?.id).toBe("agent-custom-tool-0-name"))

	const spy = vi
		.spyOn(document.defaultView ?? window, "requestAnimationFrame")
		.mockImplementation((frame) => frames.push(frame))
	onTestFinished(() => spy.mockRestore())
	await add()
	await waitFor(() => expect(field("agent-custom-tool-1-name")).not.toBeNull())
	field("agent-name")?.focus()
	expect(frames.length).toBeGreaterThan(0)
	for (const frame of frames.splice(0)) {
		frame(performance.now())
	}
	expect(document.activeElement?.id).toBe("agent-name")
	spy.mockRestore()
	await click(view.getByRole("button", { name: "Discard draft" }))
	await waitFor(() => expect(field("agent-custom-tool-0-name")).toBeNull())
})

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

type WorkspaceModels = Readonly<
	Record<
		"default_model" | "default_fast_model",
		{ readonly id: string; readonly provider_credential_id?: string } | null
	>
>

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
	/** Read once for the current agent, and not again for each step between its versions. */
	const experimentPath = `${agentApiPath}/experiment`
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
	const automation: JsonAutomation = {
		id: "auto_1",
		type: "automation",
		metadata: {},
		start: "agent",
		nodes: { agent: { type: "agent" } },
		name: "Morning report",
		description: null,
		agent: { id: revision.id, version: revision.version },
		environment_id: "env_1",
		initial_events: [
			{ type: "user.message", content: [{ type: "text", text: "Write the report." }] },
		],
		schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
		status: "active",
		pause_reason: null,
		resources: [],
		vault_ids: [],
		mcp_server_credentials: [],
		machine_credentials: [],
		custom_tools: "refuse" as const,
		approvals: "refuse" as const,
		run_count: 0,
		revision: 1,
		upcoming_runs_at: [],
		last_run_at: null,
		created_at: AT,
		updated_at: AT,
		archived_at: null,
	}

	const openRoute = async (
		initialPath: string,
		initialAgent = head,
		history: ReadonlyArray<JsonAgent> = [revision],
		beforeRevisionRead?: (version: string) => Promise<void>,
		keys: ReadonlyArray<object> = [],
		workspace?: WorkspaceModels,
		model?: FetchResult<"models.retrieve">,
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
				case "/v1/provider_credentials":
					return { body: { data: keys, next_page: null } }
				case "/v1/workspaces/ws_default":
					return workspace === undefined
						? { status: 403, body: { error: { type: "permission_error", message: "Refused." } } }
						: { body: workspace }
				case "/v1/sessions":
					return { body: { data: [session], next_page: null } }
				case `/v1/sessions/${session.id}`:
					return { body: session }
				case `/v1/sessions/${session.id}/events`:
				case `/v1/automations/${automation.id}/runs`:
					return { body: { data: [], next_page: null } }
				case `/v1/automations/${automation.id}`:
					return { body: automation }
				case experimentPath:
					return {
						status: 404,
						body: { error: { type: "not_found_error", message: "No matching experiment." } },
					}
				case `${agentApiPath}/profiles`:
					return { body: { data: [{ name: "stable", version: 1, generation: 1 }] } }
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
										? "An active automation uses this agent."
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
					const saved = [current, ...history].find(({ version }) => pinned === String(version))
					if (saved !== undefined) {
						return { body: saved }
					}
					return {
						status: 404,
						body: { error: { type: "not_found_error", message: "Agent revision not found." } },
					}
				}
				default: {
					const [, asked] = url.pathname.split("/v1/models/")
					if (asked === undefined) {
						throw new Error(`Unexpected request ${path}`)
					}
					return model === undefined || decodeURIComponent(asked) !== model.id
						? {
								status: 404,
								body: { error: { type: "not_found_error", message: "Model not found." } },
							}
						: { body: model }
				}
			}
		})
		const view = await mountRoute(initialPath)
		return {
			...view,
			followLink: click,
			current: () => current,
			requests: () => sent,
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
		await view.findByText(
			"All tools · Asks first. On a catalog server, tools marked read-only run without asking.",
			undefined,
			routeRenderWait,
		)
	})

	it("lists the built-in tools with their policy and overrides, and a browser toolset", async () => {
		const asking = await openRoute(agentPath, {
			...agent,
			mcp_servers: [],
			tools: [
				{
					type: "agent_toolset",
					default_config: { permission_policy: { type: "always_ask" } },
					configs: [
						{ name: "bash", enabled: false },
						{ name: "read", permission_policy: { type: "always_allow" } },
						{ name: "web_search", enabled: true },
					],
				},
				{ type: "browser_toolset" },
			],
		})
		await asking.findByText("Built-in tools", undefined, routeRenderWait)
		expect(asking.container.textContent).not.toContain("No tools configured.")
		expect(asking.container.textContent).toContain(
			"Ask before each call · bash off · read runs without asking · web_search on",
		)
		expect(asking.container.textContent).toContain("Browser tools")
		expect(asking.container.textContent).toContain("Run without asking (default)")
	})

	it("names the key an agent is pinned to, and says when it was revoked", async () => {
		const saved = {
			id: `pcrd_${"a".repeat(32)}`,
			provider: "openai",
			source: "curated",
			display_name: "Team",
		}
		const pinned = { ...agent, model: { id: "gpt-5.4", provider_credential_id: saved.id } }
		const view = await openRoute(agentPath, pinned, [], undefined, [saved])
		await view.findByText("Team · OpenAI", undefined, routeRenderWait)
		await view.unmount()
		const revoked = await openRoute(agentPath, pinned)
		await revoked.findByText(
			"Revoked. Choose another key to run this agent.",
			undefined,
			routeRenderWait,
		)
	})

	it("names the model an agent on a workspace's model runs on now", async () => {
		const follows = { ...agent, model: { id: "workspace-default" } }
		const models = { default_model: { id: "gpt-5.4" }, default_fast_model: { id: "gpt-5.4-mini" } }
		const runtime = async (view: Awaited<ReturnType<typeof openRoute>>, text: string) => {
			await waitFor(
				() => expect(view.getByLabelText("Runtime").textContent).toContain(text),
				routeRenderWait,
			)
			await view.unmount()
		}
		const open = (shown: JsonAgent, workspace?: WorkspaceModels) =>
			openRoute(agentPath, shown, [], undefined, [], workspace)
		const linked = await open(follows, models)
		const change = await linked.findByRole(
			"link",
			{ name: "Change default models" },
			routeRenderWait,
		)
		expect(change.getAttribute("href")).toBe("/models#workspace-default-models")
		await runtime(linked, "New sessions run ongpt-5.4")
		await runtime(
			await open({ ...agent, model: { id: "workspace-fast" } }, models),
			"New sessions run ongpt-5.4-mini",
		)
		await runtime(await open(follows, { ...models, default_model: null }), "Not set.")
		await runtime(await open(follows), "Could not read the workspace.")
		const own = await openRoute(agentPath)
		await own.findByLabelText("Runtime", undefined, routeRenderWait)
		expect(own.container.textContent).not.toContain("New sessions run on")
	})

	it("says when the default model an agent follows has a revoked key", async () => {
		const follows = { ...agent, model: { id: "workspace-default" } }
		const models = {
			default_model: { id: "gpt-5.4", provider_credential_id: `pcrd_${"b".repeat(32)}` },
			default_fast_model: null,
		}
		const view = await openRoute(agentPath, follows, [], undefined, [], models)
		await view.findByText(
			"The credential saved for this model was revoked. Choose another one.",
			undefined,
			routeRenderWait,
		)
	})

	it("gives no warning for a default model that the model list does not have", async () => {
		const follows = { ...agent, model: { id: "workspace-default" } }
		const id = "openrouter/qwen/qwen3-coder"
		const view = await openRoute(agentPath, follows, [], undefined, [], {
			default_model: { id },
			default_fast_model: null,
		})
		await view.findByText(id, undefined, routeRenderWait)
		await waitFor(() =>
			expect(view.requests().some(({ path }) => path.startsWith("/v1/models/"))).toBe(true),
		)
		await settle()
		expect(view.queryByRole("alert")).toBeNull()
	})

	it("says when an agent's model retires and what to use instead, and nothing for a model without a day", async () => {
		const openWith = (model: FetchResult<"models.retrieve">) =>
			openRoute(
				agentPath,
				{ ...agent, model: { id: model.id } },
				[],
				undefined,
				[],
				undefined,
				model,
			)
		const day = (iso: string) =>
			new Date(iso).toLocaleDateString(undefined, { timeZone: "UTC", dateStyle: "long" })
		const dated = {
			type: "model" as const,
			id: "gpt-5.4",
			usable: true,
			unusable_reason: null,
			retires_on: "2027-03-14",
			replaced_by: "gpt-6",
		}

		const retiring = await openWith(dated)
		await retiring.findByText(
			`Retires on ${day("2027-03-14")}. Use gpt-6 instead.`,
			undefined,
			routeRenderWait,
		)
		await retiring.unmount()

		const gone = await openWith({ ...dated, usable: false, unusable_reason: "model_retired" })
		await gone.findByText(
			`Retired on ${day("2027-03-14")}. No session can run on it. Use gpt-6 instead.`,
			undefined,
			routeRenderWait,
		)
		await gone.unmount()

		const routed = await openWith({
			...dated,
			id: "cloudflare-ai-gateway/gpt-5.4",
			usable: false,
			unusable_reason: "model_retired",
		})
		await routed.findByText(
			/New agents cannot use it\. Use gpt-6 instead\./u,
			undefined,
			routeRenderWait,
		)
		await routed.unmount()

		const follows = { ...agent, model: { id: "workspace-default" } }
		const models = { default_model: { id: dated.id }, default_fast_model: null }
		const behind = await openRoute(agentPath, follows, [], undefined, [], models, dated)
		await behind.findByText(
			`Retires on ${day("2027-03-14")}. Use gpt-6 instead.`,
			undefined,
			routeRenderWait,
		)
		await behind.unmount()

		const kept = await openWith({ type: "model", id: "gpt-6", usable: true, unusable_reason: null })
		await kept.findByText("gpt-6", undefined, routeRenderWait)
		expect(kept.container.textContent).not.toMatch(/retire[sd] on/iu)
	})

	it("says built-in tools are on with their defaults for an agent with no tools entry", async () => {
		const bare = await openRoute(agentPath, { ...agent, mcp_servers: [], tools: [] })
		await bare.findByText("Built-in tools", undefined, routeRenderWait)
		expect(bare.container.textContent).not.toContain("No tools configured.")
		expect(bare.container.textContent).toContain("On, with their defaults")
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
		await view.findByText("An active automation uses this agent.", undefined, routeRenderWait)
		expect(view.archives()).toEqual([
			`${agentApiPath}/archive?version=2`,
			`${agentApiPath}/archive?version=3`,
		])
		expect(new URL(view.location().url, "https://dashboard.test").pathname).toBe(agentPath)
	})

	it.each([
		{ path: "/sessions", name: `${revision.name} v${revision.version}` },
		{ path: `/sessions/${session.id}`, name: `${revision.name} v${revision.version}` },
		{ path: `/automations/${automation.id}`, name: revision.name },
	])("opens the pinned revision from $path", async ({ path, name }) => {
		const fromAutomation = path.startsWith("/automations/")
		const view = await openRoute(path, fromAutomation ? { ...head, name: "Current triage" } : head)
		const link = await view.findByRole("link", { name }, routeRenderWait)
		const pinnedRead = `${agentApiPath}?version=1`
		expect(link.getAttribute("href")).toBe(`${agentPath}?version=1`)
		if (fromAutomation) {
			await waitFor(() =>
				expect(view.agentRequests()).toEqual(expect.arrayContaining([agentApiPath, pinnedRead])),
			)
		}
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
			experimentPath,
			`${agentApiPath}?version=1`,
			agentApiPath,
		])
	})

	it("shows spending and execution changes even when the primary model and prompt match", async () => {
		const before = { ...head, default_model_spend_limit_micro_usd: 1_000_000 }
		const latest: JsonAgent = {
			...before,
			version: 3,
			default_model_spend_limit_micro_usd: 7_000_001,
			model: { ...head.model, fallbacks: [{ id: "alternate-a" }, { id: "alternate-b" }] },
			turn_timeout_seconds: 300,
			stream_idle_timeout_seconds: 90,
			requires_action_timeout_seconds: 600,
			max_identical_tool_calls: 4,
			max_tool_calls_per_turn: 20,
			handoff_tools: ["transfer"],
			memory_stores: [{ type: "default", access: "read_only" }],
			git_identity: { name: "Bot", email: "bot@example.test" },
		}
		const view = await openRoute(agentPath + "?compare=2", latest, [before, revision])
		const table = within(
			await view.findByRole("table", { name: "Agent version comparison" }, routeRenderWait),
		)
		const spend = table.getByRole("rowheader", { name: "Model spend limit" }).closest("tr")
		expect(spend?.textContent).toContain("$1.00")
		expect(spend?.textContent).toContain("$7.000001")
		for (const label of [
			"Backup models",
			"Turn timeout",
			"Stream idle timeout",
			"Action timeout",
			"Identical tool call limit",
			"Tool calls per turn",
			"Handoff tools",
			"Memory stores",
			"Git author",
		]) {
			expect(table.getByRole("rowheader", { name: label })).toBeDefined()
		}
		expect(table.getByText("alternate-a, alternate-b")).toBeDefined()
		expect(table.queryByRole("rowheader", { name: "Model" })).toBeNull()
	})
	it("compares the current version with an older one on the live agent, which keeps Edit and Archive", async () => {
		const latest = { ...head, version: 3, system: "Latest instructions" }
		const view = await openRoute(agentPath, latest, [head, revision])
		await click(await view.findByRole("button", { name: "Version history" }, routeRenderWait))
		await view.findByRole("link", { name: "Version 2" }, routeRenderWait)
		await choose(view.getByLabelText<HTMLSelectElement>("Compare version 3 with"), "2")
		await waitFor(() => expect(view.location().url).toBe(`${agentPath}?compare=2`))
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.getByRole("button", { name: "Archive" })).toBeDefined()
		expect(view.queryByText("Read-only revision")).toBeNull()
	})

	it("shows what this deployment cannot give the agent's sessions", async () => {
		const message =
			"This deployment gives sessions no browser, so the browser tools this definition asks for are not available."
		const view = await openRoute(agentPath, {
			...head,
			warnings: [{ type: "browser_disabled", message }],
		})
		expect(await view.findByText(message, undefined, routeRenderWait)).toBeDefined()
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
			expect(view.agentRequests()).toEqual([agentApiPath, experimentPath])
		} finally {
			vi.useRealTimers()
		}
		await click(history)
		const previous = await view.findByRole("link", { name: "Version 2" }, routeRenderWait)
		expect(previous.getAttribute("href")).toBe(`${agentPath}?version=2&view=versions`)
		const latestSaved = view.getByRole("link", { name: "Version 3 (current)" })
		expect(latestSaved.getAttribute("href")).toBe(`${agentPath}?view=versions`)
		expect(latestSaved.getAttribute("aria-current")).toBe("page")
		await view.findByText("stable", undefined, routeRenderWait)
		expect(view.agentRequests()).toEqual([
			agentApiPath,
			experimentPath,
			`${agentApiPath}/profiles`,
			`${agentApiPath}/versions?limit=10`,
		])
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
		expect(
			view
				.agentRequests()
				.filter((path) => !path.includes("/versions?") && path !== `${agentApiPath}/profiles`),
		).toEqual([
			agentApiPath,
			experimentPath,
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
		await click(await view.findByRole("button", { name: "YAML" }, routeRenderWait))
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

	it("writes the reordered backup list after switching from YAML to the form", async () => {
		const saved = {
			...exactAgent,
			model: { id: exactAgent.model.id, fallbacks: [{ id: "first" }, { id: "second" }] },
		}
		const view = await openRoute(agentPath, saved)
		await click(await view.findByRole("button", { name: "Edit" }, routeRenderWait))
		const source = await sourceIn(view)
		const definition = codec.parseAgentDefinition(source.value)
		expect(definition.model).toEqual(saved.model)
		const model = { id: saved.model.id, fallbacks: [...saved.model.fallbacks].reverse() }
		await type(source, codec.agentDefinitionYaml({ ...definition, model }))
		await click(view.getByRole("button", { name: "Form" }))
		await view.findByText(/second, first/, undefined, routeRenderWait)
		await submit(view.container.querySelector("form"))
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.posts()).toEqual([{ version: saved.version, model }])
	})
	it("explicitly clears the saved backups before switching to a workspace model", async () => {
		const saved = {
			...exactAgent,
			model: { id: exactAgent.model.id, fallbacks: [{ id: "second" }] },
		}
		const view = await openRoute(agentPath, saved)
		await click(await view.findByRole("button", { name: "Edit" }, routeRenderWait))
		await click(await view.findByRole("button", { name: "Remove backup models" }, routeRenderWait))
		await type(view.container.querySelector("#agent-model"), "workspace-default")
		await submit(view.container.querySelector("form"))
		await view.findByRole("button", { name: "Edit" }, routeRenderWait)
		expect(view.posts()).toEqual([
			{ version: saved.version, model: { id: "workspace-default", fallbacks: [] } },
		])
	})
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
