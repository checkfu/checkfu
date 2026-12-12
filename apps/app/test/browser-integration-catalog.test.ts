import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"browses the integration catalog and opens the selected setup in Chrome",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the integration catalog journey.")
		const apiKey = "ck_catalog_browser_fixture"
		const vault = {
			id: "vlt_catalog",
			type: "vault",
			display_name: "Team vault",
			custody: { storing: 0, held: 0, erasing: 0 },
			archived_at: null,
			created_at: "2026-11-30T00:00:00Z",
			updated_at: "2026-11-30T00:00:00Z",
		}
		const olderVault = { ...vault, id: "vlt_older", display_name: "Earlier vault" }
		const vaultPage = "older-vault-page"
		let refuseVaultList = false
		let writes = 0
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const url = new URL(request.url)
			expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
			if (request.method !== "GET") {
				writes++
				return new Response(null, { status: 405 })
			}
			switch (url.pathname) {
				case "/v1/vaults":
					if (refuseVaultList) {
						return new Response(null, { status: 401 })
					}
					return url.searchParams.get("page") === vaultPage
						? Response.json({ data: [olderVault], next_page: null })
						: Response.json({ data: [vault], next_page: vaultPage })
				case `/v1/vaults/${vault.id}`:
					return Response.json(vault)
				default:
					return Response.json({ data: [], next_page: null })
			}
		}
		await withDashboard(
			forward,
			(origin) =>
				withChrome(chrome, async ({ evaluate, send }) => {
					const click = (name: string, selector = "a, button") =>
						until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(control => {
									if (control.disabled || (control.getAttribute("aria-label") ?? control.textContent.trim()) !== ${JSON.stringify(name)}) return false;
									control.click();
									return true;
								})`),
							name,
						)
					const fill = async (selector: string, value: string) => {
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const input = document.querySelector(${JSON.stringify(selector)});
									if (!input || input.disabled) return false;
									input.focus();
									input.select();
									return true;
								})()`),
							selector,
						)
						await send("Input.insertText", { text: value })
					}
					const selected = (selector: string, value: string) =>
						until(
							() =>
								evaluate<boolean>(
									`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`,
								),
							`${value} selected in ${selector}`,
						)
					const openCatalog = async () => {
						await send("Page.navigate", { url: origin + "/integrations?view=catalog" })
						await until(
							() =>
								evaluate<boolean>(
									'document.querySelector("h1")?.textContent === "Integration catalog"',
								),
							"the catalog screen",
						)
					}
					const find = async (category: string, term: string) => {
						await click(category, "button")
						await fill("#integration-search", term)
					}
					const filters = (query: string, category: string, setup: boolean) =>
						until(
							() =>
								evaluate<boolean>(`(() => {
								const buttons = [...document.querySelectorAll('[aria-label="Integration type"] button')]
								return document.getElementById("integration-search")?.value === ${JSON.stringify(query)} &&
									buttons.find(button => button.textContent === ${JSON.stringify(category)})?.getAttribute("aria-pressed") === "true" &&
									buttons.find(button => button.textContent === "Setup available")?.getAttribute("aria-pressed") === ${JSON.stringify(String(setup))}
							})()`),
							`catalog filters for ${category}`,
						)

					await send("Page.navigate", { url: origin + "/integrations?view=catalog" })
					await fill('input[name="key"]', apiKey)
					await click("Sign in", "button")
					await filters("", "All", false)
					expect(
						await evaluate<boolean>(
							`[...document.querySelectorAll('nav[aria-label="Main"] a')].some(link =>
								link.textContent.trim() === "Integrations" && link.getAttribute("aria-current") === "page")`,
						),
					).toBe(true)
					await send("Emulation.setDeviceMetricsOverride", {
						width: 390,
						height: 844,
						deviceScaleFactor: 1,
						mobile: false,
					})
					await until(
						() =>
							evaluate<boolean>(`(() => {
								const setup = document.querySelector('section[aria-labelledby="integration-setup-results"]')
								const reference = document.querySelector('section[aria-labelledby="integration-reference-results"]')
								if (!setup || !reference) return false
								const firstAction = [...setup.querySelectorAll('a')].find(link => link.matches('[href^="/"]'))
								return setup.compareDocumentPosition(reference) & Node.DOCUMENT_POSITION_FOLLOWING &&
									firstAction?.getBoundingClientRect().bottom <= innerHeight &&
									reference.querySelector('li') !== null && !reference.querySelector('a')
							})()`),
						"the setup actions come before the reference entries and an action is visible immediately",
					)
					await send("Emulation.clearDeviceMetricsOverride")

					await find("Providers", "gemini")
					const hasProviderReference = () =>
						evaluate<boolean>(`(() => {
								const row = [...document.querySelectorAll('[aria-labelledby="integration-reference-results"] li')]
									.find(entry => entry.querySelector("h3")?.textContent === "Google Gemini API");
								return row?.textContent.includes("Catalog only") && !row.querySelector("a");
							})()`)
					await until(hasProviderReference, "the catalog-only provider without a setup action")
					await click("Setup available", "button")
					await until(
						() =>
							evaluate<boolean>(
								'document.querySelector("[role=status]")?.textContent === "No matching integrations."',
							),
						"the setup filter excludes catalog-only providers",
					)
					await click("Show catalog matches", "button")
					await filters("gemini", "Providers", false)
					await until(
						hasProviderReference,
						"the exact reference result returns with the same category and search",
					)
					expect(writes).toBe(0)
					await click("Setup available", "button")
					await fill("#integration-search", "anthropic")
					await click("Add Anthropic key")
					await selected("#provider-credential-provider", "anthropic")
					const newestVaults = "/vaults?provider=anthropic#provider-credentials"
					const olderVaults = `/vaults?page=${vaultPage}&provider=anthropic#provider-credentials`
					const at = (path: string) =>
						until(
							() =>
								evaluate<boolean>(
									`location.pathname + location.search + location.hash === ${JSON.stringify(path)}`,
								),
							path,
						)
					await at(newestVaults)
					await evaluate<void>(`history.back()`)
					await filters("anthropic", "Providers", true)
					const providerCatalog = await evaluate<string>(`location.pathname + location.search`)
					await evaluate<void>(`history.forward()`)
					await at(newestVaults)
					await selected("#provider-credential-provider", "anthropic")
					expect(writes).toBe(0)
					await click("Older", "a")
					await at(olderVaults)
					await selected("#provider-credential-provider", "anthropic")
					await click("Newest", "a")
					await at(newestVaults)
					await selected("#provider-credential-provider", "anthropic")
					refuseVaultList = true
					await send("Page.navigate", { url: origin + olderVaults })
					await until(
						() =>
							evaluate<boolean>(
								`location.pathname === "/sign-in" && new URLSearchParams(location.search).get("redirect") === ${JSON.stringify(olderVaults)}`,
							),
						"the sign-in link retains the provider, page and section",
					)
					refuseVaultList = false
					await fill('input[name="key"]', apiKey)
					await click("Sign in", "button")
					await at(olderVaults)
					await selected("#provider-credential-provider", "anthropic")
					await until(
						() =>
							evaluate<boolean>(
								'document.body.innerText.includes("select it under Model credential")',
							),
						"provider key usage guidance",
					)
					await send("Page.navigate", { url: origin + "/vaults?provider=other" })
					await selected("#provider-credential-provider", "openai")
					await click("Older", "a")
					await at(`/vaults?page=${vaultPage}`)
					await selected("#provider-credential-provider", "openai")

					await send("Page.navigate", { url: origin + providerCatalog })
					await filters("anthropic", "Providers", true)
					await click("All", "button")
					await click("Setup available", "button")
					await evaluate<void>(`(() => {
						const input = document.getElementById("integration-search")
						input.value = ""
						input.dispatchEvent(new Event("input", { bubbles: true }))
					})()`)
					await filters("", "All", false)
					await at("/integrations?view=catalog")
					await send("Page.navigate", {
						url: origin + "/integrations?view=catalog&category=unknown&q=linear&setup=unknown",
					})
					await filters("linear", "All", false)
					expect(writes).toBe(0)

					await openCatalog()
					await find("Connectors", "linear")
					await click("Choose a vault for Linear MCP")
					await click(vault.display_name)
					await selected('select[id^="oauth-"][id$="-connector"]', "linear")
					await selected("#vault-new-connector", "linear")
					await until(
						() =>
							evaluate<boolean>(
								'document.body.innerText.includes("Save the Linear connection here.")',
							),
						"connection usage guidance",
					)

					await openCatalog()
					await find("Connectors", "clockify")
					await click("Set up Clockify MCP")
					await until(
						() =>
							evaluate<boolean>(
								`document.querySelector('ul[aria-label="MCP authentication"]')?.textContent.includes("X-Api-Key") === true`,
							),
						"the scoped Clockify API-key header guidance",
					)
					await until(
						() =>
							evaluate<boolean>(`[...document.querySelectorAll("a")].some(link =>
								link.textContent === "Use in new agent" &&
								new URL(link.href).searchParams.get("server") === "https://api.clockify.me/mcp-server/mcp" &&
								[...new URL(link.href).searchParams.keys()].length === 1
							)`),
						"the Clockify agent setup link containing only the MCP address",
					)

					await openCatalog()
					await find("Connectors", "workable")
					await click("Set up Workable MCP")
					await until(
						() =>
							evaluate<boolean>(
								`document.querySelector('ul[aria-label="MCP authentication"]')?.textContent.includes("until Workable Support adds it") === true`,
							),
						"the Workable OAuth callback requirement",
					)

					await openCatalog()
					await find("Connectors", "freshservice")
					await click("Set up Freshservice MCP")
					await until(
						() =>
							evaluate<boolean>(`(() => {
							const copy = document.querySelector('ul[aria-label="MCP authentication"]')?.textContent ?? "";
							return copy.includes("Growth, Pro, and Enterprise") &&
								copy.includes("Freshworks Developer account") && copy.includes("clients without OAuth");
						})()`),
						"Freshservice plan, developer account and individual key setup",
					)
					await fill("#catalog-mcp-subdomain", "fixture")
					await until(
						() =>
							evaluate<boolean>(`[...document.querySelectorAll("a")].some(link =>
							link.textContent === "Use in new agent" &&
							new URL(link.href).searchParams.get("server") === "https://fixture.freshservice.com/mcp" &&
							[...new URL(link.href).searchParams.keys()].length === 1
						)`),
						"the Freshservice agent setup link carrying only the tenant MCP address",
					)
					expect(writes).toBe(0)
				}),
			apiKey,
		)
	},
)
