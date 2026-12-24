// @vitest-environment happy-dom
import type { JsonAgent } from "@checkfu/sdk/client"
import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { AgentForm } from "../src/pages/AgentForm.ts"
import { SessionAgentSettings } from "../src/pages/SessionAgentSettings.ts"
import { emptySessionOverrides } from "../src/session-agent-settings.ts"
import { choose, mountView, stubApi, submit } from "./native-dom.ts"

const AT = "2026-12-11T00:00:00Z"

const agent: JsonAgent = {
	type: "agent",
	metadata: {},
	draft: null,
	id: "agent_1",
	name: "Researcher",
	version: 1,
	model: { id: "claude-sonnet-4-6" },
	system: null,
	description: null,
	mcp_servers: [],
	skills: [],
	subagents: null,
	tools: [],
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

afterEach(() => vi.unstubAllGlobals())

describe("reasoning effort", () => {
	it("lets AgentForm edit and save reasoning effort", async () => {
		const sent = stubApi(({ method, path }) => {
			if (method === "GET" && path === "/auth/session") {
				return {
					status: 204,
					body: null,
					headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-dashboard-scope" },
				}
			}
			if (method === "POST" && path === "/v1/agents/agent_1") {
				return {
					body: {
						...agent,
						version: 2,
						model: { id: "claude-sonnet-4-6", effort: "high" },
					},
				}
			}
			return { body: { data: [], next_page: null } }
		})
		const page = await mountView("/agents/agent_1", (container) =>
			BrowserHost.mountEffect(AgentForm, Effect.succeed({ current: agent }), container),
		)
		try {
			const effort = await page.findByLabelText<HTMLSelectElement>("Reasoning effort")
			expect(effort.disabled).toBe(false)
			const options = [...effort.querySelectorAll("option")]
			expect(options.map((option) => option.value)).toEqual([
				"",
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
			])
			expect(options.every((option) => !option.disabled)).toBe(true)
			expect(page.container.textContent).toContain(
				"Higher effort can take longer. Models use the nearest supported level.",
			)
			await choose(effort, "high")
			expect(effort.value).toBe("high")
			await waitFor(() =>
				expect(page.getByRole("button", { name: "Save new version" })).toHaveProperty(
					"disabled",
					false,
				),
			)
			await submit(page.container.querySelector("form"))
			await waitFor(() =>
				expect(
					sent
						.filter(({ method, path }) => method === "POST" && path === "/v1/agents/agent_1")
						.map(({ body }) => body),
				).toEqual([
					{
						version: 1,
						model: { id: "claude-sonnet-4-6", effort: "high" },
					},
				]),
			)
		} finally {
			await page.unmount()
		}
	})

	it("renders and emits reasoning effort overrides in SessionAgentSettings", async () => {
		stubApi(() => ({ body: { data: [], next_page: null } }))
		const emitted: Array<{ readonly effort?: string | null }> = []
		const page = await mountView("/sessions/new", (container) =>
			BrowserHost.mountEffect(
				SessionAgentSettings,
				Effect.succeed({
					defaultModel: "claude-sonnet-4-6",
					draft: emptySessionOverrides,
					usesSavedCredential: false,
					instructionsError: null,
				}),
				container,
				{
					onEmit: (event) => {
						if (event._tag === "Changed") {
							emitted.push(event.changes)
						}
					},
				},
			),
		)
		try {
			const effort = await page.findByLabelText<HTMLSelectElement>("Reasoning effort")
			expect(effort.disabled).toBe(false)
			await choose(effort, "medium")
			expect(emitted).toContainEqual({ effort: "medium" })
		} finally {
			await page.unmount()
		}
	})
})
