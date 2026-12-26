import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"sends and reads a message image attachment from the Session dashboard",
	{ tags: ["acceptance"], timeout: 360_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const prompt = "Read the attached fixture image."
		const reply = "I read the attached image."
		const image =
			"iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMKIQlcg0gBg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAcei748l92fnvEAAAAASUVORK5CYII="
		const directory = await mkdtemp(join(tmpdir(), "checkfu-native-attachment-"))
		const filename = "vision-fixture.png"
		const path = join(directory, filename)
		const oversized = join(directory, "oversized.png")
		const provider = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: reply }))
		let stage: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		let phase = "start the local Worker"
		try {
			await writeFile(path, Buffer.from(image, "base64"))
			await writeFile(oversized, Buffer.alloc(650 * 1024))
			const unused = "http://127.0.0.1:1"
			stage = await startAlchemyDev(provider.baseUrl, unused, undefined, {
				oauthProviderUrl: unused,
				startupTimeoutMs: 180_000,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
				signal,
			})
			const { baseUrl } = stage
			phase = "create the Agent and Session"
			const sdk = new Checkfu({ baseURL: baseUrl, apiKey: TEST_API_KEY })
			try {
				const agent = await sdk.agents.create({
					name: "Screenshot reviewer",
					model: "openai/gpt-5.4",
				})
				const environment = await sdk.environments.create({ name: "Screenshot workspace" })
				const session = await sdk.sessions.create({
					agent: agent.id,
					environment_id: environment.id,
				})
				const requests: Array<{ readonly body: string; readonly key: string | null }> = []
				const forward: typeof fetch = async (input, init) => {
					const request = new Request(input, init)
					const { pathname, search } = new URL(request.url)
					const sendMessage =
						request.method === "POST" && pathname === `/v1/sessions/${session.id}/events`
					if (sendMessage) {
						requests.push({
							body: await request.clone().text(),
							key: request.headers.get("idempotency-key"),
						})
					}
					const response = await fetch(new Request(baseUrl + pathname + search, request))
					if (sendMessage && requests.length === 1 && response.ok) {
						await response.body?.cancel()
						return Response.json(
							{ error: { type: "upstream_error", message: "Retry the image message." } },
							{ status: 503 },
						)
					}
					return response
				}
				await withDashboard(
					forward,
					(origin) =>
						withChrome(chrome, async (browser) => {
							phase = "sign in"
							const { evaluate, send } = browser
							const { click, text } = connectionControls(browser)
							await send("Page.navigate", { url: `${origin}/sessions/${session.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							phase = "pick the image"
							await click("Attach images")
							const message = 'textarea[aria-label="Message"]'
							const input = "#session-message-images"
							const pickImage = async (file: string) => {
								const dom = await send("DOM.getDocument")
								assert.ok(dom?.root)
								const picker = await send("DOM.querySelector", {
									nodeId: dom.root.nodeId,
									selector: input,
								})
								assert.ok(picker?.nodeId)
								await send("DOM.setFileInputFiles", { nodeId: picker.nodeId, files: [file] })
							}
							await until(
								() =>
									evaluate<boolean>(
										`document.activeElement?.matches(${JSON.stringify(input)}) ?? false`,
									),
								"focus on the Session attachment input",
							)
							await pickImage(oversized)
							await text("The message is too large. Choose fewer or smaller images.")
							expect(requests).toEqual([])
							await pickImage(path)
							await text(filename)
							await evaluate(
								`document.querySelector('button[aria-label="Remove ${filename}"]').click()`,
							)
							await until(
								() =>
									evaluate<boolean>(
										`!document.querySelector('button[aria-label="Remove ${filename}"]')`,
									),
								"the image to be removed",
							)
							await pickImage(path)
							await text(filename)
							phase = "send the image and read the reply"
							await evaluate(`document.querySelector(${JSON.stringify(message)}).focus()`)
							await send("Input.insertText", { text: prompt })
							await click("Send")
							await text("Retry the image message.")
							await text(filename)
							await click("Send")
							await until(() => requests.length === 2, "the retried image message")
							expect(requests[0]?.key).toBeTruthy()
							expect(requests[1]).toEqual(requests[0])
							await text(reply)
							await text("Download image 1")
							phase = "download the committed image from the transcript"
							const downloadPath = join(directory, "download")
							await mkdir(downloadPath)
							let downloaded = false
							const unlisten = browser.onDownloadProgress(({ state }) => {
								downloaded ||= state === "completed"
							})
							try {
								await send("Browser.setDownloadBehavior", {
									behavior: "allow",
									eventsEnabled: true,
									downloadPath,
								})
								await click("Download image 1", "a")
								await until(() => downloaded, "the downloaded message image")
								expect((await readFile(join(downloadPath, "image-1.png"))).toString("base64")).toBe(
									image,
								)
							} finally {
								unlisten()
							}
						}),
					TEST_API_KEY,
				)
				phase = "read the committed bytes and provider request"
				const events = await until(async () => {
					const { data } = await sdk.sessions.events.list(session.id)
					return data.some(
						(event) =>
							event.type === "session.status_idle" &&
							event.turn === 1 &&
							event.stop_reason.type === "end_turn",
					)
						? data
						: undefined
				}, "the committed image turn")
				const submittedMessages = events.filter((event) => event.type === "user.message")
				expect(submittedMessages).toHaveLength(1)
				const submitted = submittedMessages[0]
				assert.ok(submitted?.type === "user.message")
				const attachment = submitted.content.find((part) => part.type === "image")
				assert.ok(attachment?.type === "image" && "file_id" in attachment)
				const file = await fetch(`${baseUrl}/v1/files/${attachment.file_id}/content`, {
					headers: { authorization: `Bearer ${TEST_API_KEY}` },
				})
				expect(file.status).toBe(200)
				expect(Buffer.from(await file.arrayBuffer()).toString("base64")).toBe(image)
				const providerRequests = provider.requests.filter(({ userTexts }) =>
					userTexts.includes(prompt),
				)
				expect(providerRequests).toHaveLength(1)
				expect(JSON.stringify(providerRequests[0]?.body.input)).toContain(
					`data:image/png;base64,${image}`,
				)
			} finally {
				await sdk.close()
			}
		} catch (error) {
			throw new Error(`Image journey failed while trying to ${phase}.`, { cause: error })
		} finally {
			try {
				await stage?.stop()
			} finally {
				await provider.close()
				await rm(directory, { force: true, recursive: true })
			}
		}
	},
)
