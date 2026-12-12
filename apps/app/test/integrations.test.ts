// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { button, choose, click, mountRoute, stubApi, submit, type } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it("sets up native endpoints and clears credentials after setup", async () => {
	const base = "/v1/inbound_bindings"
	const id = "inb_123456789012345678901234"
	const path = "/v1/incoming/" + id
	const notion = "inb_000000000000000000000001"
	const linear = "inb_000000000000000000000002"
	const automation = "aut_000000000000000000000000"
	const account = "ae69a7ad-9d20-459f-9d46-152f5376b8a3"
	const signingSecret = "fixture_webhook_signing_secret"
	const token = "fixture_notion_verification_token"
	const at = "2026-01-01T00:00:00.000Z"
	const endpoint = {
		id,
		path,
		automation_id: automation,
		metadata: {},
		created_at: at,
		updated_at: at,
	}
	let created = false
	const sent = stubApi((request) => {
		switch (request.path) {
			case "/auth/deployment":
				return { body: { api_url: "https://checkfu.example.com" } }
			case base:
				if (request.method === "POST") {
					created = true
					return {
						status: 201,
						body: { ...endpoint, type: "github", signing_secret: signingSecret },
					}
				}
				return {
					body: {
						data: [
							{
								...endpoint,
								id: notion,
								path: "/v1/incoming/" + notion,
								type: "notion",
								source_account: account,
							},
							{
								...endpoint,
								id: linear,
								path: "/v1/incoming/" + linear,
								type: "linear",
								needs_signing_secret: true,
							},
							...(created
								? [{ ...endpoint, type: "github", source_account: "1234", event: "issues.opened" }]
								: []),
						],
						next_page: null,
					},
				}
			case `${base}/${notion}/setup`:
				return { body: { status: "awaiting_confirmation", verification_token: token } }
			case `${base}/${notion}/confirm`:
				return {
					body: { ...endpoint, id: notion, path: "/v1/incoming/" + notion, type: "notion" },
				}
			case `${base}/${linear}/signing_secret`:
				return {
					body: { ...endpoint, id: linear, path: "/v1/incoming/" + linear, type: "linear" },
				}
			default:
				return { body: { data: [], next_page: null } }
		}
	})
	const view = await mountRoute("/integrations")
	try {
		await view.findByRole("heading", { name: "Add an incoming endpoint" }, { timeout: 5000 })
		const form = view.container.querySelector("form")
		if (form === null) {
			throw new Error("Expected an endpoint setup form.")
		}
		const source = form.querySelector("select")
		await choose(source, "github")
		await type(form.querySelector('input[name="repository_id"]'), "1234")
		await click(button(form, "Enter an automation ID"))
		await type(form.querySelector('input[name="automation_id"]'), automation)
		await submit(form)
		expect(sent).toContainEqual(
			expect.objectContaining({
				method: "POST",
				path: base,
				body: {
					type: "github",
					event: "issues.opened",
					repository_id: "1234",
					automation_id: automation,
				},
			}),
		)
		const values = () => [...view.container.querySelectorAll("input")].map((field) => field.value)
		expect(values()).toContain("https://checkfu.example.com" + path)
		expect(values()).toContain(signingSecret)
		await click(button(view.container, "Done"))
		expect(values()).not.toContain(signingSecret)

		await click(await view.findByRole("button", { name: "Check Notion setup" }, { timeout: 5000 }))
		expect(values()).toContain(token)
		await click(button(view.container, "Confirm verified in Notion"))
		expect(values()).not.toContain(token)
		expect(view.container.textContent).toContain("Verified")
		expect(sent).toContainEqual(
			expect.objectContaining({
				method: "POST",
				path: `${base}/${notion}/confirm`,
				body: { verification_token: token },
			}),
		)

		const secret = view.container.querySelector<HTMLInputElement>('input[type="password"]')
		await type(secret, signingSecret)
		await click(button(view.container, "Save secret"))
		expect(view.container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("")
		expect(sent).toContainEqual(
			expect.objectContaining({
				method: "PUT",
				path: `${base}/${linear}/signing_secret`,
				body: { signing_secret: signingSecret },
			}),
		)
	} finally {
		await view.unmount()
	}
})

const catalogEndpoints = [
	{
		name: "Typeform",
		source: "typeform",
		event: "form_response",
		account: "form-Native123",
		registration: /api\.typeform\.com/u,
	},
	{
		name: "GoTo Webinar",
		source: "goto-webinar",
		event: "registrant.joined",
		account: "9223372036854775807",
		registration: undefined,
	},
]

it.each(catalogEndpoints)("creates a $name endpoint and imports its secret", async (fixture) => {
	const { name, source, event, account, registration } = fixture
	const base = "/v1/inbound_bindings"
	const id = "inb_000000000000000000000019"
	const automation = "aut_000000000000000000000019"
	const secret = "catalog-signing-secret-fixture"
	const endpoint = {
		id,
		path: `/v1/incoming/${id}`,
		automation_id: automation,
		type: "webhook",
		catalog_source: source,
		event,
		source_account: account,
		metadata: {},
		created_at: null,
		updated_at: null,
	}
	let installed = false
	let created = false
	const sent = stubApi(({ method, path }) => {
		if (path === "/auth/deployment") {
			return { body: { api_url: "https://checkfu.example.com" } }
		}
		if (path === base && method === "POST") {
			created = true
			return { status: 201, body: { ...endpoint, needs_signing_secret: true } }
		}
		if (path === base) {
			return {
				body: {
					data: created ? [{ ...endpoint, needs_signing_secret: !installed }] : [],
					next_page: null,
				},
			}
		}
		if (path === `${base}/${id}/signing_secret` && method === "PUT") {
			installed = true
			return { body: { ...endpoint, needs_signing_secret: false } }
		}
		return { body: { data: [], next_page: null } }
	})
	const view = await mountRoute(`/integrations?source=${source}`)
	try {
		await view.findByText(name)
		const form = view.container.querySelector("form")
		if (form === null) {
			throw new Error("Expected catalog endpoint setup.")
		}
		await click(button(form, "Enter an automation ID"))
		await type(form.querySelector('input[name="automation_id"]'), automation)
		await type(form.querySelector('input[name="source_account"]'), endpoint.source_account)
		await submit(form)
		expect(sent).toContainEqual(
			expect.objectContaining({
				method: "POST",
				path: base,
				body: {
					type: "webhook",
					catalog_source: source,
					automation_id: automation,
					event: endpoint.event,
					source_account: endpoint.source_account,
				},
			}),
		)
		await view.findByRole("heading", { name: `${name} endpoint created` })
		if (registration !== undefined) {
			await view.findByText(registration)
		}
		await view.findByLabelText(`${name} signing secret`)
		const password = view.container.querySelector<HTMLInputElement>('input[name="signing_secret"]')
		await type(password, secret)
		await submit(password?.closest("form") ?? null)
		expect(sent).toContainEqual(
			expect.objectContaining({
				method: "PUT",
				path: `${base}/${id}/signing_secret`,
				body: { signing_secret: secret },
			}),
		)
		expect(
			view.container.querySelector('input[name="signing_secret"]')?.getAttribute("value"),
		).not.toBe(secret)
	} finally {
		await view.unmount()
	}
})
