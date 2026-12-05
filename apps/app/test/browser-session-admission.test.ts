import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { CreateSessionBody } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openSessionOptions, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const decodeCreate = Schema.decodeUnknownSync(CreateSessionBody)

it.skipIf(!required && !chrome)(
	"keeps a Session draft while choosing or creating workspace resources and validates pinned Skills",
	{
		timeout: 75_000,
		tags: [
			"acceptance",
			"browser-session-admission",
			"browser-environment-handoff",
			"browser-session-inline-setup",
		],
	},
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to the Chrome executable for this verification.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === "fixture"),
				)
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await client.waitForPending(
							await client.agents.create({ name: "Source reviewer", model: "fixture" }),
						)
						for (const description of ["Read incoming records", "Review saved records"]) {
							await client.waitForPending(
								await client.environments.create({ name: "Review workspace", description }),
							)
						}
						const [defaultEnvironment, environment] = (await client.environments.list()).data
						assert.ok(defaultEnvironment && environment)
						expect(environment.name).toBe(defaultEnvironment.name)
						const memory = await client.waitForPending(
							await client.memoryStores.create({ name: "Shared notes" }),
						)
						const source = "value\n42\n// café 🧪\n"
						const input = await client.artifacts.create({
							name: "Source input",
							files: [{ path: "input.csv", content: source }],
						})
						const skillFile = {
							path: "SKILL.md",
							content:
								"---\nname: source-review\ndescription: Review the mounted source.\n---\n\nKeep its original bytes.",
						}
						const skill = await client.artifacts.create({
							name: "Source skill",
							files: [skillFile],
						})
						await client.artifacts.versions.create(skill.id, {
							version: 1,
							files: [{ path: "notes.txt", content: "The new version no longer defines a skill." }],
						})
						const malformed = await client.artifacts.create({
							name: "Malformed skill",
							files: [{ path: "SKILL.md", content: "This file does not have frontmatter." }],
						})

						const requests: Array<{ input: CreateSessionBody; status: number }> = []
						const manifestReads: Array<string> = []
						const skillReads: Array<string> = []
						let sessionPosts = 0
						let automationPosts = 0
						let loseAgentResponse = true
						let refuseAgentRetry = true
						let paginateAgents = false
						const agentWrites: Array<{ key: string | null; status: number }> = []
						const observe: typeof globalThis.fetch = async (input, init) => {
							const request =
								typeof input === "object" && "method" in input ? input : new Request(input, init)
							const url = new URL(request.url)
							const path = url.pathname
							if (paginateAgents && request.method === "GET" && path === "/v1/agents") {
								url.searchParams.set("limit", "1")
								return apiFetch(new Request(url, request))
							}
							if (request.method === "GET" && /\/artifacts\/[^/]+\/skill$/u.test(path)) {
								skillReads.push(path + url.search)
							}
							if (request.method === "GET" && /\/artifacts\/[^/]+\/versions\/\d+$/u.test(path)) {
								manifestReads.push(path)
							}
							if (request.method === "POST" && path === "/v1/automations") {
								automationPosts++
							}
							const creatingAgent = request.method === "POST" && path === "/v1/agents"
							const key = request.headers.get("idempotency-key")
							if (creatingAgent && !loseAgentResponse && refuseAgentRetry) {
								refuseAgentRetry = false
								agentWrites.push({ key, status: 403 })
								return Response.json(
									{
										error: {
											type: "permission_error",
											message: "Agent creation was temporarily refused.",
										},
									},
									{ status: 403 },
								)
							}
							const creating = request.method === "POST" && path === "/v1/sessions"
							if (creating) {
								sessionPosts++
							}
							const body = creating ? decodeCreate(await request.clone().json()) : undefined
							const response = await apiFetch(input, init)
							if (creatingAgent) {
								agentWrites.push({ key, status: response.status })
								if (response.ok && loseAgentResponse) {
									loseAgentResponse = false
									await response.body?.cancel()
									throw new TypeError("Connection interrupted after the Agent was accepted.")
								}
							}
							if (body !== undefined) {
								requests.push({ input: body, status: response.status })
							}
							return response
						}
						await withDashboard(observe, (origin) =>
							withChrome(chrome, async ({ send, evaluate }) => {
								const contains = (text: string) =>
									until(
										() =>
											evaluate<boolean>(
												`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`,
											),
										text,
									)
								const control = (label: string, index = 0) =>
									`Array.from(document.querySelectorAll('label')).filter(label => label.textContent.trim() === ${JSON.stringify(label)})[${index}]?.control`
								const fill = async (label: string, text: string, index = 0) => {
									await until(
										() =>
											evaluate<boolean>(
												`(() => { const field = ${control(label, index)}; if (!field) return false; field.focus(); field.select(); return true })()`,
											),
										label,
									)
									await send("Input.insertText", { text })
									await until(
										() =>
											evaluate<boolean>(
												`${control(label, index)}?.value === ${JSON.stringify(text)}`,
											),
										label + " value",
									)
								}
								const choose = (label: string, text: string) =>
									until(
										() =>
											evaluate<boolean>(
												`(() => { const field = ${control(label)}; const option = Array.from(field?.options ?? []).find(option => option.textContent.trim() === ${JSON.stringify(text)}); if (!option) return false; field.value = option.value; field.dispatchEvent(new Event('change', { bubbles: true })); return true })()`,
											),
										label + " choice",
									)
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(
												`Array.from(document.querySelectorAll('button')).some(button => { if (button.textContent.trim() !== ${JSON.stringify(label)} || button.disabled) return false; button.click(); return true })`,
											),
										label,
									)
								await send("Page.navigate", { url: origin + `/environments/${environment.id}` })
								await enterDashboardKey({ evaluate, send }, TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('a')].some(link => {
										if (link.textContent.trim() !== 'Start session') return false
										link.click()
										return true
									})`),
									"Start session from the saved Environment",
								)
								await contains("New session")
								await until(
									() =>
										evaluate<boolean>(
											`${control("Environment")}?.value === ${JSON.stringify(environment.id)}`,
										),
									"the exact non-default Environment selected by the link",
								)
								const title = "Review café sources"
								const task = "  Read the mounted input.\nKeep the exact values. 🧪\n"
								const instructions = "Use these notes only as reference."
								await openSessionOptions(evaluate)
								await fill("Title", title)
								await fill("Task", task)
								await click("Memory store")
								await choose("Store", "Shared notes")
								await choose("Access", "Read only")
								await fill("Instructions", instructions)
								await click("Artifact files")
								await choose("Artifact", "Source input (v1) · " + input.id)
								await fill("Version", "1")
								await fill("Mount directory", "review")
								await click("Skill")
								const startDisabled = () =>
									evaluate<boolean>(`[...document.querySelectorAll('button')]
										.find(button => button.textContent.trim() === "Start session")?.disabled`)
								const preflight = async (text: string) => {
									await contains(text)
									expect(await startDisabled()).toBe(true)
								}
								expect(skillReads).toEqual([])
								await choose("Skill", "Source input (v1)")
								await preflight("Version 1 cannot be mounted. It has no SKILL.md at its root")
								expect(requests).toEqual([])
								await choose("Skill", "Malformed skill (v1)")
								await preflight("SKILL.md must start with YAML frontmatter")
								expect([...new Set(skillReads)]).toEqual([
									`/v1/artifacts/${input.id}/skill`,
									`/v1/artifacts/${malformed.id}/skill`,
								])
								expect(sessionPosts).toBe(0)
								expect((await client.sessions.list()).data).toHaveLength(0)
								expect(await evaluate<string>(`${control("Title")}.value`)).toBe(title)
								expect(await evaluate<string>(`${control("Task")}.value`)).toBe(task)
								await choose("Skill", "Source skill (v2)")
								await preflight("Version 2 cannot be mounted. It has no SKILL.md at its root")
								await client.artifacts.versions.create(skill.id, { version: 2, files: [skillFile] })
								await click("Recheck skill")
								await until(async () => (await startDisabled()) === false, "current skill recheck")
								await client.artifacts.versions.create(skill.id, {
									version: 3,
									files: [
										{
											path: "notes.txt",
											content: "The current version no longer defines a skill.",
										},
									],
								})
								expect(await startDisabled()).toBe(false)
								await click("Start session")
								await preflight("Version 4 cannot be mounted. It has no SKILL.md at its root")
								expect(sessionPosts).toBe(0)
								expect((await client.sessions.list()).data).toHaveLength(0)
								await fill("Version", "5", 1)
								await preflight("Skill version 5 is unavailable.")
								await fill("Version", "1000000000", 1)
								await preflight("Skill version 1000000000 is unavailable.")
								expect(requests).toEqual([])
								await fill("Version", "1", 1)
								await click("Start session")
								const session = await until(
									async () => (await client.sessions.list()).data[0],
									"corrected session",
								)
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/sessions/" + session.id)}`,
										),
									"session navigation",
								)
								await until(
									() =>
										evaluate<boolean>(
											`Array.from(document.querySelectorAll("details > summary")).some(summary => {
												if (summary.textContent !== "Resources (3)") return false
												summary.click()
												return true
											})`,
										),
									"admitted resources disclosure",
								)
								await contains("/mnt/artifacts/review")
								expect((await client.sessions.list()).data).toHaveLength(1)
								expect(sessionPosts).toBe(1)
								expect(skillReads).toContain(`/v1/artifacts/${skill.id}/skill?version=1`)
								expect(requests.map(({ status }) => status)).toEqual([201])
								const [accepted] = requests
								assert.ok(accepted)
								expect(accepted.input.resources).toContainEqual({
									type: "skill",
									artifact_id: skill.id,
									version: 1,
								})
								const saved = await client.sessions.retrieve(session.id)
								expect(saved).toMatchObject({
									title,
									agent: { id: agent.id, version: agent.version },
									environment_id: environment.id,
								})
								expect(saved.resources).toEqual([
									expect.objectContaining({
										type: "memory_store",
										memory_store_id: memory.id,
										access: "read_only",
										instructions,
									}),
									expect.objectContaining({
										type: "artifact",
										artifact_id: input.id,
										version: 1,
										mount_path: "/mnt/artifacts/review",
									}),
									expect.objectContaining({
										type: "skill",
										artifact_id: skill.id,
										version: 1,
										name: "source-review",
									}),
								])
								const messages = await client.sessions.events.list(session.id, {
									types: ["user.message"],
								})
								expect(messages.data).toEqual([
									expect.objectContaining({ content: [{ type: "text", text: task }] }),
								])

								await client.artifacts.versions.create(input.id, {
									version: 1,
									files: [{ path: "current.txt", content: "A later revision." }],
								})
								await client.artifacts.create({
									name: "Source input",
									files: [
										{ path: "unrelated.txt", content: "Another Artifact with the same name." },
									],
								})

								const resourceHref = (artifactId: string) =>
									`/artifacts/${encodeURIComponent(artifactId)}?version=1`
								const openResource = (href: string, owner: string) =>
									until(
										() =>
											evaluate<boolean>(
												`Array.from(document.querySelectorAll('details a')).some(link => {
													if (link.getAttribute('href') !== ${JSON.stringify(href)}) return false
													if (!link.getAttribute('aria-label')?.includes(${JSON.stringify(owner)})) return false
													link.click()
													return true
												})`,
											),
										`the pinned resource link for ${owner}`,
									)
								const count = manifestReads.length
								await openResource(resourceHref(input.id), input.id)
								await contains("input.csv")
								expect(manifestReads.slice(count)).toContain(`/v1/artifacts/${input.id}/versions/1`)
								expect(
									await evaluate<boolean>(
										`location.pathname + location.search === ${JSON.stringify(resourceHref(input.id))}`,
									),
								).toBe(true)
								expect(await evaluate<string>("document.body.innerText")).not.toContain(
									"current.txt",
								)

								await evaluate("history.back()")
								await contains(title)
								await click("Session details")
								await until(
									() =>
										evaluate<boolean>(
											`Array.from(document.querySelectorAll('summary')).some(summary => {
												if (summary.textContent !== "Resources (3)") return false
												summary.click()
												return true
											})`,
										),
									"resources after returning to the Session",
								)
								await openResource(resourceHref(skill.id), skill.id)
								await contains("SKILL.md")
								expect(
									await evaluate<boolean>(
										`location.pathname + location.search === ${JSON.stringify(resourceHref(skill.id))}`,
									),
								).toBe(true)
								expect(await evaluate<string>("document.body.innerText")).not.toContain("notes.txt")

								await send("Page.navigate", { url: origin + "/automations/new" })
								await fill("Name", "Source review")
								await fill("Message", "Review the saved source.")
								await choose("Environment", `Review workspace · ${environment.id}`)
								await click("On demand")
								await click("Resources and credentials")
								await click("Skill")
								await choose("Skill", "Malformed skill (v1)")
								await contains("SKILL.md must start with YAML frontmatter")
								expect(
									await evaluate<boolean>(`[...document.querySelectorAll('button')]
									.find(button => button.textContent.trim() === "Create automation")?.disabled`),
								).toBe(true)
								expect(automationPosts).toBe(0)
								await choose("Skill", "Source skill (v4)")
								await fill("Version", "1")
								await click("Create automation")
								const automationId = await until(
									() =>
										evaluate<string | undefined>(
											String.raw`location.pathname.match(/^\/automations\/(auto_[^/]+)$/u)?.[1]`,
										),
									"the saved automation",
								)
								expect(automationPosts).toBe(1)
								expect(await client.automations.retrieve(automationId)).toMatchObject({
									name: "Source review",
									environment_id: environment.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Review the saved source." }],
										},
									],
									resources: [{ type: "skill", artifact_id: skill.id, version: 1 }],
								})

								await client.waitForPending(await client.environments.archive(environment.id))
								await send("Page.navigate", { url: `${origin}/environments/${environment.id}` })
								await contains("Archived")
								expect(
									await evaluate<boolean>(`[...document.querySelectorAll('a')].some(link =>
										link.textContent.trim() === 'Start session')`),
								).toBe(false)
								await send("Page.navigate", {
									url: `${origin}/sessions/new?environment=${encodeURIComponent(environment.id)}`,
								})
								await contains("The selected environment is no longer available. Choose another.")
								expect(await startDisabled()).toBe(true)
								expect(sessionPosts).toBe(1)

								const nextTitle = "Review tomorrow’s reading list"
								const nextTask = "Look up the saved sources.\n  Keep the notes in order.\n"
								await openSessionOptions(evaluate)
								await fill("Title", nextTitle)
								await fill("Task", nextTask)
								await click("Memory store")
								await choose("Store", "Shared notes")
								await click("New agent")
								await until(
									() => evaluate<boolean>(`document.activeElement === ${control("Agent name")}`),
									"keyboard focus on the inline Agent editor",
								)
								await click("Cancel")
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.textContent.trim() === "New agent" &&
											${control("Agent")}?.value === ${JSON.stringify(agent.id)}`),
									"return to the unchanged Agent selection after cancel",
								)
								expect((await client.agents.list()).data.map(({ id }) => id)).toEqual([agent.id])

								await click("New agent")
								await fill("Agent name", "Reading list assistant")
								await fill("Model", "unavailable-review-model")
								await click("Create agent")
								await contains('Unsupported model "unavailable-review-model".')
								expect(await evaluate<string>(`${control("Task")}.value`)).toBe(nextTask)
								await fill("Model", "fixture")
								await click("Create agent")
								await contains("Retry creation to confirm whether it was saved.")
								expect(
									await evaluate<boolean>(`[...document.querySelectorAll("button")]
										.find(button => button.textContent.trim() === "Cancel")?.disabled`),
								).toBe(true)
								await click("Retry creating agent")
								await contains("Agent creation was temporarily refused.")
								expect(
									await evaluate<boolean>(`[...document.querySelectorAll("button")]
										.find(button => button.textContent.trim() === "Cancel")?.disabled`),
								).toBe(true)
								await click("Retry creating agent")
								const newAgent = await until(
									async () =>
										(await client.agents.list()).data.find(
											({ name }) => name === "Reading list assistant",
										),
									"the new Agent from an independent API read",
								)
								await until(
									() =>
										evaluate<boolean>(
											`${control("Agent")}?.value === ${JSON.stringify(newAgent.id)}`,
										),
									"the newly created Agent selected in the draft",
								)
								const retries = agentWrites.filter(({ status }) => status !== 400)
								expect(retries.map(({ status }) => status)).toEqual([201, 403, 201])
								expect(retries[0]?.key).toBeTruthy()
								expect(new Set(retries.map(({ key }) => key)).size).toBe(1)
								expect((await client.agents.list()).data.map(({ id }) => id).sort()).toEqual(
									[agent.id, newAgent.id].sort(),
								)
								expect(await startDisabled()).toBe(true)
								await click("New environment")
								await fill("Environment name", "Reading workbench")
								await click("Create environment")
								const newEnvironment = await until(
									async () =>
										(await client.environments.list()).data.find(
											({ name }) => name === "Reading workbench",
										),
									"the replacement Environment from an independent API read",
								)
								await until(
									() =>
										evaluate<boolean>(
											`${control("Environment")}?.value === ${JSON.stringify(newEnvironment.id)}`,
										),
									"the newly created Environment selected in the draft",
								)
								await click("Start session")
								const resumed = await until(
									async () =>
										(await client.sessions.list()).data.find(({ title }) => title === nextTitle),
									"the Session started from the preserved draft",
								)
								await until(
									() =>
										evaluate<boolean>(`location.pathname === ${JSON.stringify("/sessions/" + resumed.id)}
											&& document.querySelector('[aria-label="Session transcript"]')?.textContent.includes("Keep the notes in order.")`),
									"the opened Session shows its original task",
								)
								expect(await client.sessions.retrieve(resumed.id)).toMatchObject({
									title: nextTitle,
									agent: { id: newAgent.id, version: newAgent.version },
									environment_id: newEnvironment.id,
									resources: [{ type: "memory_store", memory_store_id: memory.id }],
								})
								expect(
									(await client.sessions.events.list(resumed.id, { types: ["user.message"] })).data,
								).toEqual([
									expect.objectContaining({ content: [{ type: "text", text: nextTask }] }),
								])
								expect(requests.map(({ status }) => status)).toEqual([201, 201])
								expect(sessionPosts).toBe(2)

								paginateAgents = true
								await send("Page.navigate", { url: origin + "/sessions/new" })
								const newTitle = "Review next week’s sources"
								await openSessionOptions(evaluate)
								await fill("Title", newTitle)
								const selection = () =>
									evaluate(`[${control("Agent")}?.value, ${control("Environment")}?.value]`)
								await until(
									() =>
										evaluate<boolean>(`${control("Agent")}?.options.length === 2 &&
										${control("Environment")}?.options.length === 3`),
									"the first Agent page and two active Environments",
								)
								expect(await selection()).toEqual(["", ""])
								expect(await startDisabled()).toBe(true)
								await click("Load more agents")
								await until(
									() =>
										evaluate<boolean>(`[${control("Agent")}, ${control("Environment")}]
										.every(field => field?.options.length === 3)`),
									"two active workspace choices in each picker",
								)
								expect(await selection()).toEqual(["", ""])
								expect(await startDisabled()).toBe(true)
								await choose("Agent", `${agent.name} v${agent.version} (fixture)`)
								expect(await startDisabled()).toBe(true)
								expect(sessionPosts).toBe(2)
								await choose("Environment", defaultEnvironment.name)
								await click("Start session")
								const chosen = await until(
									async () =>
										(await client.sessions.list()).data.find(({ title }) => title === newTitle),
									"a Session with the explicitly chosen workspace",
								)
								expect(await client.sessions.retrieve(chosen.id)).toMatchObject({
									agent: { id: agent.id, version: agent.version },
									environment_id: defaultEnvironment.id,
								})
								expect(sessionPosts).toBe(3)
							}),
						)
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
