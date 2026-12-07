import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"registers a repository endpoint with a scoped Vault key and reports uncertain vendor cleanup",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the incoming registration journey.")
		const apiKey = "ck_registration_fixture"
		const id = "inb_000000000000000000000041"
		const vaultId = "vlt_000000000000000000000041"
		const credentialId = "vcrd_000000000000000000000041"
		const outsideId = "vcrd_000000000000000000000042"
		const stamp = "2026-12-01T00:00:00.000Z"
		const endpoint = {
			id,
			path: `/v1/incoming/${id}`,
			type: "github",
			automation_id: "aut_000000000000000000000041",
			event: "issues.opened",
			source_account: "42",
			metadata: {},
			created_at: stamp,
			updated_at: stamp,
		}
		const credential = (id: string, target: string) => ({
			id,
			display_name: id === credentialId ? "Repository hooks" : "Other repository",
			custody: "held",
			archived_at: null,
			updated_at: stamp,
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: [target] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			},
		})
		const bindingPath = `/v1/inbound_bindings/${id}`
		let registered = false
		let revoked = false
		let calls = 0
		const upstream: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const path = new URL(request.url).pathname
			expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
			if (request.method === "POST") {
				expect(path).toBe(bindingPath + "/subscription")
				expect(await request.json()).toEqual({
					credential: { vault_id: vaultId, credential_id: credentialId },
					events: ["issues"],
					inputs: { owner: "fixture", repo: "event-routing" },
					settings: {},
				})
				registered = true
				calls++
				return Response.json({ ...endpoint, subscription: "registered" })
			}
			if (request.method === "DELETE") {
				expect(path).toBe(bindingPath)
				revoked = true
				return Response.json({
					id,
					type: "inbound_binding_deleted",
					subscription_cleanup: "uncertain",
				})
			}
			switch (path) {
				case "/v1/inbound_bindings":
					return Response.json({
						data: revoked
							? []
							: [{ ...endpoint, ...(registered ? { subscription: "registered" } : {}) }],
						next_page: null,
					})
				case "/v1/vaults":
					return Response.json({
						data: [{ id: vaultId, type: "vault", display_name: "Team Vault", archived_at: null }],
						next_page: null,
					})
				case `/v1/vaults/${vaultId}/credentials`:
					return Response.json({
						data: [
							credential(outsideId, "https://api.github.com/repos/fixture/another/hooks"),
							credential(credentialId, "https://api.github.com/repos/fixture/event-routing/hooks"),
						],
						next_page: null,
					})
				default:
					return Response.json({ data: [], next_page: null })
			}
		}
		await withDashboard(
			upstream,
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { evaluate, send } = browser
					const click = (name: string) =>
						until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll("button")].some(button => {
							if (button.disabled || button.textContent.trim() !== ${JSON.stringify(name)}) return false
							button.click()
							return true
						})`),
							name,
						)
					const set = (field: string, value: string, event: "input" | "change" = "change") =>
						until(
							() =>
								evaluate<boolean>(`(() => {
							const control = document.getElementById(${JSON.stringify(id + "-" + field)})
							if (!control || control.disabled) return false
							control.value = ${JSON.stringify(value)}
							if (control.value !== ${JSON.stringify(value)}) return false
							control.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }))
							return true
						})()`),
							field,
						)
					const shows = (copy: string) =>
						until(
							() =>
								evaluate<boolean>(`document.body.textContent.includes(${JSON.stringify(copy)})`),
							copy,
						)
					await send("Page.navigate", { url: origin + "/integrations" })
					await enterDashboardKey(browser, apiKey)
					await click("Sign in")
					await click("Set up with Vault")
					expect(
						await evaluate(
							`document.getElementById(${JSON.stringify(id + "-register-event")}) === null`,
						),
					).toBe(true)
					await set("inputs-owner", "fixture", "input")
					await set("inputs-repo", "event-routing", "input")
					await set("register-vault", vaultId)
					await set("register-credential", credentialId)
					expect(
						await evaluate(`[...document.getElementById(${JSON.stringify(id + "-register-credential")}).options]
					.map(option => option.value)`),
					).toEqual(["", credentialId])
					expect(calls).toBe(0)
					await click("Register webhook")
					await shows("Vendor subscription registered.")
					expect(calls).toBe(1)
					await click("Revoke")
					await click("Revoke endpoint")
					await shows(
						"The endpoint is revoked. Check the vendor and remove the subscription if it is still active.",
					)
					expect(revoked).toBe(true)
				}),
			apiKey,
		)
	},
)
