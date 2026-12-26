// @vitest-environment happy-dom

import { Effect } from "effect"
import { MessageLog } from "effect/ui"
import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { Traces } from "../src/pages/Traces.ts"
import { click, mountView } from "./native-dom.ts"

afterEach(() => {
	vi.unstubAllGlobals()
})

const path = "/v1/otel_exporters"
const destination = {
	id: "otel_0123456789abcdef01234567",
	name: "Reports",
	protocol: "otlp_http_json",
	endpoint: "https://collector.example.test/private-path?token=private-query",
	enabled: true,
	sample_rate: 0.25,
	created_at: "2026-12-20T00:00:00Z",
	last_delivery: null,
}
const list = { data: [destination] }
const delivery = { status: "delivered", attempt: 1, http_status: 200, at: 1_700_000_000_000 }

const mount = async () => {
	const requests: Array<{
		credentials: RequestCredentials
		path: string
		method: string
		signal: AbortSignal | null | undefined
		respond: (body: unknown, status?: number) => void
	}> = []
	vi.stubGlobal(
		"fetch",
		(url: string, init: RequestInit = {}) =>
			new Promise<Response>((resolve, reject) => {
				const { signal } = init
				signal?.addEventListener(
					"abort",
					() => reject(new DOMException("Cancelled", "AbortError")),
					{ once: true },
				)
				requests.push({
					path: url,
					credentials: init.credentials ?? "same-origin",
					method: init.method ?? "GET",
					signal,
					respond: (body, status = 200) => resolve(Response.json(body, { status })),
				})
			}),
	)
	const log = MessageLog.makeMemory()
	const page = await mountView("/traces", (container) =>
		BrowserHost.mountEffect(Traces, Effect.succeed({}), container).pipe(
			Effect.provideService(MessageLog.MessageLog, log),
		),
	)
	const request = async (index: number, method = "GET", url = path) => {
		await waitFor(() =>
			expect(requests[index]).toMatchObject({ method, path: url, credentials: "same-origin" }),
		)
		const entry = requests[index]
		if (entry === undefined) {
			throw new Error("Missing request")
		}
		return entry
	}
	return { ...page, request, requests, log }
}

it("projects collector URLs before caching and refreshes delivery after a refusal and retry", async () => {
	const page = await mount()
	const send = () => page.getByRole("button", { name: "Send test" })
	const probe = path + "/" + destination.id + "/test"
	expect(page.getByText("Loading trace exporters…")).toBeTruthy()
	;(await page.request(0)).respond(list)
	await page.findByText("collector.example.test")
	expect(page.getByText("25%")).toBeTruthy()
	await click(page.getByRole("button", { name: "Refresh" }))
	;(await page.request(1)).respond(list)
	await click(send())
	const pending = page.getByRole("button", { name: "Sending…" })
	expect(pending.hasAttribute("disabled")).toBe(true)
	await click(pending)
	expect(page.requests).toHaveLength(3)
	;(await page.request(2, "POST", probe)).respond(
		{ error: { type: "api_error", message: "Try again" } },
		503,
	)
	await page.findByText("Test of Reports: Try again")
	;(await page.request(3)).respond(list)
	await click(send())
	;(await page.request(4, "POST", probe)).respond(delivery)
	;(await page.request(5)).respond({ data: [{ ...destination, last_delivery: delivery }] })
	await page.findByText("Delivered · attempt 1 · HTTP 200")
	expect(page.queryByText(/Try again/)).toBeNull()
	const recorded = JSON.stringify(page.log.entries())
	expect(recorded).toContain("collector.example.test")
	for (const output of [page.container.innerHTML, recorded]) {
		expect(output).not.toMatch(/private-path|private-query/)
	}
})

it("recovers from a malformed collector and cancels a pending test on exit", async () => {
	const page = await mount()
	;(await page.request(0)).respond({ data: [{ ...destination, endpoint: "invalid-private-path" }] })
	await page.findByText(/invalid url/i)
	expect(page.container.textContent).not.toContain("private-path")
	await click(page.getByRole("button", { name: "Refresh" }))
	;(await page.request(1)).respond(list)
	await click(await page.findByRole("button", { name: "Send test" }))
	const { signal } = await page.request(2, "POST", path + "/" + destination.id + "/test")
	expect(signal?.aborted).toBe(false)
	await page.unmount()
	await waitFor(() => expect(signal?.aborted).toBe(true))
})

it.each([
	[0.07, "7%"],
	[0.3333, "33.33%"],
	[0.0005, "0.05%"],
])("shows a sampling rate of %s as %s", async (sample_rate, shown) => {
	const page = await mount()
	;(await page.request(0)).respond({ data: [{ ...destination, sample_rate }] })
	expect(await page.findByText(shown)).toBeTruthy()
})
