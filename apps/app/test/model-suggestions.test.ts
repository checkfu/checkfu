// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import type { JsonAgent } from "@checkfu/sdk/client"
import { waitFor } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { starterDefinitions } from "../src/generated/AgentStarters.ts"
import { AgentForm } from "../src/pages/AgentForm.ts"
import { SessionResourceSetup } from "../src/pages/SessionResourceSetup.ts"
import { button, click, mountView, stubApi, type } from "./native-dom.ts"

const open = (model: string) => {
	const date = "2026-11-29T00:00:00Z"
	const current: JsonAgent = {
		type: "agent",
		metadata: {},
		draft: null,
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
		await waitFor(() => expect(sent.at(-1)?.path).toBe("/v1/models?search=lab%2Funlisted"))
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

const catalog = [
	{ type: "model", id: "lab/old", replaced_by: "lab/new" },
	{ type: "model", id: "lab/leaving", retires_on: "2027-03-01", replaced_by: "lab/new" },
	{ type: "model", id: "lab/new" },
	{ type: "model", id: "studio/report" },
	{ type: "model", id: "studio/short" },
	{ type: "model", id: "studio/long" },
]

it("starts a first agent with models that stay, in the order of the API", async () => {
	stubApi(({ path }) => ({
		body: { data: path.startsWith("/v1/models") ? catalog : [], next_page: null },
	}))
	const page = await mountView("/", (container) =>
		BrowserHost.mountEffect(
			SessionResourceSetup,
			Effect.succeed({ kind: "agent" as const, optional: false }),
			container,
		),
	)
	try {
		const list = await page.findByLabelText("Suggested models")
		expect([...list.querySelectorAll("button")].map((item) => item.textContent)).toEqual([
			"lab/new",
			"studio/report",
			"studio/short",
		])
	} finally {
		await page.unmount()
	}
})

it.each([
	["the model an active agent uses", ["lab/leaving", "studio/report"], "studio/report"],
	["the first model that stays when agents use none of them", ["lab/leaving"], "lab/new"],
])("fills a preset with %s", async (_, used, expected) => {
	const row = (id: string, archived_at: string | null) => ({
		id: `agent_${id}`,
		name: id,
		version: 1,
		model: { id },
		archived_at,
	})
	stubApi(({ path }) => ({
		body: {
			data: path.startsWith("/v1/models")
				? catalog
				: path.startsWith("/v1/agents")
					? [row("studio/long", "2026-11-29T00:00:00Z"), ...used.map((id) => row(id, null))]
					: [],
			next_page: null,
		},
	}))
	const page = await mountView("/", (container) =>
		BrowserHost.mountEffect(AgentForm, Effect.succeed({ current: null, create: true }), container),
	)
	try {
		await page.findByText("Choose a preset")
		await click(button(page.container, "Choose a preset"))
		const preset = await page.findByRole<HTMLButtonElement>("button", {
			name: starterDefinitions.plain.name,
		})
		await waitFor(() => expect(preset.disabled).toBe(false))
		await click(preset)
		await waitFor(() => expect(page.getByLabelText<HTMLInputElement>("Model").value).toBe(expected))
	} finally {
		await page.unmount()
	}
})
