// @vitest-environment happy-dom

import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { Effect } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { Usage } from "../src/pages/Usage.ts"
import { durationLabel, usageWindowOf, usageWindowStart } from "../src/usage-format.ts"
import { click, mountRoute, mountView, settle, stubApi } from "./native-dom.ts"

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

const totals = (requests: number, tokens: number, cost: number) => ({
	requests,
	input_tokens: tokens,
	output_tokens: 0,
	total_tokens: tokens,
	cost_micro_usd: cost,
})

it("shows the workspace's model, machine and agent usage for the window, by day and by agent", async () => {
	vi.useFakeTimers({ now: Date.parse("2026-12-19T15:00:00.000Z"), toFake: ["Date"] })
	const storage = {
		counted_on: "2026-12-17T00:00:00.000Z",
		bytes: 7168,
		files_bytes: 4096,
		artifacts_bytes: 2048,
		memories_bytes: 1024,
	}
	const sent = stubApi(({ method, path }) => {
		if (method === "GET" && path.startsWith("/v1/agents?")) {
			const params = new URL(path, "https://example.test").searchParams
			if (params.get("include_archived") !== "true") {
				throw new Error("Missing archived agents")
			}
			return params.get("page") === "older"
				? { body: { data: [{ id: "agent_release", name: "Release helper" }], next_page: null } }
				: { body: { data: [{ id: "agent_other", name: "Unrelated" }], next_page: "older" } }
		}
		if (method === "GET" && path.startsWith("/v1/usage/series?")) {
			return {
				body: {
					workspace_id: "wrk_1",
					granularity: "day",
					totals: { ...totals(3, 1500, 3_000_000), unpriced_requests: 1 },
					machine: { duration_ms: 125_000 },
					agent: { duration_ms: 7_380_000 },
					buckets: [
						{
							bucket_start: storage.counted_on,
							...totals(0, 0, 0),
							machine: { duration_ms: 0 },
							agent: { duration_ms: 0 },
							storage,
						},
						{
							bucket_start: "2026-12-18T00:00:00.000Z",
							...totals(1, 500, 0),
							unpriced_requests: 1,
							machine: { duration_ms: 5000 },
							agent: { duration_ms: 0 },
						},
						{
							bucket_start: "2026-12-19T00:00:00.000Z",
							...totals(2, 1000, 3_000_000),
							machine: { duration_ms: 120_000 },
							agent: { duration_ms: 7_380_000 },
						},
					],
				},
			}
		}
		if (method === "GET" && path.startsWith("/v1/usage?")) {
			return {
				body: {
					workspace_id: "wrk_1",
					totals: { ...totals(3, 1500, 3_000_000), unpriced_requests: 1 },
					machine: { duration_ms: 125_000 },
					agent: { duration_ms: 7_380_000 },
					storage,
					groups: [
						{ key: "agent_release", ...totals(2, 1200, 2_800_000), unpriced_requests: 1 },
						{ key: "agent_missing", ...totals(1, 300, 200_000) },
						{ key: null, ...totals(0, 0, 0) },
					],
					data: [],
					next_page: null,
				},
			}
		}
		throw new Error(`Unexpected request ${method} ${path}`)
	})
	const page = await mountView("/usage", (container) =>
		BrowserHost.mountEffect(Usage, Effect.succeed({}), container),
	)
	const shown = (await page.findByText("Agent time", { selector: "dt" })).closest("dl")
	expect(shown?.textContent).toContain("$3.00 + 1 unpriced")
	expect(shown?.textContent).toContain("1,500")
	expect(shown?.textContent).toContain("2 min 5 s")
	expect(shown?.textContent).toContain("2 h 3 min")
	const stored = page.getByRole("region", { name: "Workspace storage" })
	expect(stored.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-17T00:00:00.000Z")
	expect([...stored.querySelectorAll("dd")].map((value) => value.textContent)).toEqual([
		"7,168 bytes",
		"4,096 bytes",
		"2,048 bytes",
		"1,024 bytes",
	])
	const since = "2026-12-13T00:00:00.000Z"
	expect(
		sent
			.map(({ path }) => path)
			.filter((path) => path.startsWith("/v1/usage"))
			.toSorted(),
	).toEqual([
		`/v1/usage/series?from=${encodeURIComponent(since)}&granularity=day`,
		`/v1/usage?from=${encodeURIComponent(since)}&limit=1&group_by=agent`,
	])
	const days = page.getByRole("table", { name: "Usage by day" })
	const rows = [...days.querySelectorAll("tbody tr")].map((row) => row.textContent)
	expect(rows[2]).toContain("7,168 bytes")
	expect(rows[0]).toContain("—")
	expect(rows[0]).toContain("$3.00")
	expect(rows[1]).toContain("5 s")
	expect(rows[1]).toContain("1 unpriced")
	expect(rows[1]).not.toContain("$0.00")
	const agents = page.getByRole("table", { name: "Model usage by agent" })
	const known = await page.findByRole("link", { name: "Release helper" })
	expect(known.getAttribute("href")).toBe("/agents/agent_release")
	expect(known.getAttribute("title")).toBe("agent_release")
	expect(page.getByRole("link", { name: "agent_missing" }).getAttribute("href")).toBe(
		"/agents/agent_missing",
	)
	expect(sent.filter(({ path }) => path.startsWith("/v1/agents?"))).toHaveLength(2)
	expect(agents.textContent).toContain("$2.80 + 1 unpriced")
	expect(agents.textContent).toContain("$0.20")
	expect(agents.textContent).toContain("No agent")
	expect(page.queryByText(/highest cost/u)).toBeNull()

	await click(page.getByRole("button", { name: "Last 30 days" }))
	await waitFor(() => expect(page.location().url).toBe("/usage?days=30"))
})

it.each(["answers", "fails"] as const)(
	"shows no figures of the last window while the next one loads, also when it %s late",
	async (outcome) => {
		vi.useFakeTimers({ now: Date.parse("2026-12-19T15:00:00.000Z"), toFake: ["Date"] })
		const held = Promise.withResolvers<void>()
		const sent = stubApi(async ({ path }) => {
			const url = new URL(path, "https://example.test")
			if (url.pathname === "/auth/session") {
				return { status: 204, body: null }
			}
			if (!url.pathname.startsWith("/v1/usage")) {
				return { body: { data: [], next_page: null } }
			}
			const next = url.searchParams.get("from") !== "2026-12-13T00:00:00.000Z"
			const series = url.pathname === "/v1/usage/series"
			// The next window's totals are answered at once and only its days are held.
			if (next && series) {
				await held.promise
				if (outcome === "fails") {
					return {
						status: 503,
						body: { error: { type: "upstream_error", message: "The days were lost." } },
					}
				}
			}
			const summary = {
				workspace_id: "wrk_1",
				totals: totals(1, 200, next ? 7_000_000 : 3_000_000),
				machine: { duration_ms: 0 },
				agent: { duration_ms: 0 },
			}
			return {
				body: series
					? { ...summary, granularity: "day", buckets: [] }
					: { ...summary, groups: [], data: [], next_page: null },
			}
		})
		const page = await mountRoute("/usage")
		await page.findByText("$3.00", { selector: "dd" })
		await click(page.getByRole("button", { name: "Last 30 days" }))
		await waitFor(() =>
			expect(sent.filter(({ path }) => path.startsWith("/v1/usage"))).toHaveLength(4),
		)
		await settle()
		expect(page.getByText("Loading usage…").getAttribute("role")).toBe("status")
		expect(page.container.querySelectorAll("dl, table")).toHaveLength(0)
		held.resolve()
		if (outcome === "fails") {
			await page.findByText(/The days were lost/u, {}, { timeout: 10_000 })
			expect(page.container.querySelectorAll("dl, table")).toHaveLength(0)
			return
		}
		await page.findByText("$7.00", { selector: "dd" })
		expect(page.queryByText("$3.00")).toBeNull()
	},
)

it("says when the agent table leaves agents out of the totals above it", async () => {
	const summary = {
		workspace_id: "wrk_1",
		totals: totals(101, 101, 1_010_000),
		machine: { duration_ms: 0 },
		agent: { duration_ms: 0 },
	}
	stubApi(({ path }) => ({
		body: path.startsWith("/v1/usage/series?")
			? { ...summary, granularity: "day", buckets: [] }
			: path.startsWith("/v1/usage?")
				? {
						...summary,
						groups: Array.from({ length: 100 }, (_, n) => ({
							key: `agent_${n}`,
							...totals(1, 1, 10_000),
						})),
						groups_truncated: true,
						data: [],
						next_page: null,
					}
				: { data: [], next_page: null },
	}))
	const page = await mountView("/usage", (container) =>
		BrowserHost.mountEffect(Usage, Effect.succeed({}), container),
	)
	const note = await page.findByText(
		"Only the 100 agents with the highest cost are listed. The totals above include every agent.",
	)
	expect(note.closest("section")?.getAttribute("aria-label")).toBe("By agent")
})

it("reads a window from the address, 7 days when it names none, and starts it at midnight UTC", () => {
	expect([usageWindowOf("30"), usageWindowOf("12"), usageWindowOf(undefined)]).toEqual([30, 7, 7])
	expect(usageWindowStart(7, Date.parse("2026-12-19T23:59:00.000Z")).toISOString()).toBe(
		"2026-12-13T00:00:00.000Z",
	)
	expect([350, 12_400, 60_000, 184_000, 3_600_000, 7_380_000].map(durationLabel)).toEqual([
		"350 ms",
		"12 s",
		"1 min",
		"3 min 4 s",
		"1 h",
		"2 h 3 min",
	])
})

it("recovers Usage when a web page is replaced by API data", async () => {
	let ready = false
	vi.stubGlobal("fetch", async (path: string) => {
		if (!ready) {
			return new Response("<!DOCTYPE html><title>Secret login</title>", {
				headers: { "content-type": "text/html" },
			})
		}
		const summary = {
			workspace_id: "wrk_1",
			totals: totals(1, 200, 1000),
			machine: { duration_ms: 0 },
			agent: { duration_ms: 0 },
		}
		return Response.json(
			path.startsWith("/v1/usage/series?")
				? { ...summary, granularity: "day", buckets: [] }
				: { ...summary, groups: [], data: [], next_page: null },
		)
	})
	const page = await mountView("/usage", (container) =>
		BrowserHost.mountEffect(Usage, Effect.succeed({}), container),
	)
	await page.findByText(/web page/u, {}, { timeout: 10_000 })
	expect(page.container.textContent).not.toMatch(/Secret|doctype|Unexpected token/u)
	ready = true
	await click(page.getByRole("button", { name: "Try again" }))
	await page.findByText("Agent time", { selector: "dt" })
})
