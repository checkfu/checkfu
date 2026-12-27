// @vitest-environment happy-dom
import { waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, onTestFinished, vi } from "vitest"
import {
	DASHBOARD_SCOPE_CHANGED,
	DASHBOARD_SCOPE_HEADER,
	OTHER_KEY,
	OTHER_KEY_STATUS,
} from "../session-scope.ts"
import { choose, click, mountRoute, settle, stubApi, type } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

type Page = Awaited<ReturnType<typeof mountRoute>>
const wait = { timeout: 10_000 }
/** The field with this label, or with this `#id` where a page has the label twice. */
const field = (page: Page, name: string) =>
	name.startsWith("#")
		? waitFor(() => {
				const found = page.container.querySelector<HTMLInputElement>(name)
				if (found === null) {
					throw new Error(`${name} is not shown.`)
				}
				return found
			}, wait)
		: page.findByLabelText<HTMLInputElement>(name, { selector: "input, textarea" }, wait)
const press = async (page: Page, name: string) =>
	click(await page.findByRole("button", { name }, wait))
const pick = async (page: Page, label: string, name: RegExp) => {
	const picker = await page.findByRole<HTMLSelectElement>("combobox", { name: label }, wait)
	const option = await within(picker).findByRole<HTMLOptionElement>("option", { name }, wait)
	await choose(picker, option.value)
}
const follow = (page: Page, path: string) =>
	page.container.querySelector<HTMLElement>(`nav[aria-label="Main"] a[href="${path}"]`)?.click()

const at = "2026-12-11T00:00:00.000Z"
const dated = { metadata: {}, created_at: at, updated_at: at, archived_at: null }
const agent = {
	...dated,
	id: "agent_1",
	type: "agent",
	draft: null,
	name: "Reporter",
	version: 1,
	model: { id: "model" },
	system: null,
	description: null,
	mcp_servers: [],
	skills: [],
	subagents: null,
	tools: [],
}
const session = {
	...dated,
	id: "sesn_1",
	type: "session",
	title: "Weekly report",
	status: "idle",
	turn: 1,
	agent: {
		type: "agent",
		id: "agent_1",
		version: 1,
		name: "Reporter",
		model: { id: "model" },
		system: null,
		description: null,
		mcp_servers: [],
		tools: [],
	},
	environment_id: "env_1",
	mcp_server_credentials: [],
	machine_credentials: [],
	resources: [],
	usage: { input_tokens: 1, output_tokens: 1 },
}
const environment = {
	...dated,
	id: "env_1",
	type: "environment",
	runner_key: null,
	version: 1,
	name: "Cloud",
	description: null,
	config: { type: "cloud", networking: { type: "unrestricted" } },
}
const automation = {
	...dated,
	id: "auto_1",
	type: "automation",
	name: "Morning report",
	description: null,
	agent: { id: "agent_1", version: 1 },
	environment_id: "env_1",
	initial_events: [
		{ type: "user.message", content: [{ type: "text", text: "Write the report." }] },
	],
	schedule: null,
	status: "active",
	pause_reason: null,
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse",
	approvals: "refuse",
	run_count: 0,
	revision: 1,
	upcoming_runs_at: [],
	last_run_at: null,
}
const workflow = {
	...automation,
	id: "auto_2",
	start: "done",
	nodes: { done: { type: "end", result: "Inventory confirmed" } },
}
const store = { ...dated, id: "mstore_1", type: "memory_store", name: "Notes", description: "" }
const memory = {
	id: "mem_1",
	type: "memory",
	memory_store_id: "mstore_1",
	path: "/note.md",
	content: "Old text",
	version: 1,
	content_sha256: "a".repeat(64),
	content_size_bytes: 8,
	created_at: at,
	updated_at: at,
}
const workspace = { default_model: null, default_fast_model: null }
const reads = new Map<string, object | Promise<unknown>>([
	["/v1/agents/agent_1", agent],
	["/v1/environments/env_1", environment],
	["/v1/sessions/sesn_1", session],
	["/v1/automations/auto_1", automation],
	["/v1/automations/auto_2", workflow],
	["/v1/memory_stores/mstore_1", store],
	["/v1/memory_stores/mstore_1/memories/mem_1", memory],
	["/v1/workspaces/ws_default", workspace],
	["/v1/agents", { data: [agent], next_page: null }],
	["/v1/environments", { data: [environment], next_page: null }],
	["/v1/memory_stores", { data: [store], next_page: null }],
])

interface Form {
	readonly form: string
	readonly path: string
	readonly save: string
	readonly fill: (page: Page) => Promise<void>
	/** A field and the text a failed save leaves in it. */
	readonly kept: readonly [label: string, text: string]
	readonly saved: object
}

const forms: readonly [Form, ...ReadonlyArray<Form>] = [
	{
		form: "new skill",
		path: "/artifacts/new-skill",
		save: "Create skill",
		fill: async (page) => {
			await type(await field(page, "Skill name"), "weekly-report")
			await type(await field(page, "Description"), "Writes the report.")
			await type(await field(page, "Instructions"), "Write it.")
		},
		kept: ["Skill name", "weekly-report"],
		saved: { id: "art_1", version: 1 },
	},
	{
		form: "new environment",
		path: "/environments/new",
		save: "Create environment",
		fill: async (page) => type(await field(page, "Name"), "Reports"),
		kept: ["Name", "Reports"],
		saved: { ...environment, name: "Reports" },
	},
	{
		form: "environment edit",
		path: "/environments/env_1",
		save: "Save changes",
		fill: async (page) => {
			await press(page, "Edit")
			await type(await field(page, "Name"), "Reports")
		},
		kept: ["Name", "Reports"],
		saved: { ...environment, name: "Reports", version: 2 },
	},
	{
		form: "new session",
		path: "/sessions/new?agent=agent_1&environment=env_1",
		save: "Start session",
		fill: async (page) => type(await field(page, "Task"), "Write the report."),
		kept: ["Task", "Write the report."],
		saved: { id: "sess_1" },
	},
	{
		form: "new agent",
		path: "/agents/new?server=https%3A%2F%2Fmcp.example.com%2Fmcp",
		save: "Create agent",
		fill: async (page) => {
			await type(await field(page, "#agent-name"), "Researcher")
			await type(await field(page, "#agent-model"), "openai/gpt-6")
		},
		kept: ["#agent-name", "Researcher"],
		saved: { ...agent, id: "agent_2", name: "Researcher" },
	},
	{
		form: "agent edit",
		path: "/agents/agent_1",
		save: "Save new version",
		fill: async (page) => {
			await press(page, "Edit")
			await type(await field(page, "#agent-name"), "Researcher")
		},
		kept: ["#agent-name", "Researcher"],
		saved: { ...agent, name: "Researcher", version: 2 },
	},
	{
		form: "session reply",
		path: "/sessions/sesn_1",
		save: "Send",
		fill: async (page) => type(await field(page, "Message"), "Add a summary."),
		kept: ["Message", "Add a summary."],
		saved: {},
	},
	{
		form: "new automation",
		path: "/automations/new",
		save: "Create automation",
		fill: async (page) => {
			await pick(page, "Agent", /Reporter/u)
			await pick(page, "Environment", /Cloud/u)
			await type(await field(page, "Message"), "Go.")
			await type(await field(page, "Name"), "Evening report")
		},
		kept: ["Name", "Evening report"],
		saved: { ...automation, name: "Evening report" },
	},
	{
		form: "automation edit",
		path: "/automations/auto_1",
		save: "Save",
		fill: async (page) => {
			await press(page, "Edit")
			await type(await field(page, "Name"), "Evening report")
		},
		kept: ["Name", "Evening report"],
		saved: { ...automation, name: "Evening report", revision: 2 },
	},
	{
		form: "workflow edit",
		path: "/automations/auto_2",
		save: "Save workflow",
		fill: async (page) => {
			await press(page, "Edit workflow")
			await type(await field(page, "Starting message"), "Count the tables.")
		},
		kept: ["Starting message", "Count the tables."],
		saved: {
			...workflow,
			revision: 2,
			initial_events: [
				{ type: "user.message", content: [{ type: "text", text: "Count the tables." }] },
			],
		},
	},
	{
		form: "new memory",
		path: "/memory-stores/mstore_1",
		save: "Add memory",
		fill: async (page) => {
			await type(await field(page, "Path"), "/plan.md")
			await type(await field(page, "Content"), "The plan")
		},
		kept: ["Content", "The plan"],
		saved: memory,
	},
	{
		form: "memory edit",
		path: "/memory-stores/mstore_1/memories/mem_1",
		save: "Save",
		fill: async (page) => type(await field(page, "Content"), "New text"),
		kept: ["Content", "New text"],
		saved: { ...memory, content: "New text", version: 2 },
	},
	{
		form: "default model",
		path: "/models",
		save: "Save",
		fill: async (page) => type(await field(page, "Default model"), "openai/gpt-6"),
		kept: ["Default model", "openai/gpt-6"],
		saved: { ...workspace, default_model: { id: "openai/gpt-6", provider_credential_id: null } },
	},
]

type Answer = "saved" | "failed" | "signed out" | "not found" | "other key"

/** Opens a form after the Agents page, with every write waiting for `answer`. */
class QuietEventSource extends EventTarget {
	readyState = 1
	close(): void {}
}

const open = async ({ path: start, saved }: Pick<Form, "path" | "saved">) => {
	vi.stubGlobal("EventSource", QuietEventSource)
	const answer = Promise.withResolvers<Answer>()
	let signedOut = false
	const sent = stubApi(async ({ path, method }) => {
		const { pathname } = new URL(path, "https://dashboard.test")
		if (pathname === "/auth/session") {
			return signedOut
				? { status: 401, body: {} }
				: { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "scope" } }
		}
		if (method !== "GET") {
			const outcome = await answer.promise
			if (outcome === "saved") {
				return { status: 200, body: saved }
			}
			if (outcome === "other key") {
				return {
					status: OTHER_KEY_STATUS,
					body: { error: { type: DASHBOARD_SCOPE_CHANGED, message: OTHER_KEY } },
				}
			}
			if (outcome === "not found") {
				return { status: 404, body: { error: { type: "not_found_error", message: "Not saved." } } }
			}
			signedOut = outcome === "signed out"
			return signedOut
				? { status: 401, body: { error: { type: "authentication_error", message: "Sign in." } } }
				: { status: 400, body: { error: { type: "invalid_request_error", message: "Not saved." } } }
		}
		return { body: (await reads.get(pathname)) ?? { data: [], next_page: null } }
	})
	const page = await mountRoute("/agents")
	await page.navigate(start)
	return {
		page,
		answer: answer.resolve,
		writes: () => sent.filter(({ method }) => method !== "GET").length,
	}
}

const savePressed = async (page: Page, name: string, writes: () => number) => {
	const ready = await waitFor(() => {
		const found = page
			.getAllByRole<HTMLButtonElement>("button", { name })
			.find(({ disabled }) => !disabled)
		if (found === undefined) {
			throw new Error(`${name} is off.`)
		}
		return found
	}, wait)
	await click(ready)
	await waitFor(() => expect(writes()).toBe(1))
}

const cases = forms.flatMap((form) => [
	{ ...form, leave: "link", outcome: "saved" } as const,
	{ ...form, leave: "back", outcome: "saved" } as const,
	{ ...form, leave: "link", outcome: "failed" } as const,
	{ ...form, leave: "back", outcome: "failed" } as const,
	{ ...form, leave: "link", outcome: "signed out" } as const,
])

it.each(cases)(
	"$form: left by $leave during a save that ends $outcome",
	async ({ path: start, save, fill, kept, leave, outcome, saved }) => {
		const { page, answer, writes } = await open({ path: start, saved })
		await fill(page)
		await savePressed(page, save, writes)
		if (leave === "back") {
			// The router lives in memory here. In a browser the address is back at the form by now.
			window.history.replaceState(null, "", start)
			await page.back()
		} else {
			follow(page, "/agents")
		}
		await page.findByText("Leave without saving?", undefined, wait)
		expect(page.location().url).toBe(start)

		answer(outcome)
		if (outcome === "saved") {
			await page.findByRole("heading", { level: 1, name: "Agents" }, wait)
			expect(page.location().url).toBe("/agents")
			expect(page.queryByText("Leave without saving?")).toBeNull()
			return
		}
		const discard = page.getByRole<HTMLButtonElement>("button", { name: "Discard and leave" })
		await waitFor(() => expect(discard.disabled).toBe(false), wait)
		if (outcome === "failed") {
			await page.findByText("Not saved.", undefined, wait)
			expect(await field(page, kept[0])).toHaveProperty("value", kept[1])
		}
		page.getByText("Leave without saving?")
		expect(page.location().url).toBe(start)
		await click(discard)
		await waitFor(() => expect(page.location().url).not.toBe(start), wait)
	},
	40_000,
)

it("asks for the other form's draft when only one of two is saved", async () => {
	const { page, answer, writes } = await open({
		path: "/models",
		saved: { ...workspace, default_model: { id: "openai/gpt-6", provider_credential_id: null } },
	})
	await type(await field(page, "Default model"), "openai/gpt-6")
	await type(await field(page, "Fast model"), "openai/gpt-6-mini")
	await savePressed(page, "Save", writes)
	follow(page, "/agents")
	const discard = await page.findByRole<HTMLButtonElement>(
		"button",
		{ name: "Discard and leave" },
		wait,
	)
	expect(discard.disabled).toBe(true)

	answer("saved")
	await page.findByText("Saved.", undefined, wait)
	await waitFor(() => expect(discard.disabled).toBe(false), wait)
	page.getByText("Leave without saving?")
	expect(page.location().url).toBe("/models")
	expect(await field(page, "Fast model")).toHaveProperty("value", "openai/gpt-6-mini")
	await click(discard)
	await page.findByRole("heading", { level: 1, name: "Agents" }, wait)
})

it("stays with the error when a save with nothing unsaved fails, and asks nothing", async () => {
	const start = "/sessions/new?agent=agent_1&environment=env_1"
	const { page, answer, writes } = await open({ path: start, saved: { id: "sess_1" } })
	await savePressed(page, "Start session", writes)
	follow(page, "/agents")
	await page.findByText("Leave without saving?", undefined, wait)
	answer("not found")
	await page.findByText("Not saved.", undefined, wait)
	await waitFor(() => expect(page.queryByText("Leave without saving?")).toBeNull(), wait)
	expect(page.location().url).toBe(start)
})

it.each([
	{ form: "environment edit", read: "/v1/environments/env_1", reopen: "Edit" },
	{ form: "memory edit", read: "/v1/memory_stores/mstore_1/memories/mem_1" },
	{ form: "agent edit", read: "/v1/agents/agent_1", reopen: "Edit" },
	// The answer to these saves lacks a part of the read, so the page leaves once it has read again.
	{ form: "automation edit", read: "/v1/automations/auto_1", reopen: "Edit", rereads: true },
	{ form: "workflow edit", read: "/v1/automations/auto_2", reopen: "Edit workflow", rereads: true },
])(
	"shows the saved version on coming back at once after: $form",
	async ({ form, read, reopen, rereads }) => {
		const edit = forms.find((entry) => entry.form === form)
		if (edit === undefined) {
			throw new Error(`${form} is not a form.`)
		}
		const { page, answer, writes } = await open(edit)
		const before = reads.get(read) ?? {}
		onTestFinished(() => {
			reads.set(read, before)
		})
		await edit.fill(page)
		await savePressed(page, edit.save, writes)
		follow(page, "/agents")
		await page.findByText("Leave without saving?", undefined, wait)
		reads.set(
			read,
			new Promise((resolve) => {
				if (rereads === true) {
					setTimeout(() => resolve(edit.saved), 1000)
				}
			}),
		)
		answer("saved")
		await waitFor(() => expect(page.location().url).toBe("/agents"), wait)
		await page.navigate(edit.path)
		if (reopen !== undefined) {
			await press(page, reopen)
		}
		expect(await field(page, edit.kept[0])).toHaveProperty("value", edit.kept[1])
		expect(writes()).toBe(1)
	},
)

it.each([
	["Content", "The plan"],
	["Path", "/plan.md"],
])("never resumes an earlier destination after archiving with unsaved %s", async (label, draft) => {
	const { page, answer, writes } = await open({
		path: "/memory-stores/mstore_1",
		saved: { ...store, archived_at: at },
	})
	await type(await field(page, label), draft)
	await press(page, "Archive")
	await press(page, "Archive store")
	await waitFor(() => expect(writes()).toBe(1))
	follow(page, "/agents")
	await page.findByText("Leave without saving?", undefined, wait)
	reads.set("/v1/memory_stores/mstore_1", { ...store, archived_at: at })
	onTestFinished(() => {
		reads.set("/v1/memory_stores/mstore_1", store)
	})
	answer("saved")
	if (label === "Content") {
		await page.findByText("Unsaved memory", undefined, wait)
		page.getByText("Leave without saving?")
		await press(page, "Keep editing")
		expect(await field(page, "Content")).toHaveProperty("value", draft)
	}
	await waitFor(() => expect(page.queryByText("Leave without saving?")).toBeNull(), wait)
	expect(page.location().url).toBe("/memory-stores/mstore_1")

	await page.navigate("/automations/auto_2")
	if (label === "Content") {
		await press(page, "Discard and leave")
	}
	await press(page, "Edit workflow")
	await press(page, "Save workflow")
	await page.findByRole("button", { name: "Edit workflow" }, wait)
	await settle()
	expect(page.location().url).toBe("/automations/auto_2")
})

it("closes a saved edit when the person only moved within its page", async () => {
	const start = "/automations/auto_1"
	const { page, answer, writes } = await open({ path: start, saved: automation })
	await press(page, "Edit")
	await type(await field(page, "Name"), "Evening report")
	await savePressed(page, "Save", writes)
	await page.navigate(`${start}?runs=failed`)
	await page.findByText("Leave without saving?", undefined, wait)
	answer("saved")
	await page.findByRole("button", { name: "Edit" }, wait)
	expect(page.location().url).toBe(`${start}?runs=failed`)
})

it("still guards an edit discarded for a move within its page", async () => {
	const start = "/automations/auto_1"
	const { page } = await open({ path: start, saved: automation })
	await press(page, "Edit")
	await type(await field(page, "Name"), "Evening report")
	await page.navigate(`${start}?runs=failed`)
	await press(page, "Discard and leave")
	await waitFor(() => expect(page.location().url).toBe(`${start}?runs=failed`), wait)
	await settle()
	follow(page, "/agents")
	await waitFor(
		() =>
			expect(
				page.queryByText("Leave without saving?") !== null || page.location().url === "/agents",
			).toBe(true),
		wait,
	)
	expect(page.location().url).toBe(`${start}?runs=failed`)
})

it("goes to the last place the person chose during a save", async () => {
	const [form] = forms
	const { page, answer, writes } = await open(form)
	await form.fill(page)
	await savePressed(page, form.save, writes)
	follow(page, "/agents")
	await page.findByText("Leave without saving?", undefined, wait)
	follow(page, "/environments")
	await settle()
	answer("saved")
	await page.findByRole("heading", { level: 1, name: "Environments" }, wait)
	expect(page.location().url).toBe("/environments")
})

it("opens what was saved when the person chose to keep editing", async () => {
	const [form] = forms
	const { page, answer, writes } = await open(form)
	await form.fill(page)
	await savePressed(page, form.save, writes)
	follow(page, "/agents")
	await press(page, "Keep editing")
	answer("saved")
	await waitFor(() => expect(page.location().url).toMatch(/^\/artifacts\/art_1/u), wait)
})

const reply = { path: "/sessions/sesn_1", saved: {} }

it("asks for the text written after a reply was sent", async () => {
	const { page, answer, writes } = await open(reply)
	const message = await field(page, "Message")
	await type(message, "Add a summary.")
	await savePressed(page, "Send", writes)
	await type(message, "And a chart.")
	follow(page, "/agents")
	await page.findByText("Leave without saving?", undefined, wait)
	answer("saved")
	const discard = page.getByRole<HTMLButtonElement>("button", { name: "Discard and leave" })
	await waitFor(() => expect(discard.disabled).toBe(false), wait)
	await settle()
	page.getByText("Leave without saving?")
	expect(page.location().url).toBe(reply.path)
	expect(message.value).toBe("And a chart.")
	expect(writes()).toBe(1)
})

it("stays with a reply refused because the tab was opened with another key", async () => {
	const { page, answer, writes } = await open(reply)
	const message = await field(page, "Message")
	await type(message, "Add a summary.")
	await savePressed(page, "Send", writes)
	follow(page, "/agents")
	await page.findByText("Leave without saving?", undefined, wait)
	answer("other key")
	await page.findByText(OTHER_KEY, undefined, wait)
	await settle()
	page.getByText("Leave without saving?")
	expect(page.location().url).toBe(reply.path)
	expect(message.value).toBe("Add a summary.")
	expect(writes()).toBe(1)
})

it("still guards a reply discarded for a move within its page", async () => {
	const { page } = await open(reply)
	const message = await field(page, "Message")
	await type(message, "Add a summary.")
	await page.navigate(`${reply.path}?details=events`)
	await press(page, "Discard and leave")
	await waitFor(() => expect(page.location().url).toBe(`${reply.path}?details=events`), wait)
	await settle()
	follow(page, "/agents")
	await page.findByText("Leave without saving?", undefined, wait)
	expect(page.location().url).toBe(`${reply.path}?details=events`)
	expect(message.value).toBe("Add a summary.")
})
