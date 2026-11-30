// @vitest-environment happy-dom
import { act, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { SessionUsage } from "../src/pages/session-usage.tsx"
import { refreshSessionSnapshot } from "../src/queries.ts"
import { button, click, mount, stubApi } from "./dom.tsx"

const session = { id: "sess_usage", status: "idle" as const, archived_at: null }
const at = "2026-11-28T00:00:00Z"
const empty = {
	type: "session_usage",
	scope: "recorded_requests",
	session_id: session.id,
	requests_started: 0,
	requests_settled: 0,
	unpriced_requests: 0,
	unreported_usage_requests: 0,
	known_cost_micro_usd: null,
	recorded_usage: { input_tokens: 0, output_tokens: 0 },
	recorded_since: null,
}
const priced = {
	type: "model_request_usage",
	id: "priced",
	session_id: session.id,
	sequence: 1,
	turn: 1,
	provider: "openai",
	model: "source-model",
	status: "settled",
	started_at: at,
	settled_at: at,
	pricing: {
		type: "catalog",
		currency: "USD",
		source: "saved-catalog",
		per_million_tokens: { input: 2, output: 8, cache_read: 0.5, cache_write: 2.5 },
		tiers: [],
		image_output_per_million_tokens: null,
		long_cache_write_input_multiplier: 2,
	},
	usage: { input_tokens: 10, output_tokens: 2 },
	cost: { type: "catalog_estimate", micro_usd: 36 },
}

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

it(
	"shows unavailable cost for a session with no recording and loads history only when opened",
	{ tags: ["acceptance", "model-usage-empty-display"] },
	async () => {
		const requests = stubApi(() => ({ body: empty }))
		const page = await mount(<SessionUsage session={session} />)
		try {
			await waitFor(() =>
				expect(page.container.textContent).toContain("No model requests have been recorded"),
			)
			expect(page.container.textContent).toContain("Cost unavailable")
			expect(page.container.textContent).not.toContain("$0")
			expect(requests.map((request) => request.path)).toHaveLength(1)
			expect(requests[0]!.path).toContain(`/sessions/${session.id}/usage`)
			expect(requests[0]!.path).not.toContain("/requests")
		} finally {
			page.unmount()
		}
	},
)

it(
	"keeps pending and unpriced requests visible beside a known subtotal, paginates, and preserves the subtotal on refresh failure",
	{ tags: ["acceptance", "model-usage-display"] },
	async () => {
		let failing = false
		const requests = stubApi(({ path }) => {
			if (failing) {
				return {
					status: 503,
					body: { error: { type: "api_error", message: "Usage refresh is unavailable." } },
				}
			}
			if (!path.includes("/requests")) {
				return {
					body: {
						...empty,
						requests_started: 3,
						requests_settled: 2,
						unpriced_requests: 1,
						unreported_usage_requests: 1,
						known_cost_micro_usd: 36,
						recorded_since: at,
					},
				}
			}
			if (path.includes("page=")) {
				return {
					body: {
						data: [
							{
								...priced,
								id: "unpriced",
								sequence: 3,
								pricing: { type: "unknown", reason: "custom_provider" },
								usage: null,
								cost: { type: "unknown", micro_usd: null },
							},
						],
						next_page: null,
					},
				}
			}
			return {
				body: {
					data: [
						priced,
						{
							...priced,
							id: "pending",
							sequence: 2,
							status: "pending",
							settled_at: null,
							usage: null,
							cost: { type: "unknown", micro_usd: null },
						},
					],
					next_page: "2",
				},
			}
		})
		const page = await mount(<SessionUsage session={session} />)
		try {
			await waitFor(() => expect(page.container.textContent).toContain("Known subtotal $0.000036"))
			expect(page.container.textContent).toContain(
				"1 pending; 1 unpriced; 1 without reported token usage",
			)
			expect(requests).toHaveLength(1)
			await click(button(page.container, "Show requests"))
			await waitFor(() => expect(page.container.querySelectorAll("details")).toHaveLength(2))
			expect(page.container.textContent).toContain("Estimated $0.000036")
			expect(page.container.textContent).toContain("Pending")
			expect(page.container.textContent).toContain("Saved prices per million tokens")
			expect(page.container.textContent).toContain("saved-catalog")
			await click(button(page.container, "Load more requests"))
			await waitFor(() => expect(page.container.querySelectorAll("details")).toHaveLength(3))
			expect(page.container.textContent).toContain("Pricing unavailable: custom provider")
			expect(page.container.textContent).toContain("Token usage unavailable")
			expect(page.container.textContent).toContain("Cost unavailable")
			expect(requests.some((request) => request.path.includes("page=2"))).toBe(true)
			failing = true
			await click(button(page.container, "Refresh usage"))
			await waitFor(() => expect(page.container.querySelector('[role="alert"]')).not.toBeNull())
			expect(page.container.textContent).toContain("Known subtotal $0.000036")
			expect(page.container.querySelectorAll("details")).toHaveLength(3)
			expect(page.container.textContent).not.toContain("Known subtotal $0.00 ·")
		} finally {
			page.unmount()
		}
	},
)

it(
	"distinguishes a reported zero price from an unknown price",
	{ tags: ["acceptance", "model-usage-zero-display"] },
	async () => {
		stubApi(() => ({
			body: {
				...empty,
				requests_started: 1,
				requests_settled: 1,
				known_cost_micro_usd: 0,
				recorded_since: at,
			},
		}))
		const page = await mount(<SessionUsage session={session} />)
		try {
			await waitFor(() => expect(page.container.textContent).toContain("Known subtotal $0.00"))
			expect(page.container.textContent).not.toContain("Cost unavailable")
		} finally {
			page.unmount()
		}
	},
)

it("refreshes all visible receipt pages when the Session snapshot is invalidated", async () => {
	let settled = false
	const requests = stubApi(({ path }) => {
		if (!path.includes("/requests")) {
			return { body: { ...empty, requests_started: 2, requests_settled: settled ? 2 : 1 } }
		}
		return path.includes("page=")
			? {
					body: {
						data: [{ ...priced, id: "second", sequence: 2 }],
						next_page: null,
					},
				}
			: {
					body: {
						data: [
							settled
								? priced
								: {
										...priced,
										status: "pending",
										settled_at: null,
										cost: { type: "unknown", micro_usd: null },
									},
						],
						next_page: "2",
					},
				}
	})
	const page = await mount(<SessionUsage session={session} />)
	const refreshSnapshot = () =>
		act(async () => {
			await refreshSessionSnapshot(page.queryClient, session.id)
		})
	try {
		await waitFor(() => expect(page.container.textContent).toContain("2 recorded requests"))
		await refreshSnapshot()
		expect(requests.filter(({ path }) => path.includes("/requests"))).toHaveLength(0)
		await click(button(page.container, "Show requests"))
		await waitFor(() => expect(page.container.textContent).toContain("Pending"))
		await click(button(page.container, "Load more requests"))
		await waitFor(() => expect(page.container.querySelectorAll("details")).toHaveLength(2))
		settled = true
		await refreshSnapshot()
		await waitFor(() => expect(page.container.textContent).toContain("0 pending"))
		await waitFor(() => expect(page.container.textContent).not.toContain("Pending"))
		expect(page.container.querySelectorAll("details")).toHaveLength(2)
		expect(requests.filter(({ path }) => path.includes("/requests"))).toHaveLength(4)
	} finally {
		page.unmount()
	}
})

it("finishes paging before reconciling a settlement that arrived during that read", async () => {
	let settled = false
	let readingOlder = false
	const older = Promise.withResolvers<void>()
	const requests = stubApi(async ({ path }) => {
		if (!path.includes("/requests")) {
			return { body: { ...empty, requests_started: 2, requests_settled: settled ? 2 : 1 } }
		}
		if (path.includes("page=")) {
			readingOlder = true
			await older.promise
			return { body: { data: [{ ...priced, id: "older", sequence: 2 }], next_page: null } }
		}
		const first = settled
			? priced
			: {
					...priced,
					status: "pending",
					settled_at: null,
					cost: { type: "unknown", micro_usd: null },
				}
		return { body: { data: [first], next_page: "2" } }
	})
	const page = await mount(<SessionUsage session={session} />)
	try {
		await click(button(page.container, "Show requests"))
		await waitFor(() => expect(page.container.textContent).toContain("Pending"))
		await click(button(page.container, "Load more requests"))
		await waitFor(() => expect(readingOlder).toBe(true))
		settled = true
		const done = refreshSessionSnapshot(page.queryClient, session.id)
		await waitFor(() => expect(page.container.textContent).toContain("0 pending"))
		expect(requests.filter(({ path }) => path.includes("/requests"))).toHaveLength(2)
		expect(button(page.container, "Load more requests").disabled).toBe(true)
		await act(async () => {
			older.resolve()
			await done
		})
		await waitFor(() => expect(page.container.textContent).not.toContain("Pending"))
		expect(page.container.querySelectorAll("details")).toHaveLength(2)
		expect(requests.filter(({ path }) => path.includes("/requests"))).toHaveLength(4)
	} finally {
		older.resolve()
		page.unmount()
	}
})

it("keeps a history error inside the visible history and distinguishes an empty response", async () => {
	let failing = true
	stubApi(({ path }) => {
		if (!path.includes("/requests")) {
			return { body: { ...empty, requests_started: 2 } }
		}
		return failing
			? { status: 503, body: { error: { type: "api_error", message: "Receipts unavailable." } } }
			: { body: { data: [priced], next_page: null } }
	})
	const page = await mount(<SessionUsage session={session} />)
	try {
		await click(button(page.container, "Show requests"))
		await waitFor(() => expect(page.container.textContent).toContain("Receipts unavailable."))
		expect(page.container.textContent).toContain("2 recorded requests")
		expect(page.container.textContent).not.toContain("No recorded requests.")
		await click(button(page.container, "Hide requests"))
		expect(page.container.textContent).not.toContain("Receipts unavailable.")
		await click(button(page.container, "Show requests"))
		await waitFor(() => expect(page.container.textContent).toContain("Receipts unavailable."))
		failing = false
		await click(button(page.container, "Refresh usage"))
		await waitFor(() => expect(page.container.textContent).toContain("Estimated $0.000036"))
		expect(page.container.textContent).not.toContain("Receipts unavailable.")
	} finally {
		page.unmount()
	}
})

it("reports an empty history only after a successful read", async () => {
	stubApi(({ path }) => ({
		body: path.includes("/requests") ? { data: [], next_page: null } : empty,
	}))
	const page = await mount(<SessionUsage session={session} />)
	try {
		await click(button(page.container, "Show requests"))
		await waitFor(() => expect(page.container.textContent).toContain("No recorded requests."))
	} finally {
		page.unmount()
	}
})
