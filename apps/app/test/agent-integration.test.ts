// @vitest-environment happy-dom
import type { JsonEnvironment } from "@checkfu/sdk/client"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { BrowserHost } from "effect/ui/html"
import { Effect } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { AgentExamples } from "../src/pages/AgentExamples.ts"
import { choose, click, mountView, stubApi, type } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it("uses the chosen Environment and hides all snippets for an over-limit task", async () => {
	const date = "2026-11-29T00:00:00Z"
	const first: JsonEnvironment = {
		id: "env_first",
		type: "environment",
		metadata: {},
		runner_key: null,
		version: 1,
		name: "Shared workspace",
		description: null,
		config: {
			type: "cloud",
			networking: { type: "unrestricted" },
		},
		created_at: date,
		updated_at: date,
		archived_at: null,
	}
	const second = { ...first, id: "env_second" }
	stubApi(({ path }) => {
		if (path === "/auth/deployment") {
			return { body: { api_url: "https://api.example.test" } }
		}
		if (path.startsWith("/v1/environments")) {
			return { body: { data: [first, second], next_page: null } }
		}
		throw new Error(`Unexpected request ${path}`)
	})
	const view = await mountView("/", (container) =>
		BrowserHost.mountEffect(
			AgentExamples,
			Effect.succeed({ id: "agent_fixture", version: 2 }),
			container,
		),
	)
	try {
		const environment = await view.findByRole<HTMLSelectElement>("combobox", {
			name: "Example environment",
		})
		for (const expected of [first, second]) {
			const option = await view.findByRole<HTMLOptionElement>("option", {
				name: expected.name + " · " + expected.id,
			})
			await choose(environment, option.value)
			expect(view.container.querySelector("pre code")?.textContent).toContain(expected.id)
		}
		const capped = "a".repeat(MAX_MESSAGE_TEXT_LENGTH - 2) + "📎"
		const task = view.container.querySelector("textarea")
		await type(task, capped)
		expect(view.getByRole("button", { name: "Copy TypeScript example" })).toBeDefined()
		await type(task, capped + "a")
		expect(task?.value).toBe(capped + "a")
		expect(view.getByRole("alert").textContent).toBe("Enter up to 16,384 UTF-16 code units.")
		expect(view.queryByRole("button", { name: "Copy TypeScript example" })).toBeNull()
		expect(view.container.querySelector("pre code")).toBeNull()
		await type(task, "Review the reports.")
		expect(view.container.querySelector("pre code")?.textContent).toContain(second.id)
	} finally {
		await view.unmount()
	}
})

it("leaves the Environment out of every snippet when the workspace has none", async () => {
	stubApi(({ path }) => {
		if (path === "/auth/deployment") {
			return { body: { api_url: "https://api.example.test" } }
		}
		if (path.startsWith("/v1/environments")) {
			return { body: { data: [], next_page: null } }
		}
		throw new Error(`Unexpected request ${path}`)
	})
	const view = await mountView("/", (container) =>
		BrowserHost.mountEffect(
			AgentExamples,
			Effect.succeed({ id: "agent_fixture", version: 2 }),
			container,
		),
	)
	try {
		expect(
			await view.findByText("Its sessions run in the workspace’s default environment."),
		).toBeDefined()
		for (const language of ["TypeScript", "HTTP", "CLI"]) {
			await click(view.getByRole("button", { name: language }))
			const code = view.container.querySelector("pre code")?.textContent
			expect(code).toContain("agent_fixture")
			expect(code).not.toMatch(/environment/iu)
		}
		expect(view.queryByRole("combobox")).toBeNull()
	} finally {
		await view.unmount()
	}
})
