// @vitest-environment happy-dom
import type { JsonAgent } from "@checkfu/sdk/client"
import { waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { click, mountRoute, stubApi } from "./native-dom.ts"
import type { Request } from "./native-dom.ts"

const AT = "2026-12-19T00:00:00.000Z"
const wait = { timeout: 5000 }

const agentAt = (version: number, system: string): JsonAgent => ({
	type: "agent",
	metadata: {},
	harness: "pi",
	id: "agent_1",
	version,
	name: "Reviewer",
	model: { id: "claude-sonnet-5-5" },
	system,
	description: null,
	mcp_servers: [],
	skills: [],
	subagents: null,
	tools: [],
	created_at: AT,
	updated_at: AT,
	archived_at: null,
})

afterEach(() => vi.unstubAllGlobals())

const serve = (
	rollback: (request: Request) => { readonly status: number; readonly body: unknown },
) => {
	let head = agentAt(2, "Review the change and its tests.")
	const versions = new Map([
		[1, agentAt(1, "Review the change.")],
		[2, head],
	])
	return stubApi((request) => {
		const [path = "", query = ""] = request.path.split("?")
		const version = new URLSearchParams(query).get("version")
		if (path === "/auth/session") {
			return {
				status: 204,
				body: null,
				headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-dashboard-scope" },
			}
		}
		if (path === "/v1/agents/agent_1/rollback" && request.method === "POST") {
			const reply = rollback(request)
			if (reply.status === 200) {
				head = agentAt(3, "Review the change.")
				versions.set(3, head)
			}
			return reply.status === 200 ? { body: head } : reply
		}
		if (path === "/v1/agents/agent_1/versions") {
			return {
				body: {
					data: [...versions.keys()]
						.sort((left, right) => right - left)
						.map((at) => ({ version: at, updated_at: AT })),
					next_page: null,
				},
			}
		}
		if (path === "/v1/agents/agent_1") {
			return { body: version === null ? head : versions.get(Number(version)) }
		}
		return { body: { data: [], next_page: null } }
	})
}

const history = async (view: Awaited<ReturnType<typeof mountRoute>>) =>
	within(await view.findByRole("region", { name: "Agent version history" }, wait))

it("restores an earlier version from the version history as the agent's new version (KIR-877)", async () => {
	const sent = serve(() => ({ status: 200, body: null }))
	const view = await mountRoute("/agents/agent_1?version=1&view=versions")
	const versions = await history(view)
	expect(versions.queryByRole("button", { name: "Restore version 2" })).toBeNull()
	await click(await versions.findByRole("button", { name: "Restore version 1" }, wait))
	await waitFor(() => expect(view.location().url).toBe("/agents/agent_1?view=versions"), wait)
	expect(
		sent
			.filter(
				({ method, path }) => method === "POST" && path.startsWith("/v1/agents/agent_1/rollback"),
			)
			.map(({ body }) => body),
	).toEqual([{ to_version: 1, version: 2 }])
	await (await history(view)).findByText("Version 3 (current)", undefined, wait)
})

it("says when the agent changed since the list was loaded and restores nothing (KIR-877)", async () => {
	serve(() => ({
		status: 409,
		body: {
			type: "error",
			error: { type: "conflict_error", message: "Agent version does not match." },
		},
	}))
	const view = await mountRoute("/agents/agent_1?version=1&view=versions")
	const versions = await history(view)
	await click(await versions.findByRole("button", { name: "Restore version 1" }, wait))
	await versions.findByText(/This agent changed since the list was loaded/u, undefined, wait)
	expect(view.location().url).toBe("/agents/agent_1?version=1&view=versions")
})
