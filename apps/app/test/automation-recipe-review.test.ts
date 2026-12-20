// @vitest-environment happy-dom
import { waitFor, within } from "@testing-library/dom"
import { BrowserHost } from "effect/ui/html"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { NewAutomation } from "../src/pages/NewAutomation.ts"
import { button, click, mountView, stubApi, type } from "./native-dom.ts"

const emptyPage = { data: [], next_page: null }
const agent = {
	id: "agent_1",
	name: "Reporter",
	version: 2,
	archived_at: null,
	model: { id: "model" },
	mcp_servers: [],
	skills: [],
	subagents: null,
	tools: [],
}
const environment = { id: "env_1", name: "Cloud", version: 1, archived_at: null }
const reply = (pathname: string | undefined) => {
	switch (pathname) {
		case "/v1/agents":
			return { ...emptyPage, data: [agent] }
		case "/v1/agents/agent_1":
			return agent
		case "/v1/environments":
			return { ...emptyPage, data: [environment] }
		case "/v1/environments/env_1":
			return environment
		default:
			return emptyPage
	}
}

afterEach(() => {
	vi.unstubAllGlobals()
})

const reviewRecipe = async (name: string, inputs: Readonly<Record<string, string>> = {}) => {
	stubApi(({ path }) =>
		path.split("?")[0] === "/auth/session"
			? { status: 204, headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-owner-scope" }, body: null }
			: { body: reply(path.split("?")[0]) },
	)
	const page = await mountView("/automations/new?mode=recipes", (container) =>
		BrowserHost.mountEffect(NewAutomation, { mode: "recipes" }, container),
	)
	await waitFor(() => button(page.container, `Choose ${name}`))
	await click(button(page.container, `Choose ${name}`))
	for (const [label, value] of Object.entries(inputs)) {
		await type(
			within(page.container).getByRole<HTMLInputElement>("textbox", { name: label }),
			value,
		)
	}
	await click(button(page.container, "Use recipe"))
	await waitFor(() => button(page.container, "Create automation"))
	return page
}

it("leaves the agent, environment and default prompt out of a recipe with no agent step", async () => {
	const page = await reviewRecipe("Follow up on an idle Session")
	try {
		const screen = within(page.container)
		expect(screen.queryByRole("combobox", { name: "Agent" })).toBeNull()
		expect(screen.queryByRole("combobox", { name: "Environment" })).toBeNull()
		expect(screen.queryByRole("textbox", { name: "Default prompt" })).toBeNull()
		expect(
			screen.getByText("This workflow has no agent step, so it needs no agent or environment."),
		).toBeTruthy()
	} finally {
		await page.unmount()
	}
})

it("keeps the agent, environment and default prompt for a recipe with an agent step", async () => {
	const page = await reviewRecipe("Draft until it passes", {
		"Agent ID": "agent_1",
		"Environment ID": "env_1",
	})
	try {
		const screen = within(page.container)
		expect(screen.getByRole("combobox", { name: "Agent" })).toBeTruthy()
		expect(screen.getByRole("combobox", { name: "Environment" })).toBeTruthy()
		expect(screen.getByRole("textbox", { name: "Default prompt" })).toBeTruthy()
	} finally {
		await page.unmount()
	}
})
