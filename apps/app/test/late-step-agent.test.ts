// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { BrowserHost } from "effect/ui/html"
import { expect, it, onTestFinished, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { Automation } from "../src/pages/Automation.ts"
import "../src/pages/AutomationWorkflow.ts"
import { button, choose, click, mountView, settle, stubApi } from "./native-dom.ts"

const at = "2026-12-26T00:00:00.000Z"
const automation = {
	id: "auto_1",
	type: "automation",
	metadata: {},
	start: "greet",
	nodes: {
		greet: {
			type: "agent",
			agent: { type: "agent", id: "agent_greeter", version: 1 },
			environment_id: "env_1",
			prompt: "Say hello.",
			then: { done: null, needs_action: null, error: null },
		},
	},
	name: "Morning report",
	description: null,
	agent: null,
	environment_id: null,
	initial_events: [],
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
	created_at: at,
	updated_at: at,
	archived_at: null,
} satisfies JsonAutomation

const agent = (id: string, name: string, version: number) => ({
	type: "agent",
	id,
	name,
	version,
	model: { id: "fixture" },
	system: null,
	description: null,
	tools: [],
	mcp_servers: [],
	metadata: {},
	draft: null,
	skills: [],
	subagents: null,
	created_at: at,
	updated_at: at,
	archived_at: null,
})
const refused = {
	status: 404,
	body: { error: { type: "not_found_error", message: "Not now." } },
}

it.each([
	["an older version", { body: agent("agent_helper", "Helper", 1) }],
	["a refusal", refused],
])("keeps the save held when %s answers an earlier choice of the same Agent", async (_, late) => {
	onTestFinished(() => {
		vi.unstubAllGlobals()
	})
	type Answer = Awaited<ReturnType<Parameters<typeof stubApi>[0]>>
	const first = Promise.withResolvers<Answer>()
	const second = Promise.withResolvers<Answer>()
	const lookups = [first.promise, second.promise]
	const sent = stubApi(({ method, path }) => {
		const { pathname, searchParams } = new URL(path, "https://dashboard.test")
		switch (pathname) {
			case "/auth/session":
				return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-scope" } }
			case "/v1/automations/auto_1":
				return method === "POST" ? refused : { body: automation }
			case "/v1/agents":
				return {
					body: {
						data: [agent("agent_greeter", "Greeter", 1), agent("agent_helper", "Helper", 2)],
						next_page: null,
					},
				}
			case "/v1/agents/agent_greeter":
				return { body: agent("agent_greeter", "Greeter", 1) }
			case "/v1/agents/agent_helper": {
				const version = searchParams.get("version")
				return version === null
					? (lookups.shift() ?? refused)
					: { body: agent("agent_helper", "Helper", Number(version)) }
			}
			case "/v1/agents/agent_helper/experiment":
				return { body: { state: "none" } }
			case "/v1/environments/env_1":
				return { body: { id: "env_1", type: "environment", name: "Desk", archived_at: null } }
			default:
				return { body: { data: [], next_page: null } }
		}
	})
	const view = await mountView("/automations/auto_1", (container) =>
		BrowserHost.mountEffect(Automation, { id: "auto_1" }, container),
	)
	await click(await view.findByRole("button", { name: "Edit workflow" }))
	const agents = () => view.container.querySelector<HTMLSelectElement>("#workspace-agent")
	await waitFor(() => expect(agents()?.textContent).toContain("Helper"))
	const save = () => button(view.container, "Save workflow")

	await choose(agents(), "agent_helper")
	await choose(agents(), "agent_greeter")
	expect(save().disabled).toBe(false)
	await choose(agents(), "agent_helper")
	first.resolve(late)
	await settle()
	expect(view.queryByText("Checking the chosen Agent…")).not.toBeNull()
	expect(view.queryByText("The chosen Agent could not be read.")).toBeNull()
	expect(save().disabled).toBe(true)

	second.resolve({ body: agent("agent_helper", "Helper", 2) })
	await waitFor(() => expect(save().disabled).toBe(false))
	await click(save())
	await waitFor(() =>
		expect(sent.find(({ method }) => method === "POST")?.body).toMatchObject({
			nodes: { greet: { agent: { type: "agent", id: "agent_helper", version: 2 } } },
		}),
	)
})
