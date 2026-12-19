import assert from "node:assert/strict"
import type { JsonSession } from "@checkfu/sdk/client"
import { beforeAll, describe, expect, it } from "vitest"
import { startFakeGitHubServer } from "../../api/test/workerd/FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import {
	startAlchemyDev,
	TEST_API_KEY,
	TEST_GITHUB_TOKEN,
} from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

const readme = "# Acme API"
const mountedReadme = "/workspace/review/README.md"
const expectedReply = "The repository title is Acme API."
const unmountedReply = "The repository is not mounted."

interface RepositoryFixture {
	readonly fakeGitHub: Awaited<ReturnType<typeof startFakeGitHubServer>>
	readonly provider: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
	readonly running: Awaited<ReturnType<typeof startAlchemyDev>>
}
describe.skipIf(!required && !chrome)("repository access in Chrome", () => {
	let fixture: RepositoryFixture
	beforeAll(async () => {
		const fakeGitHub = await startFakeGitHubServer([
			{ name: "acme/api", files: { "README.md": readme + "\n" }, token: TEST_GITHUB_TOKEN },
		])
		let fakeOpenAI: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>> | undefined
		try {
			const provider = await startFakeOpenAIResponsesServer(({ toolOutputs }) =>
				toolOutputs.length === 0
					? { kind: "tool_call", name: "read", arguments: { path: mountedReadme } }
					: {
							kind: "reply",
							text: toolOutputs.some((output) => output.includes(readme))
								? expectedReply
								: unmountedReply,
						},
			)
			fakeOpenAI = provider
			const running = await startAlchemyDev(provider.baseUrl, fakeGitHub.baseUrl, undefined, {
				oauthProviderUrl: provider.baseUrl,
				fixture: {
					config: "apps/api/test/workerd/InboundFixture.stack.ts",
					stack: "InboundFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			fixture = { fakeGitHub, provider, running }
			return async () => {
				await Promise.all([running.stop(), provider.close(), fakeGitHub.close()])
			}
		} catch (error) {
			await Promise.allSettled([fakeOpenAI?.close(), fakeGitHub.close()])
			throw error
		}
	}, 480_000)

	it(
		"repairs a private repository that a turn ran without in Chrome and runs the unchanged draft",
		{ timeout: 240_000, tags: ["acceptance"] },
		async ({ signal, task }) => {
			assert.ok(chrome, "Set CHROME_PATH to run the repository recovery journey.")
			const { fakeGitHub, provider, running } = fixture
			Object.assign(task.meta, { workerLogs: running.logs })
			const initial = "Read the repository title."
			const draft = "Please read the title from the mounted README."
			const invalidToken = "ghp_expired_repo_fixture"
			const repositoryUrl = "https://github.com/acme/api"

			const api = piSessionHelpers({
				baseUrl: () => running.baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const agent = await api.createResource<{ readonly id: string }>("/v1/agents", {
				name: "Project reviewer",
				model: "gpt-4o-mini",
			})
			const environment = await api.createResource<{ readonly id: string }>("/v1/environments", {
				name: "Review workspace",
			})
			const session = await api.createResource<JsonSession>("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [{ type: "user.message", content: [{ type: "text", text: initial }] }],
				resources: [
					{
						type: "github_repository",
						url: repositoryUrl,
						mount_path: "/workspace/review",
						authorization_token: invalidToken,
					},
				],
			})
			const [mounted] = session.resources
			assert.ok(mounted?.type === "github_repository")
			await api.waitForSession(
				session.id,
				({ status, turn }) => status === "idle" && turn === 1,
				120_000,
				signal,
			)
			const failed = await until(
				async () =>
					(await api.listAllEvents(session.id)).find(({ type }) => type === "session.error"),
				"the durable repository failure",
				30_000,
			)
			expect(failed).toMatchObject({ error: { type: "repository_unavailable" } })
			expect(fakeGitHub.requests.some(({ status }) => status === 401)).toBe(true)
			expect(provider.requests).toHaveLength(2)
			const before = fakeGitHub.requests.length
			const tokenWrites: Array<string> = []
			await withDashboard(
				async (input, init) => {
					const request = new Request(input, init)
					const { pathname, search } = new URL(request.url)
					const response = await fetch(new Request(running.baseUrl + pathname + search, request))
					if (
						request.method === "POST" &&
						pathname.startsWith(`/v1/sessions/${session.id}/resources/`)
					) {
						expect(response.ok).toBe(true)
						tokenWrites.push(pathname)
						expect(await response.clone().text()).not.toContain(TEST_GITHUB_TOKEN)
					}
					return response
				},
				(origin) =>
					withChrome(chrome, async (browser, browserVersion) => {
						Object.assign(task.meta, { browserVersion })
						const { evaluate, send } = browser
						const composer = 'textarea[aria-label="Message"]'
						const resources = 'section[aria-label="Session resources"]'
						const token = 'input[aria-label="New token"]'
						const focusButton = (label: string, container = "main") =>
							until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(container + " button")})].some(button => {
								if (button.textContent.trim() !== ${JSON.stringify(label)} || button.disabled || button.getClientRects().length === 0) return false
								button.focus()
								return document.activeElement === button
							})`),
								label,
							)
						const press = async (key: "Enter" | "Tab") => {
							await send("Input.dispatchKeyEvent", {
								type: "keyDown",
								...(key === "Enter" ? { text: "\r" } : {}),
								key,
								code: key,
								windowsVirtualKeyCode: key === "Enter" ? 13 : 9,
							})
							await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key })
						}
						const activate = async (label: string, container?: string) => {
							await focusButton(label, container)
							await press("Enter")
						}
						await send("Emulation.setDeviceMetricsOverride", {
							width: 390,
							height: 844,
							deviceScaleFactor: 1,
							mobile: false,
						})
						const path = `/sessions/${session.id}`
						await send("Page.navigate", { url: origin + path })
						await enterDashboardKey(browser, TEST_API_KEY)
						await activate("Sign in", "body")
						await until(
							() =>
								evaluate<boolean>(
									`document.querySelector("main")?.innerText.includes("Could not clone")`,
								),
							"the saved failure in Chrome",
						)
						await until(
							() =>
								evaluate<boolean>(`(() => {
						const input = document.querySelector(${JSON.stringify(composer)})
						if (!input || input.disabled) return false
						input.focus()
						return document.activeElement === input
					})()`),
							"the draft composer",
						)
						const documentStartedAt = await evaluate<number>("performance.timeOrigin")
						await send("Input.insertText", { text: draft })
						await activate("Review repository access")
						await until(
							() =>
								evaluate<boolean>(`document.activeElement?.matches(${JSON.stringify(resources)}) &&
						document.activeElement.querySelector("details")?.open`),
							"focus moves to the opened resources",
						)
						for (const name of ["Resources (1)", "Replace token"]) {
							await press("Tab")
							expect(await evaluate<string>("document.activeElement?.textContent?.trim()")).toBe(
								name,
							)
						}
						await press("Enter")
						await until(
							() => evaluate<boolean>(`document.activeElement?.matches(${JSON.stringify(token)})`),
							"focus enters the write-only token field",
						)
						await send("Input.insertText", { text: TEST_GITHUB_TOKEN })
						await activate("Save token", resources)
						await until(
							() =>
								evaluate<boolean>(`document.activeElement?.textContent.trim() === "Replace token" &&
						document.querySelector(${JSON.stringify(resources + ' [role="status"]')})?.textContent.includes("Repository token saved.")`),
							"token confirmation and restored focus",
						)
						expect(await evaluate<string>("location.pathname")).toBe(path)
						expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStartedAt)
						expect(
							await evaluate<string>(`document.querySelector(${JSON.stringify(composer)})?.value`),
						).toBe(draft)
						expect(tokenWrites).toEqual([`/v1/sessions/${session.id}/resources/${mounted.id}`])
						const confirmed = await api.pollResourceReady<JsonSession>(`/v1/sessions/${session.id}`)
						expect(confirmed.resources).toEqual(session.resources)
						expect(JSON.stringify(confirmed)).not.toContain(TEST_GITHUB_TOKEN)
						expect(confirmed.turn).toBe(1)
						expect(provider.requests).toHaveLength(2)
						expect(fakeGitHub.requests).toHaveLength(before)
						await activate("Send")
						await until(
							() =>
								evaluate<boolean>(
									`document.querySelector("main")?.innerText.includes(${JSON.stringify(expectedReply)})`,
								),
							"the reply after the explicit retry",
							90_000,
						)
						expect(
							await evaluate<boolean>(
								`document.querySelector("main")?.innerText.includes("Review repository access")`,
							),
						).toBe(false)
					}),
				TEST_API_KEY,
			)

			await api.waitForSession(
				session.id,
				({ status, turn }) => status === "idle" && turn === 2,
				90_000,
				signal,
			)
			const activity = await api.listAllEvents(session.id)
			expect(activity.filter(({ type }) => type === "session.error")).toEqual([failed])
			expect(
				activity
					.filter(({ type }) => type === "user.message")
					.map(({ content }) => content?.[0]?.text),
			).toEqual([initial, draft])
			expect(
				activity
					.filter(({ type }) => type === "agent.message")
					.map(({ content }) => content?.[0]?.text),
			).toEqual([unmountedReply, expectedReply])
			const clone = fakeGitHub.requests.slice(before)
			expect(
				clone.some(({ path, status }) => path.endsWith("/git-upload-pack") && status === 200),
			).toBe(true)
			expect(
				clone.every(
					({ authorization }) =>
						authorization ===
						`Basic ${Buffer.from(`x-access-token:${TEST_GITHUB_TOKEN}`).toString("base64")}`,
				),
			).toBe(true)
			expect(provider.requests).toHaveLength(4)
			expect(provider.requests.at(-1)?.toolOutputs).toEqual([expect.stringContaining(readme)])
			expect(JSON.stringify(provider.requests)).not.toContain(TEST_GITHUB_TOKEN)
		},
	)
})
