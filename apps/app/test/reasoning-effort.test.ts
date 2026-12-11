// @vitest-environment happy-dom
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { JsonAgent } from "@checkfu/sdk/client"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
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

const agentWithHarness = (harness: AgentHarness): JsonAgent => ({
	type: "agent",
	metadata: {},
	harness,
	id: `agent_${harness}`,
	name: `Agent ${harness}`,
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
})

afterEach(() => vi.unstubAllGlobals())

describe("reasoning effort parity across harnesses", () => {
	it.each(["antigravity", "claude-code", "codex"] as const)(
		"lets AgentForm edit and save reasoning effort for %s",
		async (harness) => {
			const sent = stubApi(({ method, path }) => {
				if (method === "GET" && path === "/auth/session") {
					return {
						status: 204,
						body: null,
						headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-dashboard-scope" },
					}
				}
				if (method === "POST" && path === `/v1/agents/agent_${harness}`) {
					return {
						body: {
							...agentWithHarness(harness),
							version: 2,
							model: { id: "claude-sonnet-4-6", effort: "high" },
						},
					}
				}
				return { body: { data: [], next_page: null } }
			})
			const page = await mountView(`/agents/agent_${harness}`, (container) =>
				BrowserHost.mountEffect(
					AgentForm,
					Effect.succeed({ current: agentWithHarness(harness) }),
					container,
				),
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
					"Higher effort may take longer. The model uses the closest level it supports.",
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
							.filter(
								({ method, path }) => method === "POST" && path === `/v1/agents/agent_${harness}`,
							)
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
		},
	)

	it("keeps reasoning effort enabled across every AGENT_HARNESSES entry in AgentForm", async () => {
		stubApi(() => ({ body: { data: [], next_page: null } }))
		const page = await mountView("/agents/new", (container) =>
			BrowserHost.mountEffect(AgentForm, Effect.succeed({ current: null }), container),
		)
		try {
			const harnessSelect = await page.findByLabelText<HTMLSelectElement>("Harness")
			for (const harness of AGENT_HARNESSES) {
				await choose(harnessSelect, harness)
				const effort = await page.findByLabelText<HTMLSelectElement>("Reasoning effort")
				const options = [...effort.querySelectorAll("option")]
				expect(options.length).toBeGreaterThan(1)
				expect(options.every((option) => !option.disabled)).toBe(true)
			}
		} finally {
			await page.unmount()
		}
	})

	it.each(AGENT_HARNESSES)(
		"renders and emits reasoning effort overrides in SessionAgentSettings for %s",
		async (harness) => {
			stubApi(() => ({ body: { data: [], next_page: null } }))
			const emitted: Array<{ readonly effort?: string | null }> = []
			const page = await mountView("/sessions/new", (container) =>
				BrowserHost.mountEffect(
					SessionAgentSettings,
					Effect.succeed({
						harness,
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
		},
	)

	it("hides reasoning effort overrides in SessionAgentSettings for an unavailable harness", async () => {
		stubApi(() => ({ body: { data: [], next_page: null } }))
		const page = await mountView("/sessions/new", (container) =>
			BrowserHost.mountEffect(
				SessionAgentSettings,
				Effect.succeed({
					harness: "",
					defaultModel: "claude-sonnet-4-6",
					draft: emptySessionOverrides,
					usesSavedCredential: false,
					instructionsError: null,
				}),
				container,
			),
		)
		try {
			expect(page.queryByLabelText("Reasoning effort")).toBeNull()
		} finally {
			await page.unmount()
		}
	})
})
