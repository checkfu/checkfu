// @vitest-environment happy-dom
import { Component } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { Effect, Exit, Scheduler, Schema, Scope } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { RefreshSession } from "../src/effect-ui/SessionData.ts"
import { SessionUsage } from "../src/pages/SessionUsage.ts"
import { button, stubApi } from "./native-dom.ts"

const sessionId = "sess_usage"
const at = "2026-11-28T00:00:00Z"
const empty = {
	type: "session_usage",
	scope: "recorded_requests",
	session_id: sessionId,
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
	session_id: sessionId,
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
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

const Usage = Html.component({
	name: "SessionUsageFixture",
	model: Schema.Boolean,
	message: Schema.Literals(["refresh", "start", "stop"]),
	restore: false,
})
	.make({
		init: () => false,
		update: ($, message) =>
			message === "refresh" ? $.run(RefreshSession.make({ sessionId })) : message === "start",
		view: (h, running) => SessionUsage(h, { props: { sessionId, running } }),
	})
	.pipe(Component.provide(RefreshSession.layer))

const mountUsage = async () => {
	const container = document.createElement("div")
	const scope = Scope.makeUnsafe()
	document.body.append(container)
	const unmount = async () => {
		await Effect.runPromise(Scope.close(scope, Exit.void))
		container.remove()
	}
	try {
		const root = await Effect.runPromise(
			BrowserHost.mountEffect(Usage, {}, container).pipe(
				Effect.provideService(Scope.Scope, scope),
				Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
			),
		)
		return {
			container,
			start: () => root.send("start"),
			stop: () => root.send("stop"),
			refresh: () => root.send("refresh"),
			unmount,
		}
	} catch (error) {
		await unmount()
		throw error
	}
}

it(
	"shows unavailable cost for a session with no recording and loads history only when opened",
	{ tags: ["acceptance"] },
	async () => {
		const requests = stubApi(() => ({ body: empty }))
		const page = await mountUsage()
		try {
			await waitFor(() =>
				expect(page.container.textContent).toContain(
					"Metered requests appear when Checkfu tracks their cost or token usage",
				),
			)
			expect(page.container.textContent).toContain("No metered requests yet")
			expect(page.container.textContent).not.toContain("$0")
			expect(requests.map((request) => request.path)).toHaveLength(1)
			expect(requests[0]!.path).toContain(`/sessions/${sessionId}/usage`)
			expect(requests[0]!.path).not.toContain("/requests")
		} finally {
			await page.unmount()
		}
	},
)

it(
	"keeps pending and unpriced requests visible beside a known subtotal, paginates, and preserves the subtotal on refresh failure",
	{ tags: ["acceptance"] },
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
		const page = await mountUsage()
		try {
			await waitFor(() => expect(page.container.textContent).toContain("Known subtotal $0.000036"))
			expect(page.container.textContent).toContain(
				"1 pending; 1 unpriced; 1 without reported token usage",
			)
			const since = page.container.querySelector(`time[datetime="${at}"]`)
			expect(since?.textContent).toBe(new Date(at).toLocaleString())
			expect(page.container.textContent).toContain(
				`Recording since ${new Date(at).toLocaleString()}.`,
			)
			expect(requests).toHaveLength(1)
			button(page.container, "Show requests").click()
			await waitFor(() => expect(page.container.querySelectorAll("details")).toHaveLength(2))
			expect(page.container.textContent).toContain("Estimated $0.000036")
			expect(page.container.textContent).toContain("Pending")
			expect(page.container.textContent).toContain("Saved prices per million tokens")
			expect(page.container.textContent).toContain("saved-catalog")
			button(page.container, "Load more requests").click()
			await waitFor(() => expect(page.container.querySelectorAll("details")).toHaveLength(3))
			expect(page.container.textContent).toContain("Pricing unavailable: custom provider")
			expect(page.container.textContent).toContain("Token usage unavailable")
			expect(page.container.textContent).toContain("Cost unavailable")
			expect(requests.some((request) => request.path.includes("page=2"))).toBe(true)
			failing = true
			button(page.container, "Refresh usage").click()
			await waitFor(() => expect(page.container.querySelector('[role="alert"]')).not.toBeNull())
			expect(page.container.textContent).toContain("Known subtotal $0.000036")
			expect(page.container.querySelectorAll("details")).toHaveLength(3)
			expect(page.container.textContent).not.toContain("Known subtotal $0.00 ·")
		} finally {
			await page.unmount()
		}
	},
)

it(
	"distinguishes a reported zero price from an unknown price",
	{ tags: ["acceptance"] },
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
		const page = await mountUsage()
		try {
			await waitFor(() => expect(page.container.textContent).toContain("Known subtotal $0.00"))
			expect(page.container.textContent).not.toContain("Cost unavailable")
		} finally {
			await page.unmount()
		}
	},
)

it("finds an unpriced receipt on a later page without treating a reported price as missing", async () => {
	const reported = {
		...priced,
		id: "reported",
		model: "reported-price",
		pricing: { type: "unknown", reason: "custom_provider" },
		usage: null,
		cost: { type: "provider_reported", micro_usd: 100 },
	}
	const unpriced = {
		...reported,
		id: "unpriced",
		sequence: 31,
		model: "unpriced-request",
		cost: { type: "unknown", micro_usd: null },
	}
	const data = [
		reported,
		...Array.from({ length: 29 }, (_, index) => ({
			...priced,
			id: `priced-${index + 2}`,
			sequence: index + 2,
		})),
		unpriced,
	]
	const requests = stubApi(({ path }) => {
		if (!path.includes("/requests")) {
			return {
				body: {
					...empty,
					requests_started: 31,
					requests_settled: 31,
					unpriced_requests: 1,
					unreported_usage_requests: 2,
					known_cost_micro_usd: 1144,
					recorded_since: at,
				},
			}
		}
		const offset = Number(new URL(path, "https://dashboard.test").searchParams.get("page"))
		const next = offset + 10
		return {
			body: { data: data.slice(offset, next), next_page: next < data.length ? String(next) : null },
		}
	})
	const page = await mountUsage()
	try {
		await waitFor(() => expect(page.container.textContent).toContain("Known subtotal $0.001144"))
		expect(page.container.textContent).toContain(". 1 unpriced; 2 without reported token usage.")
		expect(requests).toHaveLength(1)
		button(page.container, "Show requests").click()
		const receipts = () => [...page.container.querySelectorAll("details")]
		await waitFor(() => expect(receipts()).toHaveLength(10))
		expect(receipts()[0]?.textContent).toContain("Reported $0.0001")
		expect(receipts()[0]?.textContent).toContain("Token usage unavailable")
		for (const length of [20, 30, 31]) {
			expect(page.container.textContent).not.toContain("unpriced-request")
			button(page.container, "Load more requests").click()
			await waitFor(() => expect(receipts()).toHaveLength(length))
		}
		expect(receipts().at(-1)?.querySelector("summary")?.textContent).toContain(
			"unpriced-request · Cost unavailable",
		)
		expect(requests.filter(({ path }) => path.includes("/requests"))).toHaveLength(4)
	} finally {
		await page.unmount()
	}
})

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
	const page = await mountUsage()
	try {
		await waitFor(() => expect(page.container.textContent).toContain("2 metered requests"))
		page.refresh()
		await waitFor(() => expect(requests).toHaveLength(2))
		expect(requests.filter(({ path }) => path.includes("/requests"))).toHaveLength(0)
		button(page.container, "Show requests").click()
		await waitFor(() => expect(page.container.textContent).toContain("Pending"))
		button(page.container, "Load more requests").click()
		await waitFor(() => expect(page.container.querySelectorAll("details")).toHaveLength(2))
		settled = true
		page.refresh()
		await waitFor(() => expect(page.container.textContent).not.toContain("1 pending"))
		await waitFor(() => expect(page.container.textContent).not.toContain("Pending"))
		expect(page.container.querySelectorAll("details")).toHaveLength(2)
		expect(requests.filter(({ path }) => path.includes("/requests"))).toHaveLength(4)
	} finally {
		await page.unmount()
	}
})

it("preserves refreshed receipts when a superseded page responds late", async () => {
	let settled = false
	let olderReads = 0
	const original = Promise.withResolvers<void>()
	const refreshed = Promise.withResolvers<void>()
	const requests = stubApi(async ({ path }) => {
		if (!path.includes("/requests")) {
			return { body: { ...empty, requests_started: 2, requests_settled: settled ? 2 : 1 } }
		}
		if (path.includes("page=")) {
			const firstRead = ++olderReads === 1
			await (firstRead ? original.promise : refreshed.promise)
			return {
				body: {
					data: [
						{ ...priced, id: "older", sequence: 2, model: firstRead ? "superseded" : "refreshed" },
					],
					next_page: null,
				},
			}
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
	const browserFetch = vi.spyOn(globalThis, "fetch")
	const page = await mountUsage()
	try {
		button(page.container, "Show requests").click()
		await waitFor(() => expect(page.container.textContent).toContain("Pending"))
		button(page.container, "Load more requests").click()
		await waitFor(() => expect(olderReads).toBe(1))
		const originalRead = browserFetch.mock.calls.findIndex(
			([input]) => String(input).includes("/requests?") && String(input).includes("page="),
		)
		const signal = browserFetch.mock.calls[originalRead]?.[1]?.signal
		expect(signal?.aborted).toBe(false)
		settled = true
		page.refresh()
		await waitFor(() => expect(page.container.textContent).not.toContain("1 pending"))
		await waitFor(() => expect(olderReads).toBe(2))
		expect(signal?.aborted).toBe(true)
		expect(page.container.querySelectorAll("details")).toHaveLength(1)
		refreshed.resolve()
		await waitFor(() => expect(page.container.textContent).toContain("/refreshed"))
		original.resolve()
		await browserFetch.mock.results[originalRead]?.value
		await new Promise<void>((done) => {
			setTimeout(done, 0)
		})
		expect(page.container.textContent).not.toContain("/superseded")
		expect(page.container.textContent).not.toContain("Pending")
		expect(page.container.textContent).toContain("/refreshed")
		expect(page.container.querySelectorAll("details")).toHaveLength(2)
		expect(requests.filter(({ path }) => path.includes("/requests"))).toHaveLength(4)
	} finally {
		original.resolve()
		refreshed.resolve()
		await page.unmount()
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
	const page = await mountUsage()
	try {
		button(page.container, "Show requests").click()
		await waitFor(() => expect(page.container.textContent).toContain("Receipts unavailable."))
		expect(page.container.textContent).toContain("2 metered requests")
		expect(page.container.textContent).not.toContain("No metered requests.")
		button(page.container, "Hide requests").click()
		await waitFor(() => expect(page.container.textContent).not.toContain("Receipts unavailable."))
		button(page.container, "Show requests").click()
		await waitFor(() => expect(page.container.textContent).toContain("Receipts unavailable."))
		failing = false
		button(page.container, "Refresh usage").click()
		await waitFor(() => expect(page.container.textContent).toContain("Estimated $0.000036"))
		expect(page.container.textContent).not.toContain("Receipts unavailable.")
	} finally {
		await page.unmount()
	}
})

it("reports an empty history only after a successful read", async () => {
	stubApi(({ path }) => ({
		body: path.includes("/requests") ? { data: [], next_page: null } : empty,
	}))
	const page = await mountUsage()
	try {
		button(page.container, "Show requests").click()
		await waitFor(() => expect(page.container.textContent).toContain("No metered requests."))
	} finally {
		await page.unmount()
	}
})

it("lets a slow summary finish before polling and refreshes once on idle", async () => {
	vi.useFakeTimers()
	const slow = Promise.withResolvers<Response>()
	const requests: Array<{ path: string; signal?: AbortSignal | null | undefined }> = []
	vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
		requests.push({ path, signal: init.signal })
		return requests.length === 1 ? slow.promise : Promise.resolve(Response.json(empty))
	})
	const page = await mountUsage()
	try {
		page.start()

		await vi.advanceTimersByTimeAsync(10_500)
		expect(requests).toHaveLength(1)
		expect(requests[0]?.signal?.aborted).toBe(false)
		slow.resolve(
			Response.json({
				...empty,
				requests_started: 1,
				requests_settled: 1,
				known_cost_micro_usd: 36,
				recorded_since: at,
			}),
		)
		await vi.advanceTimersByTimeAsync(100)
		expect(page.container.textContent).toContain("$0.000036")
		page.stop()
		await vi.advanceTimersByTimeAsync(10_500)
		expect(requests).toHaveLength(2)
		expect(page.container.textContent).toContain("No metered requests yet")
		expect(requests.every((request) => request.path.endsWith("/usage"))).toBe(true)
		page.start()
		await vi.advanceTimersByTimeAsync(5500)
		expect(requests).toHaveLength(3)
	} finally {
		await page.unmount()
	}
	await vi.advanceTimersByTimeAsync(5500)
	expect(requests).toHaveLength(3)
})

it("replaces the in-flight running summary with an idle read", async () => {
	vi.useFakeTimers()
	const slow = Promise.withResolvers<Response>()
	const fetch = vi
		.fn()
		.mockReturnValueOnce(slow.promise)
		.mockResolvedValueOnce(Response.json(empty))
	vi.stubGlobal("fetch", fetch)
	const page = await mountUsage()
	try {
		page.start()
		await vi.advanceTimersByTimeAsync(100)
		expect(fetch).toHaveBeenCalledOnce()
		page.stop()
		await vi.advanceTimersByTimeAsync(100)
		expect(fetch).toHaveBeenCalledTimes(2)
		slow.resolve(
			Response.json({
				...empty,
				requests_started: 1,
				requests_settled: 1,
				known_cost_micro_usd: 36,
				recorded_since: at,
			}),
		)
		await vi.advanceTimersByTimeAsync(5500)
		expect(page.container.textContent).toContain("No metered requests yet")
		expect(fetch).toHaveBeenCalledTimes(2)
	} finally {
		await page.unmount()
	}
})
