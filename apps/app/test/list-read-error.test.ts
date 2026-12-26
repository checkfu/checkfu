// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { mountRoute, stubApi } from "./native-dom.ts"

afterEach(() => {
	vi.unstubAllGlobals()
	document.body.innerHTML = ""
})

it.each([
	["/integrations", "No incoming endpoints."],
	["/traces", /^No trace exporters\./u],
	["/evals", /^No eval sets yet\./u],
	["/runs", "No runs yet."],
	["/issues", "No issues yet."],
	["/automations/approvals", "No pending approvals."],
	["/automations/runs", "No workflow runs yet."],
	["/files", "No saved Files yet."],
	["/api-keys", "No active API keys."],
	["/budgets", /^No budgets\./u],
	["/models", "No model credentials yet."],
	["/vaults", "No active vaults."],
	["/sessions?title=none", /^No sessions match this title\./u],
])("shows only the error when %s cannot be read again", async (path, none) => {
	let failing = false
	stubApi(({ path: url }) =>
		failing && url.startsWith("/v1/")
			? {
					status: 500,
					body: { type: "error", error: { type: "api_error", message: "The list failed." } },
				}
			: { body: { data: [], next_page: null, prev_page: null } },
	)
	const page = await mountRoute(path)
	await page.findByText(none)
	await page.navigate("/usage")
	await waitFor(() => expect(page.queryByText(none)).toBeNull())
	failing = true
	await page.back()
	await waitFor(() =>
		expect(page.container.textContent).toMatch(
			/The list failed\.|[Cc]ould not (?:be loaded|load)/u,
		),
	)
	expect(page.queryByText(none)).toBeNull()
	await page.unmount()
})
