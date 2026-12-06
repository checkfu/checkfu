import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"saves a Vault environment variable through a lost response without duplicating or revealing its token",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const vault = await owner.vaults.create({ display_name: "Library catalog tools" })
						const token = "fixture-library-catalog-token"
						const name = "CATALOG_API_TOKEN"
						const hosts = ["catalog.example", "files.example:9443"]
						const keys: Array<string | null> = []
						const forward: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (
								request.method !== "POST" ||
								new URL(request.url).pathname !== `/v1/vaults/${vault.id}/credentials`
							) {
								return apiFetch(request)
							}
							keys.push(request.headers.get("idempotency-key"))
							const response = await apiFetch(request)
							if (keys.length === 1 && response.ok) {
								await response.body?.cancel()
								return Response.json(
									{
										error: { type: "service_unavailable", message: "The save response was lost." },
									},
									{ status: 503 },
								)
							}
							return response
						}
						await withDashboard(forward, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const { click, choose, fill, text } = connectionControls(browser)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 760,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: `${origin}/vaults/${vault.id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await text("No credentials in this vault.")
								expect(
									await evaluate<boolean>(
										`document.getElementById('vault-credential-create') === null`,
									),
								).toBe(true)
								await click("Add a credential", "summary")
								await choose("vault-new-scope", "environment")
								await fill("#vault-new-name", "Catalog command line key")
								await fill("#vault-new-variable", "PATH")
								await fill("#vault-new-targets", "https://catalog.example/books")
								await fill("#vault-new-token", token)
								await text("Choose an available name using capitals, digits and underscores.")
								await text("Enter distinct host names, without a scheme or path.")
								expect(
									await evaluate<boolean>(
										`document.querySelector('form:has(#vault-new-token) button[type=submit]').disabled`,
									),
								).toBe(true)
								expect(keys).toHaveLength(0)
								await fill("#vault-new-variable", name)
								await fill("#vault-new-targets", `Catalog.Example\n${hosts[1]}`)
								await click("Save credential")
								await text("The save response was lost.")
								expect(
									await evaluate<string>(`document.getElementById('vault-new-token').value`),
								).toBe(token)
								const original = await until(async () => {
									const [credential] = (await owner.vaults.credentials.list(vault.id)).data
									return credential
								}, "the credential committed before the lost response")
								expect(original.auth).toEqual({
									type: "environment_variable",
									name,
									allowed_hosts: hosts,
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								})
								await click("Save credential")
								await until(
									() =>
										evaluate<boolean>(`document.getElementById('vault-new-token')?.value === ''`),
									"the accepted retry clears the token input",
								)
								expect(keys).toHaveLength(2)
								expect(keys[0]).toBeTruthy()
								expect(keys[1]).toBe(keys[0])
								const snapshot = (await owner.vaults.credentials.list(vault.id)).data
								expect(snapshot).toEqual([original])
								expect(JSON.stringify(snapshot)).not.toContain(token)
								await send("Page.reload")
								const row = await until(
									() =>
										evaluate<string | undefined>(
											`document.getElementById(${JSON.stringify(`vault-credential-${original.id}`)})?.closest('tr')?.innerText`,
										),
									"the saved environment credential after reload",
								)
								for (const value of [name, ...hosts]) {
									expect(row).toContain(value)
								}
								expect(row).not.toContain(token)
							}),
						)
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"keeps a Vault credential retryable, clears its secret on acceptance, and follows erasure receipts in Chrome",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the Vault detail journey.")
		const apiKey = "ck_vault_browser_fixture"
		const key = "credential-browser-fixture"
		const at = "2026-11-27T00:00:00Z"
		const newer = "2026-11-27T00:01:00Z"
		const vaultPath = "/v1/vaults/vlt_browser"
		const server = "https://mcp.linear.app/mcp"
		const destination = `/vaults/vlt_browser?${new URLSearchParams({ connector: "linear", server })}`
		const credentialsPath = `${vaultPath}/credentials`
		const credentialPath = `${credentialsPath}/vcrd_browser`
		let vault = {
			id: "vlt_browser",
			type: "vault",
			display_name: "Vault browser fixture",
			custody: { storing: 0, held: 0, erasing: 0 },
			archived_at: null as string | null,
			created_at: at,
			updated_at: at,
		}
		let credential = {
			id: "vcrd_browser",
			type: "vault_credential",
			vault_id: vault.id,
			display_name: "Workspace static key",
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: [server] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			},
			custody: "held",
			created_at: at,
			updated_at: at,
			archived_at: null,
		}
		let listed = false
		const attempts: Array<string | null> = []
		let writes = 0
		let vaultDeletes = 0
		let credentialDeletes = 0
		let refusedVaultRead = false
		await withDashboard(
			async (input, init) => {
				const request = new Request(input, init)
				expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
				const url = new URL(request.url)
				if (url.pathname === vaultPath) {
					if (request.method === "GET") {
						if (!refusedVaultRead) {
							refusedVaultRead = true
							return Response.json(
								{ error: { type: "authentication_error", message: "Signed out." } },
								{ status: 401 },
							)
						}
						return Response.json(vault)
					}
					if (request.method === "DELETE") {
						vaultDeletes += 1
						return Response.json({ id: vault.id, type: "vault_deleted" })
					}
				}
				if (url.pathname === credentialsPath) {
					if (request.method === "GET") {
						expect(url.searchParams.get("include_archived")).toBe("true")
						return Response.json({ data: listed ? [credential] : [], next_page: null })
					}
					if (request.method === "POST") {
						attempts.push(request.headers.get("idempotency-key"))
						expect(await request.json()).toEqual({
							display_name: credential.display_name,
							auth: { ...credential.auth, token: key },
						})
						if (attempts.length === 1) {
							return Response.json(
								{
									error: {
										type: "service_unavailable",
										message: "Secret storage is temporarily unavailable",
									},
								},
								{ status: 503 },
							)
						}
						listed = true
						return Response.json(credential, { status: 201 })
					}
				}
				if (url.pathname === credentialPath) {
					if (request.method === "POST") {
						writes += 1
						expect(await request.json()).toEqual({ token: "updated-browser-fixture" })
						credential = { ...credential, updated_at: newer }
						return Response.json(credential)
					}
					if (request.method === "DELETE") {
						listed = false
						credentialDeletes += 1
						vault = { ...vault, custody: { storing: 0, held: 0, erasing: 1 } }
						return Response.json({ id: credential.id, type: "vault_credential_deleted" })
					}
				}
				if (url.pathname === "/v1/vaults") {
					return Response.json({ data: [], next_page: null })
				}
				return Response.json(
					{ error: { type: "not_found", message: "Unexpected fixture request" } },
					{ status: 404 },
				)
			},
			(origin) =>
				withChrome(chrome, async ({ evaluate, send }) => {
					const contains = (text: string) =>
						until(
							() => evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(text)})`),
							text,
						)
					const click = (text: string, area = "main") =>
						until(
							() =>
								evaluate<boolean>(
									`Array.from(document.querySelectorAll(${JSON.stringify(area + " button")})).some(button => {
					if (button.disabled || button.textContent.trim() !== ${JSON.stringify(text)}) return false
					button.click()
					return true
				})`,
								),
							text,
						)
					const enter = async (selector: string, value: string) => {
						await until(
							() =>
								evaluate<boolean>(
									`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return false; node.focus(); return true })()`,
								),
							selector,
						)
						await send("Input.insertText", { text: value })
					}
					const fieldValue = (selector: string) =>
						evaluate<string>(`document.querySelector(${JSON.stringify(selector)})?.value`)
					const focused = (selector: string, label: string) =>
						until(
							() =>
								evaluate<boolean>(
									`document.activeElement?.matches(${JSON.stringify(selector)}) && document.activeElement.textContent.trim() === ${JSON.stringify(label)}`,
								),
							`focus on ${label} in ${selector}`,
						)
					try {
						await send("Page.navigate", { url: origin + destination })
						await enter('input[name="key"]', apiKey)
						await click("Sign in")
						await until(() => refusedVaultRead, "the refused Vault read")
						await until(
							() =>
								evaluate<boolean>(
									`location.pathname === "/sign-in" && document.querySelector('input[name="key"]') != null`,
								),
							"sign-in after the expired Vault read",
						)
						expect(
							await evaluate<string>("new URLSearchParams(location.search).get('redirect')"),
						).toBe(destination)
						await enter('input[name="key"]', apiKey)
						await click("Sign in")
						await contains("Vault browser fixture")
						await contains("No credentials in this vault.")
						expect(
							await evaluate<boolean>(
								String.raw`performance.getEntriesByType('resource').some(entry => /legacy-[^/]+\.js$/.test(entry.name))`,
							),
						).toBe(false)
						await enter("#vault-new-name", credential.display_name)
						expect(await fieldValue("#vault-new-connector")).toBe("linear")
						expect(await fieldValue("#vault-new-server")).toBe(server)
						await enter("#vault-new-token", key)
						await click("Save credential")
						await contains("Secret storage is temporarily unavailable")
						expect(await fieldValue("#vault-new-token")).toEqual(key)
						await click("Save credential")
						await contains(credential.display_name)
						expect(attempts[0]).toBeTruthy()
						expect(attempts[1]).toBe(attempts[0])
						expect(await fieldValue("#vault-new-token")).toEqual("")
						expect(await evaluate<string>("document.documentElement.outerHTML")).not.toContain(key)
						await click("Replace token")
						await enter("td input[type=password]", "updated-browser-fixture")
						await click("Save new token")
						await until(
							() => evaluate<boolean>("document.querySelector('td input[type=password]') === null"),
							"the rotated secret form closed",
						)
						expect(writes).toBe(1)
						await click("Delete", "td")
						await contains("Delete this credential?")
						await focused("td button", "Cancel")
						await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" })
						await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" })
						await focused("td button", "Delete")
						expect(credentialDeletes).toBe(0)
						await click("Delete", "td")
						await click("Delete credential")
						await contains("1 secret is still being erased.")
						expect(credentialDeletes).toBe(1)
						vault = { ...vault, updated_at: newer, custody: { storing: 0, held: 0, erasing: 0 } }
						await until(
							() => evaluate<boolean>("!document.body.innerText.includes('still being erased')"),
							"a newer vault read confirmed erasure",
						)
						await click("Delete")
						await focused("main button", "Cancel")
						await click("Cancel")
						await focused("main button", "Delete")
						expect(vaultDeletes).toBe(0)
						await click("Delete")
						await click("Delete vault")
						await until(
							() => evaluate<boolean>("location.pathname === '/vaults'"),
							"deletion returns to the list",
						)
						expect(vaultDeletes).toBe(1)
					} catch (error) {
						const alert = await evaluate<string | undefined>(
							"document.querySelector('[role=alert]')?.textContent",
						)
						throw new Error(
							`Vault browser flow failed after ${attempts.length} POSTs. Alert: ${alert ?? "none"}`,
							{ cause: error },
						)
					}
				}),
			apiKey,
		)
	},
)
