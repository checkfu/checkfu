import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { CreateSessionBody } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const decodeCreate = Schema.decodeUnknownSync(CreateSessionBody)

it.skipIf(!required && !chrome)(
	"checks the chosen skill version before submission and recovers from a server refusal",
	{ timeout: 75_000, tags: ["acceptance", "browser-session-admission"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to the Chrome executable for this verification.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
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
						const environment = await client.waitForPending(
							await client.environments.create({ name: "Review workspace" }),
						)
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
						let sessionPosts = 0
						const observe: typeof globalThis.fetch = async (input, init) => {
							const request =
								typeof input === "object" && "method" in input ? input : new Request(input, init)
							const path = new URL(request.url).pathname
							if (request.method === "GET" && /\/artifacts\/[^/]+\/versions\/\d+$/u.test(path)) {
								manifestReads.push(path)
							}
							const creating = request.method === "POST" && path === "/v1/sessions"
							if (creating) {
								sessionPosts++
							}
							const body = creating ? decodeCreate(await request.clone().json()) : undefined
							const response = await apiFetch(input, init)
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
								await send("Page.navigate", { url: origin + "/sessions/new" })
								await enterDashboardKey({ evaluate, send }, TEST_API_KEY)
								await click("Sign in")
								await contains("New session")
								const title = "Review café sources"
								const task = "  Read the mounted input.\nKeep the exact values. 🧪\n"
								const instructions = "Use these notes only as reference."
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
								await choose("Skill", "Source input (v1)")
								await preflight("Version 1 has no SKILL.md at its root.")
								expect(requests).toEqual([])
								await choose("Skill", "Malformed skill (v1)")
								await click("Start session")
								await until(() => requests.length === 1, "refused admission response")
								expect(requests.map(({ status }) => status)).toEqual([400])
								await contains(`Artifact ${malformed.id} is not a skill`)
								expect((await client.sessions.list()).data).toHaveLength(0)
								expect(await evaluate<string>(`${control("Title")}.value`)).toBe(title)
								expect(await evaluate<string>(`${control("Task")}.value`)).toBe(task)
								await choose("Skill", "Source skill (v2)")
								await preflight("Version 2 has no SKILL.md at its root.")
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
								await preflight("Version 4 has no SKILL.md at its root.")
								expect(sessionPosts).toBe(1)
								expect((await client.sessions.list()).data).toHaveLength(0)
								await fill("Version", "5", 1)
								await preflight("Skill version 5 is unavailable.")
								expect(requests.map(({ status }) => status)).toEqual([400])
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
								expect(sessionPosts).toBe(2)
								expect(requests.map(({ status }) => status)).toEqual([400, 201])
								const [refused, accepted] = requests
								assert.ok(refused && accepted)
								expect(accepted.input).toEqual({
									...refused.input,
									resources: refused.input.resources?.map((resource) =>
										resource.type === "skill"
											? { ...resource, artifact_id: skill.id, version: 1 }
											: resource,
									),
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
