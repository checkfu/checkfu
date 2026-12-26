// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { expect, it, onTestFinished, vi } from "vitest"
import "../src/pages/NewSession.ts"
import "../src/pages/SessionResourceSetup.ts"
import "../src/pages/WorkspaceResources.ts"
import "../src/pages/WorkspaceSavedFiles.ts"
import { button, choose, click, mountRoute, settle, stubApi, submit } from "./native-dom.ts"

const rules = vi.hoisted(() => Promise.withResolvers<void>())
vi.mock("../src/pages/workspace-rules.ts", async (original) => {
	await rules.promise
	return original()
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

let starts = 0
const serve = () =>
	stubApi(({ method, path }) => {
		const { pathname } = new URL(path, "https://dashboard.test")
		if (pathname === "/auth/session") {
			return { status: 204, body: null }
		}
		if (method === "POST") {
			starts += 1
			return starts === 1
				? { status: 503, body: { error: { type: "api_error", message: "Unavailable." } } }
				: { status: 201, body: { id: "sesn_1", type: "session", status: "running" } }
		}
		switch (pathname) {
			case "/v1/agents/agent_1":
				return { body: agent }
			case "/v1/environments/env_1":
				return { body: environment }
			case "/v1/files/file_1":
				return { body: { type: "file", id: "file_1", filename: "input.bin" } }
			case "/v1/files":
				return {
					body: page([
						{
							type: "file",
							id: "file_1",
							filename: "input.bin",
							mime_type: "application/octet-stream",
							size_bytes: 4,
							size: 4,
							origin: { type: "upload" },
							created_at: agent.created_at,
						},
					]),
				}
			case "/v1/agents":
				return { body: page([agent]) }
			case "/v1/environments":
				return { body: page([environment]) }
			default:
				return { body: page([]) }
		}
	})

it("does not repeat a failed start for a File attached before its rules have loaded", async () => {
	onTestFinished(() => {
		vi.unstubAllGlobals()
		history.replaceState(null, "", "/")
	})
	const sent = serve()
	const started = () => sent.filter(({ method }) => method === "POST")
	const view = await mountRoute("/sessions/new?agent=agent_1&environment=env_1")
	const start = () => button(view.container, "Start session")
	await waitFor(() => expect(start().disabled).toBe(false))
	await submit(view.container.querySelector("form"))
	await waitFor(() => expect(started()).toHaveLength(1))
	await waitFor(() => expect(start().disabled).toBe(false))

	await click(button(view.container, "Choose a saved File"))
	const files = await waitFor(() => {
		const select = view.container.querySelector<HTMLSelectElement>("#workspace-saved-file")
		expect(select?.querySelector('option[value="file_1"]')).not.toBeNull()
		return select
	})
	await choose(files, "file_1")
	await click(button(view.container, "Use file"))
	await view.findByRole("button", { name: "Remove file", hidden: true })
	await settle()
	expect(start().disabled).toBe(true)
	await submit(view.container.querySelector("form"))
	expect(started()).toHaveLength(1)

	rules.resolve()
	await waitFor(() => expect(start().disabled).toBe(false))
	await submit(view.container.querySelector("form"))
	await waitFor(() => expect(started()).toHaveLength(2))
	const [first, second] = started()
	expect(first?.body).not.toHaveProperty("resources")
	expect(second?.body).toMatchObject({ resources: [{ type: "file", file_id: "file_1" }] })
	expect(second?.headers.get("idempotency-key")).not.toBe(first?.headers.get("idempotency-key"))
})
