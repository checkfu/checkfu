import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "../../api/test/workerd/FakeGitHubServer.ts"
import { productModelAnswer } from "../../api/test/workerd/HarnessProductMessages.ts"
import {
	productJourneyPrompt,
	productJourneyRepo,
	productJourneyRepoText,
	runProductJourney,
	startHandoffMcpServer,
} from "../../api/test/workerd/HarnessProductJourney.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startScriptedMessagesServer } from "../../api/test/workerd/ScriptedMessagesServer.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"authors an Automation, answers its DeepSeek Session, and reads the report in Chrome",
	{ tags: ["acceptance"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		let provider: Awaited<ReturnType<typeof startScriptedMessagesServer>> | undefined
		let github: Awaited<ReturnType<typeof startFakeGitHubServer>> | undefined
		let mcp: Awaited<ReturnType<typeof startHandoffMcpServer>> | undefined
		try {
			github = await startFakeGitHubServer([
				{ name: productJourneyRepo, files: { "notes.txt": productJourneyRepoText } },
			])
			const pinnedCommit = github.git(productJourneyRepo, "rev-parse", "main").trim()
			const emptyTree = github.git(productJourneyRepo, "mktree").trim()
			const newHead = github
				.git(
					productJourneyRepo,
					"commit-tree",
					emptyTree,
					"-p",
					pinnedCommit,
					"-m",
					"Remove the notes on the default branch",
				)
				.trim()
			github.git(productJourneyRepo, "update-ref", "refs/heads/main", newHead, pinnedCommit)
			const started = await startScriptedMessagesServer(({ body }) =>
				body.includes(productJourneyPrompt)
					? productModelAnswer(body, false, productJourneyPrompt, `commit ${pinnedCommit}`)
					: { status: 400, error: { type: "invalid_request_error", message: "Unexpected task." } },
			)
			provider = started
			const checkout = { type: "commit", sha: pinnedCommit }
			const tools = await startHandoffMcpServer()
			mcp = tools
			const worker = await startAlchemyDev(started.baseUrl, github.baseUrl, undefined, {
				deepSeekBaseUrl: started.baseUrl,
				signal,
			})
			const client = new Checkfu({
				dangerouslyAllowBrowser: true,
				baseURL: worker.baseUrl,
				apiKey: TEST_API_KEY,
			})
			const helpers = piSessionHelpers({
				baseUrl: () => worker.baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const forward: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(worker.baseUrl + pathname + search, request))
			}
			try {
				await withDashboard(
					forward,
					(origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const navigate = (path: string) => send("Page.navigate", { url: origin + path })
							const selectorForLabel = (label: string) =>
								`[...document.querySelectorAll('label')].find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control`
							const activate = (selector: string, text: string) =>
								until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(control => {
										if (control.disabled || control.textContent.trim() !== ${JSON.stringify(text)} || control.getClientRects().length === 0) return false;
										control.click();
										return true;
									})`),
									text,
								)
							const click = (text: string) => activate("button", text)
							const choose = (label: string, value: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
										const select = ${selectorForLabel(label)};
										const value = ${JSON.stringify(value)};
										if (!select || select.disabled || ![...select.options].some(option => option.value === value && !option.disabled)) return false;
										select.value = value;
										select.dispatchEvent(new Event('change', { bubbles: true }));
										return true;
									})()`),
									"selection of " + label,
								)
							const fill = async (control: string, label: string, value: string) => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const input = ${control};
										if (!input || input.disabled || input.getClientRects().length === 0) return false;
										input.focus();
										input.select();
										return document.activeElement === input;
									})()`),
									label,
								)
								await send("Input.insertText", { text: value })
							}
							const field = (label: string, value: string) =>
								fill(selectorForLabel(label), label, value)
							await navigate("/automations")
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await until(
								() => evaluate<boolean>(`location.pathname === "/automations"`),
								"the signed-in Automation list",
							)
							const model = "deepseek-flash"
							const { artifact, artifactPath, artifactText } = await runProductJourney(
								helpers,
								{ harness: "deepseek", model },
								tools,
								async (agent, environment) => ({
									create: async (body) => {
										const repository = body.resources?.find(
											(item) => item.type === "github_repository",
										)
										const skill = body.resources?.find((item) => item.type === "skill")
										const source = body.resources?.find((item) => item.type === "artifact")
										const memory = body.resources?.find((item) => item.type === "memory_store")
										const file = body.resources?.find((item) => item.type === "file")
										const message = body.initial_events
											?.find((item) => item.type === "user.message")
											?.content.find((block) => block.type === "text")?.text
										assert.ok(
											repository &&
												skill &&
												source?.version &&
												memory &&
												file?.mount_path &&
												message,
										)
										assert.ok(body.schedule?.type === "cron")
										await until(async () => {
											const [agents, environments] = await Promise.all([
												client.agents.list(),
												client.environments.list(),
											])
											return (
												agents.data.some(({ id }) => id === agent) &&
												environments.data.some(({ id }) => id === environment)
											)
										}, "the seeded Agent and Environment in the picker listings")
										await navigate("/automations/new")
										await choose("Agent", agent)
										await choose("Environment", environment)
										await field("Name", body.name)
										await field("Message", message)
										await click("On a schedule")
										await field("Schedule", body.schedule.expression)
										await field("Timezone", body.schedule.timezone)
										await click("Resources and credentials")
										await click("Repository")
										await field(
											"Repository URL",
											`${repository.url}/blob/${pinnedCommit}/notes.txt`,
										)
										await until(
											() =>
												evaluate<boolean>(
													`(${selectorForLabel("Commit ID")})?.value === ${JSON.stringify(pinnedCommit)}`,
												),
											"the repository permalink’s exact commit",
										)
										await until(
											() =>
												evaluate<boolean>(`(() => {
												const checkbox = ${selectorForLabel("Read-only")};
												if (!checkbox || checkbox.disabled) return false;
												if (!checkbox.checked) checkbox.click();
												return checkbox.checked;
											})()`),
											"read-only repository access",
										)
										await click("Artifact files")
										await choose("Artifact", source.artifact_id)
										await field("Version", String(source.version))
										await click("Skill")
										await choose("Skill", skill.artifact_id)
										await click("Memory store")
										await choose("Store", memory.memory_store_id)
										assert.equal(memory.access, "read_write")
										await choose("Access", memory.access)
										await click("Choose a saved File")
										await choose("Saved File", file.file_id)
										await click("Use file")
										await field("File mount path", file.mount_path)
										await choose("Application tools", "wait")
										await click("Create automation")
										const id = await until(
											() =>
												evaluate<string | undefined>(
													String.raw`location.pathname.match(/^\/automations\/(auto_[^/]+)$/u)?.[1]`,
												),
											"the saved Automation detail",
										)
										const saved = await client.automations.retrieve(id)
										expect(
											saved.resources.find(({ type }) => type === "github_repository"),
										).toMatchObject({
											url: repository.url,
											access: "read_only",
											checkout,
										})
										expect(
											saved.resources.find((resource) => resource.type === "artifact"),
											"the saved Automation Artifact mount",
										).toMatchObject({ artifact_id: source.artifact_id, version: source.version })
										expect(
											saved.resources.find((resource) => resource.type === "file"),
											"the saved Automation File mount",
										).toMatchObject({ file_id: file.file_id, mount_path: file.mount_path })
										return id
									},
									run: async (id) => {
										expect(await evaluate<string>("location.pathname")).toBe("/automations/" + id)
										await click("Run now")
										return until(
											async () =>
												(await client.automations.runs.list(id)).data.find(
													({ trigger }) => trigger.type === "manual",
												),
											"the run created in Chrome",
										)
									},
									answer: async (session, body) => {
										expect(
											(await client.sessions.retrieve(session)).resources.find(
												({ type }) => type === "github_repository",
											),
										).toMatchObject({ checkout, access: "read_only" })
										const result = body.events
											.find((item) => item.type === "user.custom_tool_result")
											?.content.find((block) => block.type === "text")?.text
										assert.ok(result)
										await click("Refresh runs")
										const href = "/sessions/" + session
										await until(
											() =>
												evaluate<boolean>(`(() => {
												const link = [...document.querySelectorAll('[aria-label="Runs"] a')].find(link =>
													link.pathname === ${JSON.stringify(href)} && new URL(link.href).searchParams.has("from"));
												if (!link) return false;
												link.click();
												return true;
											})()`),
											"the run's Session link",
										)
										await until(
											() => evaluate<boolean>(`location.pathname === ${JSON.stringify(href)}`),
											"the Automation Session page",
										)
										await fill(
											"document.querySelector('textarea[aria-label=\"Result\"]')",
											"paused tool result",
											result,
										)
										await click("Send result")
									},
								}),
							)
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('[aria-label="Session transcript"]')?.innerText.includes(${JSON.stringify(artifact)})`,
									),
								"the saved artifact in the Session reply",
							)
							await navigate("/artifacts/" + artifact)
							await activate("a", artifactPath)
							await until(
								() =>
									evaluate<boolean>(
										`[...document.querySelectorAll('pre')].some(pre => pre.textContent === ${JSON.stringify(artifactText)})`,
									),
								"the exact artifact preview",
							)
							expect([...new Set(started.calls.map(({ model }) => model))]).toEqual([model])
						}),
					TEST_API_KEY,
				)
			} finally {
				await client.close()
				await worker.stop()
			}
		} finally {
			await Promise.all([provider?.close(), github?.close(), mcp?.close()])
		}
	},
)
