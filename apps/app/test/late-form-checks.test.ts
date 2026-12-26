// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import "../src/pages/AgentConnectionEditor.ts"
import "../src/pages/AgentToolRows.ts"
import "../src/pages/AgentForm.ts"
import "../src/pages/NewAgent.ts"
import "../src/pages/NewSession.ts"
import "../src/pages/SessionResourceSetup.ts"
import "../src/pages/WorkspaceResources.ts"
import { button, click, mountRoute, settle, stubApi, submit, type } from "./native-dom.ts"

// The first load of each part waits for the test and then fails, the second fails, the third succeeds.
const late = vi.hoisted(() => {
	const part = () => {
		const first = Promise.withResolvers<void>()
		let loads = 0
		return {
			fail: () => first.reject(new TypeError("Failed to fetch dynamically imported module")),
			load: async () => {
				loads += 1
				await (loads < 3 ? first.promise : undefined)
			},
		}
	}
	return { rules: part(), duplicates: part() }
})
vi.mock("../src/pages/workspace-rules.ts", async (original) => {
	await late.rules.load()
	return original()
})
vi.mock("@checkfu/authoring/json-members", async (original) => {
	await late.duplicates.load()
	return original()
})
const FAILED = /Could not load a part of this form/

afterEach(() => {
	vi.unstubAllGlobals()
	history.replaceState(null, "", "/")
})

const agent = {
	type: "agent",
	id: "agent_1",
	version: 1,
	name: "Triage",
	model: { id: "claude-sonnet-5-5" },
	metadata: {},
	draft: null,
	system: null,
	description: null,
	mcp_servers: [],
	skills: [],
	subagents: null,
	tools: [],
	created_at: "2026-11-24T00:00:00.000Z",
	updated_at: "2026-11-24T00:00:00.000Z",
	archived_at: null,
}
const environment = {
	id: "env_1",
	type: "environment",
	name: "Default",
	archived_at: null,
	version: 1,
}
const page = (data: ReadonlyArray<unknown>) => ({ data, next_page: null, prev_page: null })

const serve = () =>
	stubApi(({ method, path }) => {
		const { pathname } = new URL(path, "https://dashboard.test")
		if (pathname === "/auth/session") {
			return { status: 204, body: null }
		}
		if (method === "POST") {
			return { status: 201, body: { id: "sesn_1", type: "session", status: "running" } }
		}
		switch (pathname) {
			case "/v1/agents/agent_1":
				return { body: agent }
			case "/v1/environments/env_1":
				return { body: environment }
			case "/v1/files/file_1":
				return { body: { type: "file", id: "file_1", filename: "input.bin" } }
			case "/v1/agents":
				return { body: page([agent]) }
			case "/v1/environments":
				return { body: page([environment]) }
			default:
				return { body: page([]) }
		}
	})

it("shows an attached File at once, and starts nothing until its rules have loaded on a retry", async () => {
	const sent = serve()
	const started = () => sent.filter(({ method }) => method === "POST")
	const view = await mountRoute("/sessions/new?agent=agent_1&environment=env_1&file=file_1")
	await view.findByRole("button", { name: "Remove file", hidden: true })
	await waitFor(() => expect(sent.some(({ path }) => path === "/v1/files/file_1")).toBe(true))
	const task = view.container.querySelector<HTMLTextAreaElement>("#session-task")
	await type(task, "Read the attached file.")
	await view.findByText("Checking Session setup…")
	await settle()
	expect(button(view.container, "Start session").disabled).toBe(true)
	await submit(view.container.querySelector("form"))
	expect(started()).toEqual([])

	late.rules.fail()
	await view.findByText(FAILED)
	expect(view.queryByText("Checking Session setup…")).toBeNull()
	expect(button(view.container, "Start session").disabled).toBe(true)
	expect(task?.isConnected).toBe(true)
	expect(task?.value).toBe("Read the attached file.")

	expect(view.queryByText(/reload the page/i)).toBeNull()
	await click(button(view.container, "Try again"))
	await view.findByText(/Copy what you need and reload the page/)
	expect(task?.value).toBe("Read the attached file.")

	await click(button(view.container, "Try again"))
	await waitFor(() => expect(button(view.container, "Start session").disabled).toBe(false))
	await submit(view.container.querySelector("form"))
	await waitFor(() =>
		expect(started()[0]?.body).toMatchObject({
			initial_events: [{ content: [{ type: "text", text: "Read the attached file." }] }],
			resources: [{ type: "file", file_id: "file_1" }],
		}),
	)
	expect(view.queryByText(FAILED)).toBeNull()
})

it("creates no agent with a custom tool until the check of its schema has loaded on a retry", async () => {
	const sent = serve()
	const view = await mountRoute("/agents/new?connection=unknown")
	const field = (selector: string) =>
		waitFor(() => {
			const found = view.container.querySelector<HTMLInputElement>(selector)
			expect(found).not.toBeNull()
			return found
		})
	await type(await field("#agent-name"), "Research assistant")
	await type(await field("#agent-model"), "claude-sonnet-5-5")
	await waitFor(() => expect(button(view.container, "Create agent").disabled).toBe(false))
	await click(button(view.container, "Add custom tool"))
	await type(await field("#agent-custom-tool-0-name"), "ping")
	await type(await field("#agent-custom-tool-0-description"), "Says pong.")
	await type(await field("#agent-custom-tool-0-schema"), '{"type":"object","type":"object"}')
	await view.findByText("Checking custom tools…")
	await settle()
	expect(view.queryByText(/Duplicate object member/)).toBeNull()
	expect(button(view.container, "Create agent").disabled).toBe(true)

	late.duplicates.fail()
	await view.findByText(FAILED)
	expect(view.queryByText("Checking custom tools…")).toBeNull()
	expect(button(view.container, "Create agent").disabled).toBe(true)
	expect((await field("#agent-name"))?.value).toBe("Research assistant")
	expect((await field("#agent-custom-tool-0-schema"))?.value).toBe(
		'{"type":"object","type":"object"}',
	)

	await click(button(view.container, "Try again"))
	await view.findByText(/Copy what you need and reload the page/)

	await click(button(view.container, "Try again"))
	await view.findByText(/Duplicate object member/)
	expect(button(view.container, "Create agent").disabled).toBe(true)
	await type(await field("#agent-custom-tool-0-schema"), '{"type":"object"}')
	await waitFor(() => expect(button(view.container, "Create agent").disabled).toBe(false))
	expect(sent.filter(({ method, path }) => method === "POST" && path === "/v1/agents")).toEqual([])
})
