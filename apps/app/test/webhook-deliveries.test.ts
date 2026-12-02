// @vitest-environment happy-dom
import { fireEvent, waitFor } from "@testing-library/dom"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import type { JsonWebhook, JsonWebhookDelivery } from "../src/api.ts"
import { mountRoute, refreshFromVisibility, stubApi } from "./native-dom.ts"

const at = "2026-11-28T12:00:00Z"
const webhook = {
	id: "wh_fixture",
	type: "webhook",
	description: "Workflows",
	status: "paused",
	url: "https://hooks.example.test/private-path?key=private-query",
	event_types: ["*"],
	definition_revision: 2,
	secret_revision: 1,
	previous_secret_expires_at: null,
	consecutive_failures: 1,
	last_failure_at: at,
	created_at: at,
	updated_at: at,
} satisfies JsonWebhook
const delivery = {
	id: "wdel_failed",
	type: "webhook_delivery",
	webhook_id: webhook.id,
	event_id: "evt_shared",
	event_type: "session.status_idled",
	status: "failed",
	attempt_count: 6,
	max_attempts: 6,
	next_attempt_at: null,
	last_attempt_at: at,
	last_http_status: 503,
	last_outcome: "http_5xx",
	last_error: "private-error",
	created_at: at,
	updated_at: at,
	completed_at: at,
} satisfies JsonWebhookDelivery
const later = {
	...delivery,
	id: "wdel_replay",
	status: "pending",
	attempt_count: 0,
	next_attempt_at: at,
	last_attempt_at: null,
	last_http_status: null,
	last_outcome: null,
	completed_at: null,
} satisfies JsonWebhookDelivery

const endpointPath = `/v1/webhooks/${webhook.id}`
const listPath = `${endpointPath}/deliveries`

beforeAll(async () => {
	await import("../src/pages/Webhooks.ts")
})

afterEach(() => vi.unstubAllGlobals())

it("keeps independent cursors and renders only the permitted endpoint and delivery fields", async () => {
	const historyCursor = "opaque history/+"
	const directoryCursor = "opaque directory/+"
	const sent = stubApi(({ path }) => {
		const url = new URL(path, "http://dashboard.test")
		if (path === "/auth/session") {
			return { body: { authenticated: true } }
		}
		if (url.pathname === "/v1/webhooks") {
			return url.searchParams.get("page") === directoryCursor
				? { body: { data: [webhook], next_page: null } }
				: { body: { data: [], next_page: directoryCursor } }
		}
		if (path === endpointPath) {
			return { body: webhook }
		}
		if (url.pathname === listPath) {
			return url.searchParams.get("page") === historyCursor
				? { body: { data: [delivery], next_page: null } }
				: { body: { data: [later], next_page: historyCursor } }
		}
		if (path === `${listPath}/${delivery.id}`) {
			return { body: delivery }
		}
		return { status: 404, body: { error: { message: "Missing." } } }
	})
	const page = await mountRoute("/webhooks")
	try {
		fireEvent.click(await page.findByRole("button", { name: "Load more endpoints" }))
		expect(page.queryByText("No webhook endpoints.")).toBeNull()
		fireEvent.click(await page.findByRole("link", { name: /hooks.example.test/ }))
		expect(await page.findByText("Queued")).toBeTruthy()
		expect(await page.findByText("Status Paused")).toBeTruthy()
		fireEvent.click(await page.findByRole("button", { name: "Load earlier deliveries" }))
		expect(await page.findByText(delivery.id)).toBeTruthy()
		expect(await page.findByText(later.id)).toBeTruthy()
		fireEvent.click(await page.findByRole("link", { name: new RegExp(delivery.id) }))
		expect(await page.findByText("HTTP 503")).toBeTruthy()
		expect(page.container.textContent).toContain("Receiver error")
		expect(page.container.textContent).toContain(delivery.event_id)
		expect(page.container.textContent).not.toMatch(/private-path|private-query|private-error/)
		expect(page.getByRole("heading", { level: 1 })).toBe(document.activeElement)
		const parsed = sent.map(({ path, method }) => ({
			method,
			url: new URL(path, "http://dashboard.test"),
		}))
		expect(parsed.every(({ method }) => method === "GET")).toBe(true)
		expect(
			parsed.find(({ url }) => url.searchParams.get("page") === directoryCursor)?.url.pathname,
		).toBe("/v1/webhooks")
		expect(
			parsed.find(({ url }) => url.searchParams.get("page") === historyCursor)?.url.pathname,
		).toBe(listPath)
	} finally {
		await page.unmount()
	}
})

it("explains a delivery 404 under the requested endpoint", async () => {
	stubApi(({ path }) =>
		path === endpointPath
			? { body: webhook }
			: path === "/auth/session"
				? { body: {} }
				: { status: 404, body: { error: { message: "Missing." } } },
	)
	const page = await mountRoute(`/webhooks/${webhook.id}/deliveries/wdel_expired`)
	try {
		expect((await page.findByRole("alert")).textContent).toContain("Delivery unavailable")
		expect(
			page
				.getAllByRole("link", { name: "Delivery history" })
				.every((link) => link.getAttribute("href") === `/webhooks/${webhook.id}`),
		).toBe(true)
	} finally {
		await page.unmount()
	}
})

it("hides cached delivery and destination details when the endpoint disappears", async () => {
	let removed = false
	stubApi(({ path }) =>
		path === endpointPath
			? removed
				? { status: 404, body: { error: { message: "Missing." } } }
				: { body: webhook }
			: { body: path === "/auth/session" ? {} : delivery },
	)
	const page = await mountRoute("/webhooks/" + webhook.id + "/deliveries/" + delivery.id)
	await page.findByText("HTTP 503")
	removed = true
	await refreshFromVisibility()
	expect((await page.findByRole("alert")).textContent).toContain("Delivery unavailable")
	expect(page.container.textContent).not.toContain("hooks.example.test")
	expect(page.container.textContent).not.toContain(delivery.event_id)
})

it("hides the cached destination heading when the endpoint disappears", async () => {
	let removed = false
	stubApi(({ path }) =>
		path === endpointPath
			? removed
				? { status: 404, body: { error: { message: "Missing." } } }
				: { body: webhook }
			: { body: path === "/auth/session" ? {} : { data: [], next_page: null } },
	)
	const page = await mountRoute("/webhooks/" + webhook.id)
	await page.findByText("hooks.example.test")
	removed = true
	await refreshFromVisibility()
	expect((await page.findByRole("alert")).textContent).toContain("Webhook endpoint unavailable.")
	expect(page.getByRole("heading", { level: 1 }).textContent).toBe("Webhook endpoint")
	expect(page.container.textContent).not.toContain("hooks.example.test")
})

it("replays an uncertain registration after the Dashboard session expires", async () => {
	const receipt = { ...webhook, signing_secret: "fixture-signing-secret" }
	const registrations = new Map<string, typeof receipt>()
	let authenticated = true
	let attempts = 0
	const sent = stubApi(({ path, method, headers }) => {
		if (path === "/auth/session") {
			return { status: authenticated ? 204 : 401, body: null }
		}
		if (path === "/v1/webhooks" && method === "POST") {
			attempts += 1
			const key = headers.get("idempotency-key")
			if (key === null) {
				throw new Error("Missing registration key.")
			}
			if (!authenticated) {
				return { status: 401, body: { error: { message: "Sign in again." } } }
			}
			registrations.set(key, receipt)
			if (attempts === 1) {
				return { status: 503, body: { error: { message: "Registration reply lost." } } }
			}
			return { status: 201, body: receipt }
		}
		return authenticated
			? { body: { data: Array.from(registrations, () => webhook), next_page: null } }
			: { status: 401, body: { error: { message: "Sign in again." } } }
	})
	const page = await mountRoute("/webhooks")
	try {
		fireEvent.click(await page.findByRole("button", { name: "Add webhook" }))
		const url = await page.findByLabelText("Destination URL")
		const description = page.getByLabelText("Description (optional)")
		fireEvent.input(url, { target: { value: webhook.url } })
		fireEvent.input(description, { target: { value: webhook.description } })
		fireEvent.click(page.getByText("Events (0)"))
		fireEvent.click(page.getByLabelText("All events"))
		await waitFor(() =>
			expect(page.getByRole("button", { name: "Create webhook" })).toHaveProperty(
				"disabled",
				false,
			),
		)
		fireEvent.click(page.getByRole("button", { name: "Create webhook" }))
		expect(await page.findByText(/Retry to recover the same webhook/u)).toBeTruthy()

		authenticated = false
		fireEvent.click(page.getByRole("button", { name: "Retry setup" }))
		const signIn = await page.findByRole("link", { name: "Sign in (new tab)" })
		expect(signIn.getAttribute("href")).toBe("/sign-in")
		expect(signIn.getAttribute("target")).toBe("_blank")
		const checks = () => sent.filter(({ path }) => path === "/auth/session").length
		const before = checks()
		await refreshFromVisibility()
		await waitFor(() => expect(checks()).toBeGreaterThan(before))
		expect(page.location().url).toBe("/webhooks")
		expect(page.getByLabelText("Destination URL")).toHaveProperty("disabled", true)
		expect(page.getByLabelText("Description (optional)")).toHaveProperty("disabled", true)
		expect(page.getByLabelText("All events")).toHaveProperty("disabled", true)

		authenticated = true
		fireEvent.click(page.getByRole("button", { name: "Retry setup" }))
		const created = await page.findByRole("region", { name: "Webhook created" })
		expect(created.querySelector("code")?.textContent === receipt.signing_secret).toBe(true)
		const creates = sent.filter(({ path, method }) => path === "/v1/webhooks" && method === "POST")
		expect(creates).toHaveLength(3)
		expect(new Set(creates.map(({ headers }) => headers.get("idempotency-key"))).size).toBe(1)
		expect(
			creates.every(({ body }) => JSON.stringify(body) === JSON.stringify(creates[0]?.body)),
		).toBe(true)
		expect(registrations.size).toBe(1)
		fireEvent.click(page.getByRole("button", { name: "Done" }))
		authenticated = false
		await refreshFromVisibility()
		await waitFor(() => expect(page.location().url).toMatch(/^\/sign-in\?/u))
	} finally {
		await page.unmount()
	}
})

it("lets operators correct a fresh Webhook registration rejected by the API", async () => {
	let attempts = 0
	const sent = stubApi(({ path, method }) => {
		if (path === "/auth/session") {
			return { status: 204, body: null }
		}
		if (path === "/v1/webhooks" && method === "POST") {
			attempts += 1
			return attempts === 1
				? { status: 400, body: { error: { message: "The receiver was rejected." } } }
				: { status: 201, body: { ...webhook, signing_secret: "fixture-signing-secret" } }
		}
		return { body: { data: [], next_page: null } }
	})
	const page = await mountRoute("/webhooks")
	try {
		fireEvent.click(await page.findByRole("button", { name: "Add webhook" }))
		const url = await page.findByLabelText("Destination URL")
		fireEvent.input(url, { target: { value: webhook.url } })
		fireEvent.click(page.getByText("Events (0)"))
		fireEvent.click(page.getByLabelText("All events"))
		await waitFor(() =>
			expect(page.getByRole("button", { name: "Create webhook" })).toHaveProperty(
				"disabled",
				false,
			),
		)
		fireEvent.click(page.getByRole("button", { name: "Create webhook" }))
		expect(await page.findByText("The receiver was rejected.")).toBeTruthy()
		expect(url).toHaveProperty("disabled", false)
		fireEvent.input(url, { target: { value: "https://events.example.test" } })
		await waitFor(() =>
			expect(page.getByRole("button", { name: "Create webhook" })).toHaveProperty(
				"disabled",
				false,
			),
		)
		fireEvent.click(page.getByRole("button", { name: "Create webhook" }))
		expect(await page.findByRole("region", { name: "Webhook created" })).toBeTruthy()
		const creates = sent.filter(({ path, method }) => path === "/v1/webhooks" && method === "POST")
		expect(new Set(creates.map(({ headers }) => headers.get("idempotency-key"))).size).toBe(2)
	} finally {
		await page.unmount()
	}
})
