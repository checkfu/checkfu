// @vitest-environment happy-dom
import { fireEvent, waitFor } from "@testing-library/dom"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import {
	DASHBOARD_SCOPE_CHANGED,
	DASHBOARD_SCOPE_HEADER,
	DASHBOARD_SCOPE_RELOAD,
} from "../session-scope.ts"
import { WEBHOOK_EVENT_TYPES } from "@checkfu/sdk/Schemas"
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
	filters: {},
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
	last_error:
		"Could not reach https://hooks.example.test/private-path?key=private-query: connection reset.",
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
const rotatePath = `${endpointPath}/rotate_secret`
const expired = { status: 401, body: { error: { message: "Sign in again." } } }
const signedIn = { status: 204, body: null }
const sameOwner = { [DASHBOARD_SCOPE_HEADER]: "fixture-owner" }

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
		expect(page.container.textContent).toContain(
			"Could not reach https://hooks.example.test: connection reset.",
		)
		expect(page.container.textContent).not.toMatch(/private-path|private-query/)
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

it("says why a webhook is off and what to do, and lists only its failed deliveries when asked", async () => {
	const off = { ...webhook, status: "disabled_sustained_failure" } satisfies JsonWebhook
	const sent = stubApi(({ path }) => {
		const url = new URL(path, "http://dashboard.test")
		if (path === endpointPath) {
			return { body: off }
		}
		if (path === `${listPath}/${delivery.id}`) {
			return { body: delivery }
		}
		if (url.pathname === listPath) {
			const status = url.searchParams.get("status")
			return {
				body: {
					data: [later, delivery].filter((row) => status === null || row.status === status),
					next_page: null,
				},
			}
		}
		return { body: {} }
	})
	const page = await mountRoute(`/webhooks/${webhook.id}`)
	try {
		const reason = await page.findByText(/Every delivery failed for 24 hours/u)
		expect(reason.textContent).toContain("Repair the receiver, then resume deliveries.")
		expect(reason.querySelector("time")?.getAttribute("datetime")).toBe(at)
		expect(await page.findByText(later.id)).toBeTruthy()
		fireEvent.click(page.getByRole("button", { name: "Failed" }))
		await waitFor(() => expect(page.queryByText(later.id)).toBeNull())
		expect(await page.findByText(delivery.id)).toBeTruthy()
		expect(sent.at(-1)?.path).toBe(`${listPath}?status=failed`)
		const failedOnly = page.location().url
		expect(failedOnly).toBe(`/webhooks/${webhook.id}?status=failed`)

		fireEvent.click(page.getByRole("link", { name: new RegExp(delivery.id) }))
		await page.findByText("HTTP 503")
		await page.navigate(failedOnly)
		expect((await page.findByRole("button", { name: "Failed" })).getAttribute("aria-pressed")).toBe(
			"true",
		)
		expect(page.queryByText(later.id)).toBeNull()

		fireEvent.click(page.getByRole("button", { name: "Skipped" }))
		expect(await page.findByText("No recent deliveries with this status.")).toBeTruthy()
	} finally {
		await page.unmount()
	}
})

it("sends a failed delivery again and opens the new delivery, or says why it could not", async () => {
	const active = { ...webhook, status: "active" } satisfies JsonWebhook
	let refuse = true
	const sent = stubApi(({ path, method }) => {
		if (path === "/auth/session") {
			return { body: { authenticated: true } }
		}
		if (path === endpointPath) {
			return { body: active }
		}
		if (method === "POST" && path === `${listPath}/${delivery.id}/redeliver`) {
			return refuse
				? { status: 409, body: { error: { message: "Webhook wh_fixture is paused." } } }
				: { body: later }
		}
		if (path === `${listPath}/${delivery.id}`) {
			return { body: delivery }
		}
		if (path === `${listPath}/${later.id}`) {
			return { body: later }
		}
		return { status: 404, body: { error: { message: "Missing." } } }
	})
	const page = await mountRoute(`/webhooks/${webhook.id}/deliveries/${delivery.id}`)
	try {
		fireEvent.click(await page.findByRole("button", { name: "Send again" }))
		expect(
			(await page.findByText(/Could not send it again: Webhook wh_fixture is paused\./u))
				.textContent,
		).toBeTruthy()
		refuse = false
		fireEvent.click(page.getByRole("button", { name: "Send again" }))
		await waitFor(() =>
			expect(page.location().url).toBe(`/webhooks/${webhook.id}/deliveries/${later.id}`),
		)
		expect(sent.filter(({ method }) => method === "POST").map(({ path }) => path)).toEqual([
			`${listPath}/${delivery.id}/redeliver`,
			`${listPath}/${delivery.id}/redeliver`,
		])
		expect(await page.findByText("Queued")).toBeTruthy()
		expect(page.queryByRole("button", { name: "Send again" })).toBeNull()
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

it("shows the event types and filters an endpoint receives", async () => {
	let shown: JsonWebhook = webhook
	stubApi(({ path }) =>
		path === endpointPath
			? { body: shown }
			: { body: path === "/auth/session" ? {} : { data: [], next_page: null } },
	)
	const page = await mountRoute("/webhooks/" + webhook.id)
	const receives = await page.findByRole("region", { name: "Receives" })
	expect(receives.textContent).toContain("EventsEvery event")
	expect(receives.textContent).toContain("FromThe whole workspace")

	shown = {
		...webhook,
		event_types: ["agent.updated", "session.status_idled"],
		filters: { agent_ids: ["agent_a", "agent_b"], session_ids: ["sesn_1"] },
	}
	await refreshFromVisibility()
	await waitFor(() =>
		expect(page.getByRole("region", { name: "Receives" }).textContent).toContain(
			"Eventsagent.updated, session.status_idled",
		),
	)
	const filtered = page.getByRole("region", { name: "Receives" }).textContent
	expect(filtered).toContain("Agentsagent_a, agent_b")
	expect(filtered).toContain("Sessionssesn_1")
	expect(filtered).not.toContain("Automations")
	expect(filtered).not.toContain("The whole workspace")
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
		expect(page.getByText("Events (choose at least one)").closest("details")).toHaveProperty(
			"open",
			true,
		)
		expect(page.getByLabelText("Search events")).toBeTruthy()
		fireEvent.click(page.getByLabelText("All events"))
		await waitFor(() => expect(page.queryByLabelText("Search events")).toBeNull())
		expect(page.getAllByRole("checkbox")).toHaveLength(1)
		fireEvent.click(page.getByLabelText("All events"))
		await page.findByLabelText("Search events")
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

it.each([401, 429])(
	"recovers the original rotation receipt after a retry returns %s",
	async (status) => {
		const expires = new Date(Date.now() + 60_000).toISOString()
		const rotated = { ...webhook, secret_revision: 2, previous_secret_expires_at: expires }
		const secret = "fixture-replacement-secret"
		let authenticated = true
		let revision = webhook.secret_revision
		let commitKey: string | null = null
		let rejectedRetry = false
		let detailReads = 0
		let denyDetailReads = false
		const detailRefresh = Promise.withResolvers<void>()
		const expiredSessionCheck = Promise.withResolvers<void>()
		const renewedSessionCheck = Promise.withResolvers<void>()
		let delayDetailReads = false
		let delaySessionChecks = false
		let renewedSessionChecked = false
		let replacementDeployment = false
		const sent = stubApi(async ({ path, method, headers }) => {
			if (path === "/auth/session") {
				const authenticatedAtRequest = authenticated
				if (delaySessionChecks && !authenticatedAtRequest) {
					await expiredSessionCheck.promise
				}
				return authenticatedAtRequest ? signedIn : expired
			}
			if (path === endpointPath) {
				detailReads++
				if (replacementDeployment) {
					return { body: webhook, headers: { [DASHBOARD_SCOPE_HEADER]: "another-owner" } }
				}
				if (denyDetailReads) {
					return expired
				}
				if (delayDetailReads) {
					await detailRefresh.promise
					return { body: { ...rotated, description: "Confirmed revision" }, headers: sameOwner }
				}
				return { body: revision === 2 ? rotated : webhook, headers: sameOwner }
			}
			if (path === rotatePath && method === "HEAD") {
				if (delaySessionChecks) {
					renewedSessionChecked = true
					await renewedSessionCheck.promise
				}
				return headers.get(DASHBOARD_SCOPE_HEADER) === sameOwner[DASHBOARD_SCOPE_HEADER]
					? signedIn
					: expired
			}
			if (path !== rotatePath || method !== "POST") {
				return { body: { data: [], next_page: null } }
			}
			const key = headers.get("idempotency-key")
			if (key === null) {
				throw new Error("Missing rotation key.")
			}
			if (commitKey === null) {
				commitKey = key
				revision++
				return { status: 503, body: { error: { message: "Rotation reply lost." } } }
			}
			if (!rejectedRetry) {
				rejectedRetry = true
				return { status, body: { error: { message: "Retry refused." } } }
			}
			return key === commitKey && authenticated
				? { body: { ...rotated, signing_secret: secret } }
				: { status: 409, body: { error: { message: "Grace period is active." } } }
		})
		const page = await mountRoute(`/webhooks/${webhook.id}`)
		fireEvent.click(await page.findByRole("button", { name: "Rotate signing secret" }))
		await page.findByText(/The previous secret keeps working for 24 hours\./u)
		fireEvent.click(await page.findByRole("button", { name: "Rotate and reveal" }))
		await page.findByText(/Could not confirm the rotation/u)
		if (status === 401) {
			const previousDetailReads = detailReads
			await refreshFromVisibility()
			await waitFor(() => expect(detailReads).toBeGreaterThan(previousDetailReads))
		}

		authenticated = status !== 401
		fireEvent.click(page.getByRole("button", { name: "Retry rotation" }))
		await waitFor(() => expect(rejectedRetry).toBe(true))
		if (status === 401) {
			const signIn = await page.findByRole("link", { name: "Sign in (new tab)" })
			expect(signIn.getAttribute("href")).toBe("/sign-in")
			expect(signIn.getAttribute("target")).toBe("_blank")
			const sessionChecks = () => sent.filter(({ path }) => path === "/auth/session").length
			const before = sessionChecks()
			denyDetailReads = true
			delaySessionChecks = true
			await refreshFromVisibility()
			await waitFor(() => expect(sessionChecks()).toBeGreaterThan(before))
			await page.findByText("Could not load the webhook endpoint.")
			expect(page.location().url).toBe(`/webhooks/${webhook.id}`)
			expect(page.queryByRole("button", { name: "Edit destination" })).toBeNull()
			authenticated = true
			denyDetailReads = false
		}
		delayDetailReads = true
		fireEvent.click(await page.findByRole("button", { name: "Retry rotation" }))
		if (status === 401) {
			await waitFor(() => expect(renewedSessionChecked).toBe(true))
			expiredSessionCheck.resolve()
			renewedSessionCheck.resolve()
		}
		await page.findByText(/Signing secret rotated/u)
		const section = page.getByRole("region", { name: "Signing secret" })
		expect(section.querySelector("code")?.textContent === secret).toBe(true)
		expect(section.querySelector("time")?.dateTime).toBe(expires)
		const posts = sent.filter(({ method, path }) => method === "POST" && path === rotatePath)
		expect(posts).toHaveLength(3)
		expect(new Set(posts.map(({ headers }) => headers.get("idempotency-key"))).size).toBe(1)
		expect(
			posts.every(({ headers }) => headers.get(DASHBOARD_SCOPE_HEADER) === "fixture-owner"),
		).toBe(true)
		expect(revision).toBe(2)
		fireEvent.click(page.getByRole("button", { name: "Done" }))
		if (status === 429) {
			await page.findByText(/The previous secret works until/u)
		}
		expect(page.queryByRole("button", { name: "Rotate signing secret" })).toBeNull()
		detailRefresh.resolve()
		await page.findByText(/The previous secret works until/u)
		await page.findByText("Confirmed revision")
		expect(page.queryByRole("button", { name: "Rotate signing secret" })).toBeNull()
		if (status === 429) {
			replacementDeployment = true
			await refreshFromVisibility()
			await page.findByRole("button", { name: "Rotate signing secret" })
			expect(sent.filter(({ method }) => method === "POST")).toHaveLength(3)
		}
	},
)

it("does not offer a rotation replay after a fresh authentication refusal", async () => {
	let attempts = 0
	stubApi(({ path }) => {
		if (path === "/auth/session") {
			return signedIn
		}
		if (path === rotatePath) {
			attempts++
			return expired
		}
		return path === endpointPath
			? { body: webhook, headers: sameOwner }
			: { body: { data: [], next_page: null } }
	})
	const page = await mountRoute(`/webhooks/${webhook.id}`)
	fireEvent.click(await page.findByRole("button", { name: "Rotate signing secret" }))
	fireEvent.click(await page.findByRole("button", { name: "Rotate and reveal" }))
	await waitFor(() => expect(page.location().url).toMatch(/^\/sign-in\?/u))
	expect(page.queryByRole("button", { name: "Retry rotation" })).toBeNull()
	expect(attempts).toBe(1)
})

it("keeps a fresh confirmation scoped to the deployment that showed it", async () => {
	let changed = false
	let forwarded = 0
	const refusal = DASHBOARD_SCOPE_RELOAD
	const sent = stubApi(({ path, headers }) => {
		if (path === "/auth/session") {
			return signedIn
		}
		if (path === endpointPath) {
			return changed
				? {
						body: { ...webhook, description: "Replacement deployment" },
						headers: { [DASHBOARD_SCOPE_HEADER]: "another-owner" },
					}
				: { body: webhook, headers: sameOwner }
		}
		if (path === rotatePath) {
			if (changed && headers.get(DASHBOARD_SCOPE_HEADER) === "another-owner") {
				forwarded++
				return { body: { ...webhook, signing_secret: "unexpected-fixture-receipt" } }
			}
			return { status: 409, body: { error: { type: DASHBOARD_SCOPE_CHANGED, message: refusal } } }
		}
		return { body: { data: [], next_page: null } }
	})
	const page = await mountRoute(`/webhooks/${webhook.id}`)
	fireEvent.click(await page.findByRole("button", { name: "Rotate signing secret" }))
	await page.findByRole("button", { name: "Rotate and reveal" })
	changed = true
	await refreshFromVisibility()
	await page.findByText("Replacement deployment")
	fireEvent.click(page.getByRole("button", { name: "Rotate and reveal" }))
	await page.findByText(refusal)
	const posts = sent.filter(({ method }) => method === "POST")
	expect(posts).toHaveLength(1)
	expect(posts[0]?.headers.get(DASHBOARD_SCOPE_HEADER) === sameOwner[DASHBOARD_SCOPE_HEADER]).toBe(
		true,
	)
	expect(forwarded).toBe(0)
	expect(page.queryByRole("button", { name: "Rotate and reveal" })).toBeNull()
})

it.each(["before the receipt", "after the receipt"])(
	"protects the receipt when the owner changes %s",
	async (when) => {
		const response = Promise.withResolvers<void>()
		const secret = "fixture-original-owner-receipt"
		let accepted = false
		let changed = false
		let checkedScope: string | null = null
		stubApi(async ({ path, method, headers }) => {
			if (path === "/auth/session") {
				return signedIn
			}
			if (path === endpointPath) {
				return {
					body: webhook,
					headers: changed ? { [DASHBOARD_SCOPE_HEADER]: "another-owner" } : sameOwner,
				}
			}
			if (path === rotatePath && method === "POST") {
				accepted =
					!changed && headers.get(DASHBOARD_SCOPE_HEADER) === sameOwner[DASHBOARD_SCOPE_HEADER]
				await response.promise
				return { body: { ...webhook, signing_secret: secret } }
			}
			if (path === rotatePath && method === "HEAD") {
				checkedScope = headers.get(DASHBOARD_SCOPE_HEADER)
				const expected = changed ? "another-owner" : sameOwner[DASHBOARD_SCOPE_HEADER]
				return { status: checkedScope === expected ? 204 : 409, body: null }
			}
			return { body: { data: [], next_page: null } }
		})
		const page = await mountRoute(`/webhooks/${webhook.id}`)
		fireEvent.click(await page.findByRole("button", { name: "Rotate signing secret" }))
		fireEvent.click(await page.findByRole("button", { name: "Rotate and reveal" }))
		await waitFor(() => expect(accepted).toBe(true))
		if (when === "before the receipt") {
			changed = true
			response.resolve()
		} else {
			response.resolve()
			await page.findByRole("button", { name: "Copy signing secret" })
			expect(page.container.textContent?.includes(secret)).toBe(true)
			changed = true
			await refreshFromVisibility()
		}
		await page.findByText(DASHBOARD_SCOPE_RELOAD)
		expect(checkedScope === sameOwner[DASHBOARD_SCOPE_HEADER]).toBe(true)
		expect(page.queryByRole("button", { name: "Copy signing secret" })).toBeNull()
		expect(page.container.textContent?.includes(secret)).toBe(false)
	},
)

it.each([
	{
		type: DASHBOARD_SCOPE_CHANGED,
		message: DASHBOARD_SCOPE_RELOAD,
	},
	{
		type: "conflict",
		message: "This webhook's signing secret has already been rotated again since this request.",
	},
])(
	"reports a terminating rotation conflict from $type without revealing a receipt",
	async (error) => {
		let attempts = 0
		const expires = new Date(Date.now() + 60_000).toISOString()
		const sent = stubApi(({ method, path }) => {
			if (path === "/auth/session") {
				return signedIn
			}
			if (path === endpointPath) {
				return {
					headers: sameOwner,
					body:
						attempts === 2 && error.type !== DASHBOARD_SCOPE_CHANGED
							? { ...webhook, secret_revision: 3, previous_secret_expires_at: expires }
							: webhook,
				}
			}
			if (method === "POST" && path === rotatePath) {
				attempts++
				return attempts === 1
					? { status: 503, body: { error: { message: "Rotation reply lost." } } }
					: { status: 409, body: { error } }
			}
			return { body: { data: [], next_page: null } }
		})
		const page = await mountRoute(`/webhooks/${webhook.id}`)
		fireEvent.click(await page.findByRole("button", { name: "Rotate signing secret" }))
		fireEvent.click(await page.findByRole("button", { name: "Rotate and reveal" }))
		fireEvent.click(await page.findByRole("button", { name: "Retry rotation" }))
		await page.findByText(error.message)
		expect(page.queryByRole("button", { name: "Copy signing secret" })).toBeNull()
		expect(page.queryByRole("button", { name: "Retry rotation" })).toBeNull()
		if (error.type === DASHBOARD_SCOPE_CHANGED) {
			expect(page.queryByRole("button", { name: "Rotate and reveal" })).toBeNull()
		} else {
			expect(page.getByRole("button", { name: "Rotate and reveal" })).toHaveProperty(
				"disabled",
				true,
			)
		}
		const posts = sent.filter(({ method }) => method === "POST")
		expect(posts).toHaveLength(2)
		expect(new Set(posts.map(({ headers }) => headers.get("idempotency-key"))).size).toBe(1)
	},
)

it("keeps the form open when an earlier test delivery finishes during rotation", async () => {
	const result = Promise.withResolvers<void>()
	let sending = false
	stubApi(async ({ path }) => {
		if (path === "/auth/session") {
			return signedIn
		}
		if (path === endpointPath) {
			return { body: { ...webhook, status: "active" }, headers: sameOwner }
		}
		if (path === `${endpointPath}/test`) {
			sending = true
			await result.promise
			return { body: later }
		}
		if (path === rotatePath) {
			return { status: 503, body: { error: { message: "Rotation reply lost." } } }
		}
		return { body: { data: [], next_page: null } }
	})
	const path = `/webhooks/${webhook.id}`
	const page = await mountRoute(path)
	fireEvent.click(await page.findByRole("button", { name: "Send test delivery" }))
	await waitFor(() => expect(sending).toBe(true))
	fireEvent.click(await page.findByRole("button", { name: "Rotate signing secret" }))
	fireEvent.click(await page.findByRole("button", { name: "Rotate and reveal" }))
	await page.findByRole("button", { name: "Retry rotation" })
	result.resolve()
	await page.findByRole("button", { name: "Send test delivery" })
	expect(page.location().url).toBe(path)
	expect(page.getByRole("button", { name: "Retry rotation" })).toHaveProperty("disabled", false)
})

it("drops a held rotation on endpoint navigation and requires a separate confirmation", async () => {
	const other = { ...webhook, id: "wh_other", description: "Other receiver" }
	const otherPath = `/webhooks/${other.id}`
	const expiry = new Date(Date.now() + 60_000).toISOString()
	let rotated = false
	const sent = stubApi(({ method, path }) => {
		if (path === "/auth/session") {
			return signedIn
		}
		if (path === endpointPath) {
			return {
				body: rotated ? { ...webhook, previous_secret_expires_at: expiry } : webhook,
				headers: sameOwner,
			}
		}
		if (path === `/v1${otherPath}`) {
			return { body: other, headers: sameOwner }
		}
		if (method === "HEAD" && path.endsWith("/rotate_secret")) {
			return signedIn
		}
		if (method === "POST" && path.endsWith("/rotate_secret")) {
			if (path === rotatePath) {
				rotated = true
				return { status: 503, body: { error: { message: "Rotation reply lost." } } }
			}
			return { body: { ...other, signing_secret: "separate-fixture-secret" } }
		}
		return { body: { data: [], next_page: null } }
	})
	const page = await mountRoute(`/webhooks/${webhook.id}`)
	fireEvent.click(await page.findByRole("button", { name: "Rotate signing secret" }))
	fireEvent.click(await page.findByRole("button", { name: "Rotate and reveal" }))
	await page.findByRole("button", { name: "Retry rotation" })
	await page.navigate(otherPath)
	await page.findByText(other.description)
	expect(page.queryByRole("button", { name: "Retry rotation" })).toBeNull()
	fireEvent.click(await page.findByRole("button", { name: "Rotate signing secret" }))
	const confirm = await page.findByRole("button", { name: "Rotate and reveal" })
	const posts = () => sent.filter(({ method }) => method === "POST")
	expect(posts().map(({ path }) => path)).toEqual([rotatePath])
	fireEvent.click(confirm)
	await page.findByText(/Signing secret rotated/u)
	expect(posts().map(({ path }) => path)).toEqual([rotatePath, `/v1${otherPath}/rotate_secret`])
	expect(new Set(posts().map(({ headers }) => headers.get("idempotency-key"))).size).toBe(2)
	await page.navigate(`/webhooks/${webhook.id}`)
	await page.findByText(/The previous secret works until/u)
	expect(page.queryByRole("button", { name: "Retry rotation" })).toBeNull()
	expect(page.queryByRole("button", { name: "Rotate signing secret" })).toBeNull()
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
		expect(page.getByText("Events (choose at least one)").closest("details")).toHaveProperty(
			"open",
			true,
		)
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

it("finds a webhook event by what it tells and keeps the chosen ones in the list", async () => {
	stubApi(({ path }) =>
		path === "/auth/session"
			? { status: 204, body: null }
			: { body: { data: [], next_page: null } },
	)
	const page = await mountRoute("/webhooks")
	try {
		fireEvent.click(await page.findByRole("button", { name: "Add webhook" }))
		const search = await page.findByLabelText("Search events")
		const offered = () =>
			[...page.container.querySelectorAll("fieldset label")].map((label) => label.textContent)
		expect(offered()).toHaveLength(WEBHOOK_EVENT_TYPES.length)
		expect(page.getByRole("group", { name: "Automation runs" })).toBeTruthy()

		fireEvent.input(search, { target: { value: "fails" } })
		await waitFor(() =>
			expect(offered()).toEqual(["automation_run.failed", "session.status_idled"]),
		)
		fireEvent.click(page.getByLabelText("automation_run.failed"))
		fireEvent.input(search, { target: { value: "agent waits" } })
		await waitFor(() =>
			expect(offered()).toEqual(["automation_run.failed", "session.status_idled"]),
		)
		expect(page.getByLabelText("automation_run.failed")).toHaveProperty("checked", true)
		expect(page.getByText("Events (1)")).toBeTruthy()

		fireEvent.click(page.getByLabelText("automation_run.failed"))
		fireEvent.input(search, { target: { value: "no such event" } })
		expect(await page.findByText("No event matches.")).toBeTruthy()
	} finally {
		await page.unmount()
	}
})

it("changes the events of a webhook and keeps its secret", async () => {
	let shown: JsonWebhook = { ...webhook, event_types: ["automation_run.failed"] }
	const sent = stubApi(({ path, method, body }) => {
		if (path === endpointPath && method !== "GET") {
			shown = { ...shown, ...(body as Partial<JsonWebhook>) }
		}
		return path === endpointPath
			? { body: shown }
			: { body: path === "/auth/session" ? {} : { data: [], next_page: null } }
	})
	const page = await mountRoute("/webhooks/" + webhook.id)
	try {
		fireEvent.click(await page.findByRole("button", { name: "Edit events" }))
		expect(await page.findByLabelText("automation_run.failed")).toHaveProperty("checked", true)
		fireEvent.click(page.getByLabelText("session.status_idled"))
		await page.findByText("Events (2)")
		fireEvent.click(page.getByRole("button", { name: "Save events" }))
		await waitFor(() =>
			expect(page.getByRole("region", { name: "Receives" }).textContent).toContain(
				"Eventsautomation_run.failed, session.status_idled",
			),
		)
		expect(page.queryByRole("button", { name: "Save events" })).toBeNull()
		expect(
			sent
				.filter(({ path, method }) => path === endpointPath && method !== "GET")
				.map(({ body }) => body),
		).toEqual([{ event_types: ["automation_run.failed", "session.status_idled"] }])
	} finally {
		await page.unmount()
	}
})

it("moves the focus into the event list, and back to its button when it closes", async () => {
	stubApi(({ path }) =>
		path === endpointPath
			? { body: webhook }
			: { body: path === "/auth/session" ? {} : { data: [], next_page: null } },
	)
	const page = await mountRoute("/webhooks/" + webhook.id)
	try {
		const edit = await page.findByRole("button", { name: "Edit events" })
		edit.focus()
		fireEvent.click(edit)
		const form = await page.findByRole("form", { name: "Edit events" })
		await waitFor(() => expect(document.activeElement).toBe(form))
		const cancel = page.getByRole("button", { name: "Cancel" })
		cancel.focus()
		fireEvent.click(cancel)
		await waitFor(() => {
			expect(page.queryByRole("form", { name: "Edit events" })).toBeNull()
			expect(document.activeElement).toBe(page.getByRole("button", { name: "Edit events" }))
		})
	} finally {
		await page.unmount()
	}
})

it("names a stored event that is no longer offered before it is removed", async () => {
	const shown: JsonWebhook = { ...webhook, event_types: ["api_key.created", "agent.updated"] }
	stubApi(({ path }) =>
		path === endpointPath
			? { body: shown }
			: { body: path === "/auth/session" ? {} : { data: [], next_page: null } },
	)
	const page = await mountRoute("/webhooks/" + webhook.id)
	try {
		fireEvent.click(await page.findByRole("button", { name: "Edit events" }))
		await page.findByText("No longer offered, and removed when you save: api_key.created.")
		expect(page.getByLabelText("agent.updated")).toHaveProperty("checked", true)
	} finally {
		await page.unmount()
	}
})

it("tells two webhooks at the same host apart in the list", async () => {
	stubApi(({ path }) =>
		path === "/auth/session"
			? { body: {} }
			: {
					body: {
						data: [
							{ ...webhook, id: "whe_00000000000000000000aaaa", description: "" },
							{ ...webhook, id: "whe_00000000000000000000bbbb", description: "" },
						],
						next_page: null,
					},
				},
	)
	const page = await mountRoute("/webhooks")
	try {
		await waitFor(() =>
			expect(page.getAllByRole("link", { name: "hooks.example.test" })).toHaveLength(2),
		)
		const rows = page.getAllByRole("row").slice(1)
		expect(rows.map((row) => row.textContent?.match(/whe_\S*?(aaaa|bbbb)/u)?.[1])).toEqual([
			"aaaa",
			"bbbb",
		])
	} finally {
		await page.unmount()
	}
})
