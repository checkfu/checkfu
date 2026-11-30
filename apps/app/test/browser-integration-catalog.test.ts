import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"browses the integration catalog and opens the selected setup in Chrome",
	{ timeout: 90_000, tags: ["acceptance", "browser-integration-catalog"] },
	async ({ task }) => {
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
		const automation = {
			id: "aut_000000000000000000000001",
			name: "Discord assistant",
			status: "active",
			archived_at: null,
		}
		const discord = {
			type: "discord",
			deployment_id: automation.id,
			application_id: "101001001001001001",
			guild_id: "202002002002002002",
			channel_id: "303003003003003003",
			public_key: "11".repeat(32),
		}
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
			if (request.method === "POST") {
				expect(new URL(request.url).pathname).toBe("/v1/inbound_bindings")
				expect(await request.json()).toEqual(discord)
				const id = "inb_000000000000000000000001"
				return Response.json(
					{ id, path: `/v1/incoming/${id}`, type: discord.type, deployment_id: automation.id },
					{ status: 201 },
				)
			}
			expect(request.method).toBe("GET")
			switch (new URL(request.url).pathname) {
				case "/v1/vaults":
					return Response.json({ data: [vault], next_page: null })
				case `/v1/vaults/${vault.id}`:
					return Response.json(vault)
				case "/v1/inbound_bindings":
					return Response.json({ data: [], next_cursor: null })
				case "/v1/deployments":
					return Response.json({ data: [automation], next_page: null })
				default:
					return Response.json({ data: [], next_page: null })
			}
		}
		await withDashboard(
			forward,
			(origin) =>
				withChrome(chrome, async ({ evaluate, send }, browserVersion) => {
					Object.assign(task.meta, { browserVersion })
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
					const browse = async () => {
						await click("Browse catalog")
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
					const openEndpoints = () => send("Page.navigate", { url: origin + "/integrations" })

					await openEndpoints()
					await fill('input[name="key"]', apiKey)
					await click("Sign in", "button")
					await browse()

					await find("Providers", "gemini")
					await until(
						() =>
							evaluate<boolean>(`(() => {
								const row = [...document.querySelectorAll("li")].find(entry => entry.querySelector("h2")?.textContent === "Google Gemini API");
								return row?.textContent.includes("Catalog only") &&
									row.querySelector('a[href$="/catalog/providers/google-gemini.yaml"]') !== null &&
									row.querySelectorAll("a").length === 1;
							})()`),
						"the imported provider and its source",
					)
					await click("Setup available", "button")
					await until(
						() =>
							evaluate<boolean>(
								'document.querySelector("[role=status]")?.textContent === "No matching integrations."',
							),
						"the setup filter excludes catalog-only providers",
					)
					await fill("#integration-search", "anthropic")
					await click("Add Anthropic key")
					await selected("#provider-credential-provider", "anthropic")
					await until(
						() =>
							evaluate<boolean>(
								'document.body.innerText.includes("select it under Model credential")',
							),
						"provider key usage guidance",
					)

					await openEndpoints()
					await browse()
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

					await openEndpoints()
					await browse()
					await find("Triggers", "schedule")
					await until(
						() =>
							evaluate<boolean>(
								`document.querySelector('a[href="/automations/new"]')?.textContent === "Create automation"`,
							),
						"the schedule setup link",
					)
					await fill("#integration-search", "github")
					await click("Add GitHub endpoint")
					await selected("#incoming-source", "github")

					await browse()
					await find("Channels", "discord")
					await click("Add Discord endpoint")
					await selected("#incoming-source", "discord")
					await until(
						() =>
							evaluate<boolean>(
								'document.body.innerText.includes("Use a Discord application you manage.")',
							),
						"Discord application requirements",
					)
					await until(
						() =>
							evaluate<boolean>(`[...document.querySelectorAll("#incoming-automation-id option")].some(option => {
							if (option.textContent !== ${JSON.stringify(automation.name)}) return false;
							const picker = option.parentElement;
							picker.value = option.value;
							picker.dispatchEvent(new Event("change", { bubbles: true }));
							return true;
						})`),
						"choosing the automation by name",
					)
					for (const field of ["application_id", "guild_id", "channel_id", "public_key"] as const) {
						await fill(`#incoming-${field}`, discord[field])
					}
					await click("Create endpoint", "button")
					await until(
						() =>
							evaluate<boolean>(
								'document.body.innerText.includes("Set the Interactions Endpoint URL")',
							),
						"Discord completion instructions",
					)
					expect(
						await evaluate<boolean>('document.getElementById("created-endpoint-secret") === null'),
					).toBe(true)
				}),
			apiKey,
		)
	},
)
