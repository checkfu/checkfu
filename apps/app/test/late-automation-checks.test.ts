// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import type { JsonSession } from "@checkfu/sdk/client"
import { expect, it, onTestFinished, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import "../src/pages/AutomationContextEditor.ts"
import "../src/pages/AutomationForm.ts"
import "../src/pages/NewAutomation.ts"
import { button, click, mountRoute, settle, stubApi, submit, type } from "./native-dom.ts"

const firstLoad = vi.hoisted(() => Promise.withResolvers<void>())
let loads = 0
vi.mock("../src/pages/workspace-rules.ts", async (original) => {
	loads += 1
	await (loads < 3 ? firstLoad.promise : undefined)
	return original()
})

const at = "2026-12-19T00:00:00.000Z"
const agent = {
	type: "agent" as const,
	id: "agent_1",
	version: 2,
	name: "Developer",
	model: { id: "fixture" },
	system: null,
	description: null,
	tools: [],
	mcp_servers: [],
}
const file = {
	type: "file" as const,
	id: "sesrsc_1",
	file_id: "file_1",
	size: 4,
	sha256: "a".repeat(64),
	file_status: "available" as const,
	mount_path: "/mnt/session/uploads/input.bin",
	created_at: at,
	updated_at: at,
}
const session: JsonSession = {
	type: "session",
	id: "sess_source",
	title: "Morning report",
	status: "idle",
	turn: 1,
	agent,
	environment_id: "env_1",
	resources: [file],
	mcp_server_credentials: [],
	machine_credentials: [],
	vault_ids: [],
	metadata: {},
	usage: { input_tokens: 0, output_tokens: 0 },
	created_at: at,
	updated_at: at,
	archived_at: null,
}
const page = (data: ReadonlyArray<unknown>) => ({ data, next_page: null, prev_page: null })

const respond = (method: string, pathname: string) => {
	if (method === "POST") {
		return { status: 503, body: { error: { type: "api_error", message: "Unavailable." } } }
	}
	const stored = {
		...agent,
		metadata: {},
		draft: null,
		skills: [],
		subagents: null,
		created_at: at,
		updated_at: at,
		archived_at: null,
	}
	const environment = {
		id: "env_1",
		type: "environment",
		name: "Default",
		archived_at: null,
		version: 1,
	}
	switch (pathname) {
		case "/auth/session":
			return { status: 204, body: null, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-scope" } }
		case "/v1/sessions/sess_source":
			return { body: session }
		case "/v1/agents/agent_1":
			return { body: stored }
		case "/v1/environments/env_1":
			return { body: environment }
		case "/v1/files/file_1":
			return { body: { type: "file", id: "file_1", filename: "input.bin" } }
		case "/v1/agents":
			return { body: page([stored]) }
		case "/v1/environments":
			return { body: page([environment]) }
		default:
			return { body: page([]) }
	}
}

it("schedules a Session with a File only once the rules for it have loaded on a retry", async () => {
	onTestFinished(() => {
		vi.unstubAllGlobals()
		history.replaceState(null, "", "/")
	})
	const sent = stubApi(({ method, path }) =>
		respond(method, new URL(path, "https://dashboard.test").pathname),
	)
	const created = () =>
		sent.filter(({ method, path }) => method === "POST" && path === "/v1/automations")
	const view = await mountRoute("/automations/new?from_session=sess_source")
	const create = () => button(view.container, "Create automation")
	await view.findByText("Checking workspace access…")
	const name = view.getByRole<HTMLInputElement>("textbox", { name: "Name" })
	const task = view.container.querySelector("textarea")
	await type(name, "Weekly report")
	await type(task, "Read the attached file.")
	await settle()
	expect(create().disabled).toBe(true)
	await submit(view.container.querySelector("form"))
	expect(created()).toEqual([])

	firstLoad.reject(new TypeError("Failed to fetch dynamically imported module"))
	await view.findByText(/Could not load a part of this form/)
	expect(view.queryByText("Checking workspace access…")).toBeNull()
	expect(create().disabled).toBe(true)
	expect(name.value).toBe("Weekly report")
	expect(task?.value).toBe("Read the attached file.")

	await click(button(view.container, "Try again"))
	await view.findByText(/Copy what you need and reload the page/)
	expect(name.value).toBe("Weekly report")

	await click(button(view.container, "Try again"))
	await waitFor(() => expect(create().disabled).toBe(false))
	expect(view.queryByText(/Could not load a part of this form/)).toBeNull()
	await submit(view.container.querySelector("form"))
	await waitFor(() =>
		expect(created()[0]?.body).toMatchObject({
			name: "Weekly report",
			resources: [{ type: "file", file_id: "file_1" }],
		}),
	)
})
