// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import type { JsonAgent } from "@checkfu/sdk/client"
import { waitFor } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { AgentForm } from "../src/pages/AgentForm.ts"
import { button, click, mountView, stubApi, type } from "./native-dom.ts"

const open = (model: string) => {
	const date = "2026-11-29T00:00:00Z"
	const current: JsonAgent = {
		type: "agent",
		metadata: {},
		draft: null,
		harness: "pi",
		id: "agent_fixture",
		name: "Reports",
		version: 2,
		model: { id: model },
		system: null,
		description: null,
		mcp_servers: [],
		skills: [],
		subagents: null,
		tools: [],
		created_at: date,
		updated_at: date,
		archived_at: null,
	}
	return mountView("/", (container) =>
		BrowserHost.mountEffect(AgentForm, Effect.succeed({ current }), container),
	)
}

afterEach(() => vi.unstubAllGlobals())

it("preserves manual entry and offers more authenticated model suggestions", async () => {
	const sent = stubApi(({ path }) => {
		const { pathname, searchParams } = new URL(path, "http://dashboard.test")
		if (pathname !== "/v1/models") {
			return { body: { data: [], next_page: null } }
		}
		const key = searchParams.get("search")
		if (key === "lab/unlisted") {
			return { body: { data: [], next_page: null } }
		}
		const second = searchParams.get("page") === "more"
		return {
			body: {
				data: [{ type: "model", id: second ? "studio/report" : "lab/report" }],
				next_page: second ? null : "more",
			},
		}
	})
	const page = await open("")
	try {
		const input = await page.findByLabelText<HTMLInputElement>("Model")
		expect(sent.filter(({ path }) => path.startsWith("/v1/models"))).toHaveLength(0)
		input.focus()
		await waitFor(() =>
			expect(page.container.querySelector('option[value="lab/report"]')).not.toBeNull(),
		)
		await click(button(page.container, "Load more models"))
		await waitFor(() =>
			expect(page.container.querySelector('option[value="studio/report"]')).not.toBeNull(),
		)
		await type(input, "lab/unlisted")
		await waitFor(() =>
			expect(sent.at(-1)?.path).toBe("/v1/models?harness=pi&search=lab%2Funlisted"),
		)
		expect(input.value).toBe("lab/unlisted")
		expect(page.container.querySelector("#agent-model-suggestions option")).toBeNull()
	} finally {
		await page.unmount()
	}
})

it("keeps the saved model editable if suggestions fail", async () => {
	stubApi(() => ({ status: 503, body: { error: { message: "Unavailable." } } }))
	const page = await open("fixture/old-model")
	try {
		const input = await page.findByLabelText<HTMLInputElement>("Model")
		input.focus()
		await waitFor(() =>
			expect(page.container.textContent).toContain("Could not load model suggestions."),
		)
		expect(input.value).toBe("fixture/old-model")
		await type(input, "fixture/new-model")
		expect(input.value).toBe("fixture/new-model")
	} finally {
		await page.unmount()
	}
})
