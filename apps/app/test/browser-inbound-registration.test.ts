import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { catalog } from "@checkfu/integrations/catalog"
import {
	subscribeRequest,
	subscriptionAccountRequest,
	subscriptionSetup,
} from "@checkfu/integrations/subscriptions"
import type { ServiceDefinition } from "@checkfu/integrations/validate"
import { expect, it } from "vitest"
import { signedWebhookHeaders } from "../../api/test/workerd/AutomationTriggerFixtures.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome).each([
	{ label: "the GitHub repository", kind: "github" },
	{ label: "the signed Typeform form", kind: "typeform" },
	{ label: "a credential-selected account", kind: "credential-account" },
	{ label: "a managed signed feed", kind: "managed-feed" },
] as const)(
	"registers $label with a scoped Vault key and reports uncertain vendor cleanup",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ kind }) => {
		assert.ok(chrome, "Set CHROME_PATH to run the incoming registration journey.")
		const apiKey = "ck_registration_fixture"
		const id = "inb_000000000000000000000041"
		const vaultId = "vlt_000000000000000000000041"
		const credentialId = "vcrd_000000000000000000000041"
		const outsideId = "vcrd_000000000000000000000042"
		const stamp = "2026-12-01T00:00:00.000Z"
		const checkedAccount = kind === "credential-account"
		const managed = kind === "managed-feed"
		const isCatalog = kind !== "github"
		const source = managed
			? catalog.find(({ capabilities }) =>
					capabilities.some(
						(capability) => capability.surface === "webhook" && capability.managedSetup === true,
					),
				)?.id
			: checkedAccount
				? catalog.find(({ id }) => subscriptionSetup(id)?.requiresAccountCheck === true)?.id
				: kind
		assert.ok(source)
		const setup = subscriptionSetup(source)
		assert.ok(setup)
		const { accountInput } = setup
		const definition =
			checkedAccount || managed
				? ((await import(`@checkfu/integrations/services/${source}`)).default as ServiceDefinition)
				: undefined
		const example = checkedAccount
			? definition?.reference.surfaces.api?.check?.examples?.find(
					({ credential }) => credential === setup.credential,
				)
			: undefined
		const account = managed
			? undefined
			: checkedAccount
				? example?.response.account
				: "form-fixture"
		const event =
			managed || checkedAccount ? setup.events[0] : kind === "github" ? "issues" : "form_response"
		assert.ok(event)
		const settings = example?.settings ?? {}
		const declared = definition?.reference.surfaces
		const managedExample = declared?.poll?.find(
			({ id }) => id === declared.events?.notification_poll?.poll,
		)?.examples[0]?.inputs
		const inputs = managed
			? Object.fromEntries(
					setup.inputs.map(({ id }) => {
						const value = managedExample?.[id]
						assert.ok(typeof value === "string" && value.length > 0, id)
						return [id, value]
					}),
				)
			: isCatalog
				? { [accountInput ?? "form_id"]: account ?? "" }
				: { owner: "fixture", repo: "event-routing" }
		const [target, outside] = managed
			? (() => {
					const { request } = subscribeRequest(source, {
						url: "https://example.com/fixture",
						events: [event],
						inputs,
						settings,
					})
					return [request.url, new URL("/unrelated", request.url).href]
				})()
			: checkedAccount
				? (() => {
						const preflight = subscriptionAccountRequest(source, { inputs, settings })
						assert.ok(preflight)
						const { request } = subscribeRequest(
							source,
							{
								url: "https://example.com/fixture",
								events: [event],
								inputs,
								settings,
							},
							preflight.expectedAccount,
						)
						return [new URL(preflight.request.url).origin, request.url]
					})()
				: isCatalog
					? [
							"https://api.typeform.com/forms/form-fixture/webhooks/",
							"https://api.typeform.com/forms/another/webhooks/",
						]
					: [
							"https://api.github.com/repos/fixture/event-routing/hooks",
							"https://api.github.com/repos/fixture/another/hooks",
						]
		const endpoint = {
			id,
			path: `/v1/incoming/${id}`,
			automation_id: "aut_000000000000000000000041",
			...(isCatalog
				? {
						type: "webhook",
						catalog_source: source,
						event,
						...(account === undefined ? {} : { source_account: account }),
						needs_signing_secret: true,
					}
				: { type: "github", event: "issues.opened", source_account: "42" }),
			metadata: {},
			created_at: stamp,
			updated_at: stamp,
		}
		const credential = (id: string, target: string) => ({
			id,
			display_name: id === credentialId ? "Matching webhook credential" : "Other account",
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
					events: [event],
					inputs,
					settings,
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
						data: [credential(outsideId, outside), credential(credentialId, target)],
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
					if (managed) {
						expect(
							await evaluate(`[...document.querySelectorAll("button")].some(button =>
							button.textContent.trim() === "Set signing secret")`),
						).toBe(false)
						for (const [key, value] of Object.entries(inputs)) {
							await set("inputs-" + key, value, "input")
						}
					} else if (isCatalog) {
						expect(
							await evaluate(
								`(() => {
									const field = document.getElementById(${JSON.stringify(id + "-inputs-" + accountInput)})
									const tag = document.getElementById(${JSON.stringify(id + "-inputs-tag")})
									return [field?.value, field?.readOnly, tag === null]
								})()`,
							),
						).toEqual([account, true, true])
					} else {
						await set("inputs-owner", "fixture", "input")
						await set("inputs-repo", "event-routing", "input")
					}
					for (const [key, value] of Object.entries(settings)) {
						await set("settings-" + key, value, "input")
					}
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

it.skipIf(!required && !chrome).each(["hmac_header", "shared_token", "standard_webhooks"] as const)(
	"tests a captured request before creating a private %s webhook",
	{ timeout: 120_000, tags: ["acceptance"] },
	async (kind) => {
		assert.ok(chrome, "Set CHROME_PATH to test custom webhook setup.")
		const standard = kind === "standard_webhooks"
		const token = kind === "shared_token"
		const verifierLabel = token ? "token" : "signature"
		const key = "ck_hmac_fixture"
		const secret = standard
			? "whsec_" + Buffer.from("fixture-standard-webhook-key").toString("base64")
			: "fixture-hmac-signing-secret"
		const id = "inb_000000000000000000000043"
		const automation = "aut_000000000000000000000043"
		const path = `/v1/inbound_bindings/${id}`
		const sample = Buffer.from('{"event":{"id":"fixture-payload"},"text":"café"}\r\n')
		const signature = createHmac("sha256", secret).update(sample).digest("hex")
		const captureHeaders = standard
			? signedWebhookHeaders(
					secret,
					"capture_fixture",
					Math.floor(Date.now() / 1000),
					sample.toString(),
				)
			: token
				? { "X-Tasks-Token": secret }
				: { "X-Tasks-HMAC": signature }
		const verifierOptions = token
			? { token_header: "X-Tasks-Token" }
			: { signature_header: "X-Tasks-HMAC", algorithm: "hmac_sha256", encoding: "hex" }
		let writes = 0
		let endpoint:
			| {
					id: string
					type: string
					path: string
					automation_id: string
					verification_kind?: string
					verification_scheme?: string
					needs_signing_secret: boolean
					metadata: object
					created_at: string
					updated_at: string
			  }
			| undefined
		const upstream: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const route = new URL(request.url).pathname
			expect(request.headers.get("authorization")).toBe(`Bearer ${key}`)
			if (request.method !== "GET") {
				writes += 1
			}
			if (request.method === "POST" && route === "/v1/inbound_bindings") {
				expect(await request.json()).toEqual({
					type: "webhook",
					automation_id: automation,
					verification: {
						kind,
						options: { ...verifierOptions, id_path: "event.id" },
					},
				})
				endpoint = {
					id,
					type: "webhook",
					path: `/v1/incoming/${id}`,
					automation_id: automation,
					...(token ? { verification_scheme: kind } : { verification_kind: kind }),
					needs_signing_secret: true,
					metadata: {},
					created_at: "2026-12-01T00:00:00.000Z",
					updated_at: "2026-12-01T00:00:00.000Z",
				}
				return Response.json(endpoint, { status: 201 })
			}
			if (request.method === "PUT" && route === path + "/signing_secret") {
				assert.ok(endpoint)
				expect(await request.json()).toEqual({ signing_secret: secret })
				endpoint = { ...endpoint, needs_signing_secret: false }
				return Response.json(endpoint)
			}
			return Response.json({
				data: route === "/v1/inbound_bindings" && endpoint !== undefined ? [endpoint] : [],
				next_page: null,
			})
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
					const set = (field: string, value: string, event: "input" | "change" = "input") =>
						until(
							() =>
								evaluate<boolean>(`(() => {
							const control = document.getElementById(${JSON.stringify(field)})
							if (!control || control.disabled) return false
							control.value = ${JSON.stringify(value)}
							control.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }))
							return control.value === ${JSON.stringify(value)}
						})()`),
							field,
						)
					await send("Page.navigate", { url: origin + "/integrations" })
					await enterDashboardKey(browser, key)
					await click("Sign in")
					await click("Enter an automation ID")
					await set("incoming-automation-id", automation)
					if (!standard) {
						await set("incoming-verification", kind, "change")
						if (token) {
							await set("incoming-token-token_header", "X-Tasks-Token")
						} else {
							await set("incoming-hmac-signature_header", "X-Tasks-HMAC")
							await set("incoming-hmac-algorithm", "hmac_sha256", "change")
							await set("incoming-hmac-encoding", "hex", "change")
						}
						await set(token ? "incoming-token-id_path" : "incoming-hmac-id_path", "event.id")
					}
					await click("Test a captured request")
					await set("capture-headers", JSON.stringify(captureHeaders))
					await set("capture-body", sample.toString("base64"))
					await set(
						"capture-key",
						standard
							? "whsec_" + Buffer.from("fixture-different-webhook-key").toString("base64")
							: "fixture-wrong-signing-secret",
					)
					await click(`Verify ${verifierLabel}`)
					await until(
						() =>
							evaluate<boolean>(
								'document.querySelector("main")?.innerText.includes("Verification failed")',
							),
						"a mismatching signing key",
					)
					await set("capture-key", secret)
					await click(`Verify ${verifierLabel}`)
					await until(
						() =>
							evaluate<boolean>(
								`document.querySelector("main")?.innerText.includes(${JSON.stringify(token ? "Token verified." : "Signature verified.")})`,
							),
						"verification of the exact captured bytes",
					)
					expect(await evaluate<string>('document.querySelector("main").innerText')).not.toContain(
						secret,
					)
					expect(await evaluate<string>('document.querySelector("main").innerText')).not.toContain(
						"fixture-payload",
					)
					expect(writes).toBe(0)
					await click("Close test")
					if (standard) {
						return
					}
					await click("Create endpoint")
					await set(id + "-signing-secret", secret)
					await click("Save secret")
					await until(
						async () =>
							endpoint?.needs_signing_secret === false &&
							(await evaluate<boolean>(
								`![...document.querySelectorAll('input[type="password"]')].some(input => input.value === ${JSON.stringify(secret)})`,
							)),
						"the saved signing secret",
					)
				}),
			key,
		)
	},
)
