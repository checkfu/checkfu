// @vitest-environment happy-dom
import type { JsonEnvironment } from "@checkfu/sdk/client"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render } from "@testing-library/react"
import { expect, it } from "vitest"
import { AgentIntegration } from "../src/pages/agent-integration.tsx"
import { environmentChoices } from "../src/queries.ts"
import { type } from "./dom.tsx"

it("uses the chosen Environment and hides all snippets for an over-limit task", async () => {
	const date = "2026-11-29T00:00:00Z"
	const first: JsonEnvironment = {
		id: "env_first",
		type: "environment",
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
	const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
	queryClient.setQueryData(environmentChoices.queryKey, {
		pages: [{ data: [first, second], next_page: null }],
		pageParams: [undefined],
	})
	queryClient.setQueryData(["deployment", "api-url"], "https://api.example.test")
	const view = render(
		<QueryClientProvider client={queryClient}>
			<AgentIntegration
				agent={{
					type: "agent",
					harness: "pi",
					id: "agent_fixture",
					name: "Reports",
					version: 2,
					model: { id: "fixture-model" },
					system: null,
					description: null,
					mcp_servers: [],
					tools: [],
					created_at: date,
					updated_at: date,
					archived_at: null,
				}}
			/>
		</QueryClientProvider>,
	)
	try {
		const environment = view.getByRole("combobox", { name: "Example environment" })
		for (const expected of [first, second]) {
			const option = view.getByRole("option", { name: expected.name + " · " + expected.id })
			fireEvent.change(environment, { target: { value: option.getAttribute("value") } })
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
		view.unmount()
		queryClient.clear()
	}
})
