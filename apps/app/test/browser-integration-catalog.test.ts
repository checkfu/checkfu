import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const endpointStamps = {
	metadata: {},
	created_at: "2026-01-01T00:00:00.000Z",
	updated_at: "2026-01-01T00:00:00.000Z",
}

it.skipIf(!required && !chrome)(
	"browses the integration catalog and opens the selected setup in Chrome",
	{ timeout: 90_000, tags: ["acceptance"] },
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
		const olderVault = { ...vault, id: "vlt_older", display_name: "Earlier vault" }
		const vaultPage = "older-vault-page"
		let refuseVaultList = false
		const automation = {
			id: "aut_000000000000000000000001",
			name: "Discord assistant",
			status: "active",
			archived_at: null,
		}
		const duplicate = {
			...automation,
			id: "aut_000000000000000000000002",
			name: "Discord  assistant",
		}
		const suffix = ` · ${duplicate.id}`
		const lookalike = {
			...automation,
			id: "aut_000000000000000000000005",
			name: automation.name + suffix,
		}
		const archived = {
			...automation,
			id: "aut_000000000000000000000003",
			name: "Archived assistant",
			archived_at: "2026-11-30T00:00:00Z",
		}
		const paused = {
			...automation,
			id: "aut_000000000000000000000004",
			name: "Paused assistant",
			status: "paused",
		}
		const continuations: Array<string> = []
		const discord = {
			type: "discord",
			automation_id: automation.id,
			application_id: "101001001001001001",
			guild_id: "202002002002002002",
			channel_id: "303003003003003003",
			public_key: "11".repeat(32),
		}
		const createdId = "inb_000000000000000000000001"
		const savedId = "inb_000000000000000000000002"
		const otherEndpointId = "inb_000000000000000000000000"
		const inventoryCursor = "inb_000000000000000000000001"
		let inventoryContinuations = 0
		let mixedInventory = false
		let writes = 0
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const url = new URL(request.url)
			expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
			if (request.method === "POST") {
				writes++
				expect(url.pathname).toBe("/v1/inbound_bindings")
				const body = await request.json()
				if (body.automation_id === duplicate.id) {
					expect(body).toEqual({ ...discord, automation_id: duplicate.id })
					return new Response(null, { status: 404 })
				}
				expect(body).toEqual(discord)
				return Response.json(
					{
						id: createdId,
						path: `/v1/incoming/${createdId}`,
						type: discord.type,
						automation_id: automation.id,
						...endpointStamps,
					},
					{ status: 201 },
				)
			}
			expect(request.method).toBe("GET")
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
				case "/v1/inbound_bindings":
					if (url.searchParams.get("page") === null) {
						return Response.json({
							data: mixedInventory
								? [
										{
											id: otherEndpointId,
											path: `/v1/incoming/${otherEndpointId}`,
											type: "webhook",
											automation_id: duplicate.id,
											...endpointStamps,
										},
									]
								: [],
							next_page: inventoryCursor,
						})
					}
					expect(url.searchParams.get("page")).toBe(inventoryCursor)
					inventoryContinuations += 1
					return inventoryContinuations === 1
						? new Response(null, { status: 503 })
						: Response.json({
								data: [
									{
										id: savedId,
										path: `/v1/incoming/${savedId}`,
										type: "webhook",
										automation_id: automation.id,
										...endpointStamps,
									},
								],
								next_page: null,
							})
				case "/v1/automations": {
					const page = url.searchParams.get("page")
					if (page === null) {
						return mixedInventory
							? Response.json({ data: [automation, duplicate], next_page: null })
							: Response.json({ data: [archived], next_page: "second" })
					}
					continuations.push(page)
					if (page === "second") {
						return continuations.length === 1
							? new Response(null, { status: 503 })
							: Response.json({ data: [duplicate, paused], next_page: "third" })
					}
					expect(page).toBe("third")
					return Response.json({ data: [automation, lookalike], next_page: "third" })
				}
				default:
					return Response.json({ data: [], next_page: null })
			}
		}
		await withDashboard(
			forward,
			(origin) =>
				withChrome(chrome, async ({ evaluate, send }, browserVersion) => {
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
					const chooseDestination = (id: string, label: string) =>
						until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll("#incoming-automation-id option")].some(option => {
									if (option.value !== ${JSON.stringify(id)} || option.textContent !== ${JSON.stringify(label)}) return false;
									const picker = option.parentElement;
									picker.value = option.value;
									picker.dispatchEvent(new Event("change", { bubbles: true }));
									return true;
								})`),
							label,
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
					const openEndpoints = () => send("Page.navigate", { url: origin + "/integrations" })

					await openEndpoints()
					await fill('input[name="key"]', apiKey)
					await click("Sign in", "button")
					const noEndpoints = () =>
						evaluate<boolean>('document.body.innerText.includes("No incoming endpoints.")')
					await until(
						() =>
							evaluate<boolean>(
								'[...document.querySelectorAll("button")].some(button => button.textContent === "More endpoints")',
							),
						"an empty page that can continue",
					)
					expect(await noEndpoints()).toBe(false)
					await click("More endpoints", "button")
					await until(
						() =>
							evaluate<boolean>(
								'[...document.querySelectorAll("button")].some(button => button.textContent === "Retry loading endpoints")',
							),
						"a retry for the failed endpoint page",
					)
					expect(await noEndpoints()).toBe(false)
					await click("Retry loading endpoints", "button")
					await until(
						() =>
							evaluate<boolean>(
								`document.getElementById(${JSON.stringify(savedId + "-endpoint-url")}) !== null`,
							),
						"the endpoint from a later page",
					)
					expect(inventoryContinuations).toBe(2)
					await click("Integrations", 'nav[aria-label="Main"] a')
					await filters("", "All", false)
					expect(
						await evaluate<boolean>(
							`[...document.querySelectorAll('nav[aria-label="Main"] a')].some(link =>
								link.textContent.trim() === "Integrations" && link.getAttribute("aria-current") === "page")`,
						),
					).toBe(true)
					await click("Incoming endpoints", "a")
					await until(
						() =>
							evaluate<boolean>(
								`location.search === "" && document.querySelector("#incoming-automation-id") !== null`,
							),
						"the incoming endpoint setup",
					)
					await send("Emulation.setDeviceMetricsOverride", {
						width: 390,
						height: 844,
						deviceScaleFactor: 1,
						mobile: false,
					})
					await browse()
					await filters("", "All", false)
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

					await openEndpoints()
					await browse()
					await find("Connectors", "workable")
					await click("Set up Workable MCP")
					await until(
						() =>
							evaluate<boolean>(
								`document.querySelector('ul[aria-label="MCP authentication"]')?.textContent.includes("until Workable Support adds it") === true`,
							),
						"the Workable OAuth callback requirement",
					)

					await openEndpoints()
					await browse()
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

					await openEndpoints()
					await browse()
					await find("Triggers", "schedule")
					await click("Create scheduled automation", "a")
					await until(
						() =>
							evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Trigger"] button')].some(
							button => button.textContent.trim() === "On a schedule" && button.getAttribute("aria-pressed") === "true"
						) && Boolean(document.querySelector("#automation-expression"))`),
						"the scheduled Automation draft",
					)
					expect(writes).toBe(0)
					await evaluate<void>("history.back()")
					await filters("schedule", "Triggers", false)
					await fill("#integration-search", "github")
					await click("Add GitHub endpoint")
					await selected("#incoming-source", "github")

					await browse()
					await find("Triggers", "typeform")
					await click("Add Typeform endpoint")
					await selected("#incoming-event", "form_response")
					await until(
						() =>
							evaluate<boolean>('Boolean(document.querySelector("input[name=source_account]"))'),
						"Typeform's source account field",
					)
					await click("Create an on-demand automation", "a")
					await until(
						() =>
							evaluate<boolean>(
								'document.body.innerText.includes("Configure the webhook run, then connect.")',
							),
						"Typeform's on-demand Automation setup",
					)
					await click("Endpoint setup", "a")
					await browse()
					await find("Triggers", "goto webinar")
					await click("Add GoTo Webinar endpoint")
					await selected("#incoming-event", "registrant.joined")
					const organizer = 'input[name="source_account"]'
					await fill(organizer, "9223372036854775807")
					await until(
						() =>
							evaluate<boolean>(
								`document.querySelector(${JSON.stringify(organizer)})?.value === "9223372036854775807"`,
							),
						"the signed account identifier entered as text",
					)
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
					expect(continuations).toEqual([])
					await click("Load more automations", "button")
					await click("Retry loading automations", "button")
					await chooseDestination(duplicate.id, duplicate.name)
					await click("Load more automations", "button")
					await until(
						() =>
							evaluate<boolean>(`[...document.querySelectorAll("#incoming-automation-id option")].some(
								option => option.value === ${JSON.stringify(duplicate.id)} &&
									option.textContent === ${JSON.stringify(automation.name + suffix + suffix)} &&
									option.parentElement.value === option.value
							)`),
						"the disambiguated selection survives paging",
					)
					expect(
						await evaluate<Array<string>>(
							'[...document.querySelectorAll("#incoming-automation-id option")].map(option => option.value)',
						),
					).toEqual(["", duplicate.id, automation.id, lookalike.id])
					expect(
						await evaluate<boolean>(
							'[...document.querySelectorAll("button")].some(button => button.textContent === "Load more automations")',
						),
					).toBe(false)
					expect(continuations).toEqual(["second", "second", "third"])
					for (const field of ["application_id", "guild_id", "channel_id", "public_key"] as const) {
						await fill(`#incoming-${field}`, discord[field])
					}
					await click("Create endpoint", "button")
					await until(
						() =>
							evaluate<boolean>(
								'document.body.innerText.includes("The selected automation is unavailable.")',
							),
						"an unavailable destination gives a recovery action",
					)
					await selected("#incoming-automation-id", duplicate.id)
					await chooseDestination(automation.id, `${automation.name} · ${automation.id}`)
					await click("Create endpoint", "button")
					await until(
						() =>
							evaluate<boolean>(`(() => {
								const url = document.getElementById("created-endpoint-url");
								const receipt = url?.closest("section");
								return receipt?.querySelector("h2")?.textContent === "Discord endpoint created" &&
									url.value === ${JSON.stringify(`https://api.test/v1/incoming/${createdId}`)} &&
									receipt.innerText.includes("Interactions Endpoint URL") &&
									receipt.innerText.includes("/checkfu");
							})()`),
						"the created Discord endpoint URL and setup instructions",
					)
					expect(
						await evaluate<boolean>('document.getElementById("created-endpoint-secret") === null'),
					).toBe(true)

					mixedInventory = true
					await send("Page.navigate", {
						url: origin + `/integrations?source=discord&automation=${automation.id}`,
					})
					await selected("#incoming-automation-id", automation.id)
					const endpointIds = () =>
						evaluate<
							Array<string>
						>(`[...document.querySelectorAll('section[aria-label="Incoming endpoints"] input[readonly]')]
							.map(input => input.id.replace('-endpoint-url', ''))`)
					await until(
						() =>
							evaluate<boolean>(`[...document.querySelectorAll('section[aria-label="Incoming endpoints"] button')]
								.some(button => button.textContent === 'More endpoints')`),
						"the first page of the selected Automation's endpoints",
					)
					expect(await endpointIds()).toEqual([])
					expect(await noEndpoints()).toBe(false)
					await click("More endpoints", "button")
					await until(
						async () => (await endpointIds()).includes(savedId),
						"the selected Automation's endpoint",
					)
					expect(await endpointIds()).toEqual([savedId])

					await fill("#incoming-application_id", discord.application_id)
					const scopePressed = () =>
						evaluate<string | null>(
							`[...document.querySelectorAll('section[aria-label="Incoming endpoints"] button')]
								.find(button => button.textContent === 'This automation only')?.getAttribute('aria-pressed') ?? null`,
						)
					expect(await scopePressed()).toBe("true")
					await click("This automation only", "button")
					expect(await scopePressed()).toBe("false")
					expect(await endpointIds()).toEqual([otherEndpointId, savedId])
					await click("This automation only", "button")
					expect(await endpointIds()).toEqual([savedId])
					await selected("#incoming-application_id", discord.application_id)
					await selected("#incoming-automation-id", automation.id)
					expect(writes).toBe(2)
				}),
			apiKey,
		)
	},
)

it.skipIf(!required && !chrome)(
	"recovers from an uncertain endpoint create before deliberately replacing it",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to verify endpoint recovery in Chrome.")
		const apiKey = "ck_incoming_recovery_fixture"
		const publicApiUrl = "https://api.example.test"
		const automation = {
			id: "aut_000000000000000000000001",
			name: "Issue triage",
			status: "active",
			archived_at: null,
		}
		const binding = (sequence: number) => {
			const id = `inb_${String(sequence).padStart(24, "0")}`
			return {
				id,
				path: `/v1/incoming/${id}`,
				type: "github",
				automation_id: automation.id,
				...endpointStamps,
			}
		}
		const lost = binding(1)
		const incomplete = binding(2)
		const independent = binding(3)
		const replacement = binding(4)
		const later = binding(5)
		const signingSecret = "fixture_replacement_signing_secret"
		const inventory = new Map<string, ReturnType<typeof binding>>()
		let showInventory = false
		let reads = 0
		let creates = 0
		const revoked: Array<string> = []
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
			const { pathname } = new URL(request.url)
			if (pathname === "/v1/inbound_bindings" && request.method === "POST") {
				expect(await request.json()).toMatchObject({
					type: "github",
					automation_id: automation.id,
					repository_id: "1234",
				})
				switch (++creates) {
					case 1:
						return Response.json({ error: { message: "Request refused" } }, { status: 400 })
					case 2:
						inventory.set(lost.id, lost)
						return new Response(null, { status: 502 })
					case 3:
						inventory.set(incomplete.id, incomplete)
						return Response.json(incomplete, { status: 201 })
					case 4:
						inventory.set(replacement.id, replacement)
						return Response.json({ ...replacement, signing_secret: signingSecret }, { status: 201 })
					case 5:
						inventory.set(later.id, later)
						return new Response(null, { status: 502 })
					default:
						throw new Error("Unexpected extra endpoint create.")
				}
			}
			if (request.method === "DELETE" && pathname.startsWith("/v1/inbound_bindings/")) {
				const id = pathname.slice("/v1/inbound_bindings/".length)
				revoked.push(id)
				inventory.delete(id)
				return Response.json({ id, type: "inbound_binding_deleted" })
			}
			if (pathname === "/v1/inbound_bindings") {
				reads++
				return Response.json({
					data: showInventory ? [...inventory.values()] : [],
					next_page: null,
				})
			}
			if (pathname === `/v1/automations/${automation.id}`) {
				return Response.json(automation)
			}
			return Response.json({
				data: pathname === "/v1/automations" ? [automation] : [],
				next_page: null,
			})
		}

		await withDashboard(
			forward,
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { evaluate, send } = browser
					const click = (label: string) =>
						until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll("button")].some(button => {
									if (button.matches(":disabled") || button.textContent.trim() !== ${JSON.stringify(label)}) return false
									button.click()
									return true
								})`),
							label,
						)
					const contains = (text: string) =>
						until(
							() => evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(text)})`),
							text,
						)
					const inventoryHas = (id: string) =>
						until(
							() =>
								evaluate<boolean>(
									`Boolean(document.querySelector(${JSON.stringify(`#${id}-endpoint-url`)}))`,
								),
							`the inventory row for ${id}`,
						)
					await send("Emulation.setDeviceMetricsOverride", {
						width: 390,
						height: 680,
						deviceScaleFactor: 1,
						mobile: false,
					})
					await send("Page.addScriptToEvaluateOnNewDocument", {
						source: `(() => {
							window.copies = []
							Object.defineProperty(navigator, 'clipboard', { value: {
								async writeText(text) {
									if (window.refuseClipboard) throw new Error("Clipboard denied")
									window.copies.push(text)
								}
							} })
						})()`,
					})
					await send("Page.navigate", {
						url: `${origin}/integrations?source=github&automation=${automation.id}`,
					})
					await enterDashboardKey(browser, apiKey)
					await click("Sign in")
					const fillRepository = async () => {
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const field = document.querySelector("#incoming-repository_id")
									if (!field) return false
									field.focus()
									return document.activeElement === field
								})()`),
							"the repository field",
						)
						await send("Input.insertText", { text: "1234" })
					}
					await fillRepository()
					await click("Create endpoint")
					await contains("The integration request failed (400).")
					expect(creates).toBe(1)
					expect(inventory.size).toBe(0)

					await click("Create endpoint")
					await contains("Endpoint creation outcome is unknown.")
					expect(
						await evaluate<boolean>(
							'[...document.querySelectorAll("[role=alert]")].some(alert => alert.textContent.includes("Endpoint creation outcome is unknown."))',
						),
					).toBe(true)
					expect(
						await evaluate<string>('document.querySelector("#incoming-repository_id").value'),
					).toBe("1234")
					expect(
						await evaluate<boolean>(
							'document.querySelector("form button[type=submit]").matches(":disabled")',
						),
					).toBe(true)
					expect(creates).toBe(2)
					inventory.set(independent.id, independent)
					showInventory = true
					const before = reads
					await click("Refresh endpoint list")
					await inventoryHas(lost.id)
					await inventoryHas(independent.id)
					expect(reads).toBeGreaterThan(before)
					expect(creates).toBe(2)
					expect(revoked).toEqual([])

					await click("Allow replacement")
					expect(creates).toBe(2)
					await click("Create endpoint")
					await contains(`The reply identified endpoint ${incomplete.id}.`)
					await inventoryHas(incomplete.id)
					expect(creates).toBe(3)
					expect(
						await evaluate<boolean>('document.querySelector("#created-endpoint-secret") === null'),
					).toBe(true)
					await until(
						() =>
							evaluate<boolean>(`(() => {
								const endpoint = document.getElementById(${JSON.stringify(incomplete.id)})
								const revoke = endpoint?.querySelector("button")
								if (revoke?.textContent.trim() !== "Revoke") return false
								revoke.click()
								return true
							})()`),
						"the revoke control for the identified endpoint",
					)
					await click("Revoke endpoint")
					await until(() => revoked.length === 1, "the chosen revocation")
					expect(revoked).toEqual([incomplete.id])
					expect(inventory.has(independent.id)).toBe(true)

					await click("Allow replacement")
					expect(creates).toBe(3)
					await click("Create endpoint")
					await contains("GitHub endpoint created")
					await until(
						() =>
							evaluate<boolean>(`document.activeElement?.matches("section h2") &&
							document.activeElement.textContent === "GitHub endpoint created"`),
						"keyboard focus on the new endpoint receipt",
					)
					const endpointUrl = new URL(replacement.path, publicApiUrl).href
					expect(
						await evaluate<string>('document.getElementById("created-endpoint-url").value'),
					).toBe(endpointUrl)
					const copy = async (label: string) => {
						await evaluate<void>(`document.querySelector('#created-endpoint-url').closest('section')
							.querySelector('button[aria-label="${label}"]').focus()`)
						const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
						await send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" })
						await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" })
					}
					await evaluate<void>("window.refuseClipboard = true")
					await copy("Copy endpoint URL")
					await contains("Could not copy. Select and copy the text manually.")
					expect(await evaluate<ReadonlyArray<string>>("window.copies")).toEqual([])
					await evaluate<void>("window.refuseClipboard = false")
					await copy("Copy endpoint URL")
					await until(
						() => evaluate<boolean>(`window.copies[0] === ${JSON.stringify(endpointUrl)}`),
						"the generated URL copied to the clipboard",
					)
					await copy("Copy signing secret")
					await until(
						() => evaluate<boolean>("window.copies.length === 2"),
						"the signing secret copied to the clipboard",
					)
					expect(
						await evaluate<string>('document.querySelector("#created-endpoint-secret").value'),
					).toBe(signingSecret)
					expect(await evaluate<ReadonlyArray<string>>("window.copies")).toEqual([
						endpointUrl,
						signingSecret,
					])
					expect(
						await evaluate<boolean>(
							'document.querySelector("form button[type=submit]").matches(":disabled")',
						),
					).toBe(true)
					expect(creates).toBe(4)
					await click("Done")
					await until(
						() =>
							evaluate<boolean>(
								`document.activeElement?.matches('section[aria-label="Incoming endpoints"] h2')`,
							),
						"keyboard focus back on the saved endpoint inventory",
					)
					await inventoryHas(replacement.id)
					expect(
						await evaluate<boolean>(`document.querySelector(
							'#created-endpoint-secret, button[aria-label="Copy signing secret"]'
						) === null`),
					).toBe(true)
					await fillRepository()
					await click("Create endpoint")
					await contains("Endpoint creation outcome is unknown.")
					expect(
						await evaluate<boolean>('document.querySelector("#created-endpoint-secret") === null'),
					).toBe(true)
					expect(creates).toBe(5)
				}),
			apiKey,
			publicApiUrl,
		)
	},
)
