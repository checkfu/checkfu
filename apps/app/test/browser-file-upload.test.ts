import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const decodeUploaded = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))

it.skipIf(!required && !chrome)(
	"uploads source files in Chrome and retries a task session with both original file identities",
	{ timeout: 75_000, tags: ["acceptance", "browser-file-upload"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to the Chrome executable for this verification.")
		const directory = await mkdtemp(join(tmpdir(), "session-input-"))
		const inputs = [
			{
				folder: "first",
				name: "sum.ts",
				mount: "sum.ts",
				bytes: Buffer.from("export const sum = (a: number, b: number) => a + b\n// café\n"),
			},
			{
				folder: "second",
				name: "sum.ts",
				mount: "incoming/sum.ts",
				bytes: Buffer.from([0, 1, 255, 128, 10]),
			},
		]
		try {
			for (const input of inputs) {
				await mkdir(join(directory, input.folder))
				await writeFile(join(directory, input.folder, input.name), input.bytes)
			}
			await Effect.runPromise(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					yield* Effect.promise(async () => {
						const uploadKeys: Array<string | null> = []
						const sessionKeys: Array<string | null> = []
						const uploadedIds: Array<string> = []
						let loseReply = true
						let loseSessionReply = true
						const interrupted: typeof globalThis.fetch = async (input, init) => {
							const request =
								typeof input === "object" && "method" in input ? input : new Request(input, init)
							const upload =
								request.method === "POST" && new URL(request.url).pathname === "/v1/files"
							const createSession =
								request.method === "POST" && new URL(request.url).pathname === "/v1/sessions"
							if (upload) {
								uploadKeys.push(request.headers.get("idempotency-key"))
							}
							if (createSession) {
								sessionKeys.push(request.headers.get("idempotency-key"))
							}
							const response = await apiFetch(input, init)
							if (upload) {
								expect(response.status).toBe(201)
								uploadedIds.push(decodeUploaded(await response.clone().json()).id)
							}
							if (upload && loseReply) {
								loseReply = false
								await response.body?.cancel()
								return new Response(null, { status: 503 })
							}
							if (createSession && loseSessionReply) {
								expect(response.status).toBe(201)
								loseSessionReply = false
								await response.body?.cancel()
								return new Response(null, { status: 503 })
							}
							return response
						}
						const owner = new Checkfu({
							baseUrl: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							await owner.waitForPending(
								await owner.agents.create({ name: "Code reviewer", model: "fixture" }),
							)
							await owner.waitForPending(await owner.environments.create({ name: "Workspace" }))
							await withDashboard(interrupted, (origin) =>
								withChrome(chrome, async ({ send, evaluate }) => {
									const contains = (value: string) =>
										until(
											() =>
												evaluate<boolean>(
													`(document.body?.innerText ?? "").includes(${JSON.stringify(value)})`,
												),
											value,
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
									await contains("Sign in")
									await evaluate("document.querySelector('input[name=key]').focus()")
									await send("Input.insertText", { text: TEST_API_KEY })
									await click("Sign in")
									await contains("New session")
									await until(
										() => evaluate<boolean>("document.querySelector('input[type=file]') !== null"),
										"file attachment control",
									)
									const task = "Review sum.ts.\n  Keep both attached files unchanged. Café 🧪\n"
									await evaluate("document.querySelector('textarea').focus()")
									await send("Input.insertText", { text: task })
									for (const input of inputs) {
										const document = await send("DOM.getDocument")
										assert.ok(document?.root)
										const field = await send("DOM.querySelector", {
											nodeId: document.root.nodeId,
											selector: "input[type=file]",
										})
										assert.ok(field?.nodeId)
										await send("DOM.setFileInputFiles", {
											nodeId: field.nodeId,
											files: [join(directory, input.folder, input.name)],
										})
										if (input === inputs[0]) {
											await contains("The file could not be uploaded")
											expect(
												await evaluate<boolean>(
													"Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === 'Start session').disabled",
												),
											).toBe(true)
											await click(`Retry ${input.name}`)
										}
										await contains(input.name + " · read-only")
									}
									await contains("Choose File paths that are neither equal nor inside one another.")
									expect(
										await evaluate<boolean>(
											"Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === 'Start session').disabled",
										),
									).toBe(true)
									await evaluate(
										"Array.from(document.querySelectorAll('label')).filter(label => label.textContent.trim() === 'File mount path')[1].control.focus()",
									)
									await send("Input.insertText", { text: inputs[1]!.mount })
									await click("Start session")
									await until(
										() => evaluate<boolean>("document.querySelector('[role=alert]') !== null"),
										"the failed session response",
									)
									expect(await evaluate<string>("document.querySelector('textarea').value")).toBe(
										task,
									)
									await click("Start session")
									const session = await until(
										async () => (await owner.sessions.list()).data[0],
										"the session created from uploads",
									)
									await until(
										() =>
											evaluate<boolean>(
												`location.pathname === ${JSON.stringify("/sessions/" + session.id)}`,
											),
										"session navigation",
									)
									const saved = await owner.sessions.retrieve(session.id)
									expect((await owner.sessions.list()).data).toHaveLength(1)
									const messages = await owner.sessions.events.list(session.id, {
										types: ["user.message"],
									})
									expect(messages.data).toHaveLength(1)
									expect(messages.data[0]).toMatchObject({
										content: [{ type: "text", text: task }],
									})
									expect(sessionKeys).toHaveLength(2)
									expect(sessionKeys[0]).toBeTruthy()
									expect(sessionKeys[1]).toBe(sessionKeys[0])
									expect(saved.resources).toHaveLength(inputs.length)
									const files = (await owner.files.list()).data
									expect(files).toHaveLength(inputs.length)
									expect(uploadKeys).toHaveLength(3)
									expect(uploadKeys[0]).toBeTruthy()
									expect(uploadKeys[1]).toBe(uploadKeys[0])
									expect(uploadKeys[2]).not.toBe(uploadKeys[0])
									expect(uploadedIds).toHaveLength(3)
									expect(uploadedIds[1]).toBe(uploadedIds[0])
									expect(uploadedIds[2]).not.toBe(uploadedIds[0])
									for (const input of inputs) {
										const resource = saved.resources.find(
											(value) =>
												value.type === "file" &&
												value.mount_path === "/mnt/session/uploads/" + input.mount,
										)
										assert.ok(resource?.type === "file")
										const file = files.find((value) => value.id === resource.file_id)
										assert.ok(file)
										expect(file.filename).toBe(input.name)
										expect(Buffer.from(await owner.files.content(file.id))).toEqual(input.bytes)
									}
									await send("Page.navigate", { url: origin + "/sessions/new" })
									await contains("New session")
									await until(
										() => evaluate<boolean>("document.querySelector('input[type=file]') !== null"),
										"file attachment control",
									)
									const document = await send("DOM.getDocument")
									assert.ok(document?.root)
									const field = await send("DOM.querySelector", {
										nodeId: document.root.nodeId,
										selector: "input[type=file]",
									})
									assert.ok(field?.nodeId)
									await send("DOM.setFileInputFiles", {
										nodeId: field.nodeId,
										files: [join(directory, "first", "sum.ts")],
									})
									await contains("sum.ts · read-only")
									const removed = (await owner.files.list()).data.find(
										(file) => !files.some((original) => original.id === file.id),
									)
									assert.ok(removed)
									await owner.files.delete(removed.id)
									await click("Start session")
									await contains("This saved file is no longer available.")
									expect(
										await evaluate<boolean>(
											"Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === 'Start session').disabled",
										),
									).toBe(true)
									expect((await owner.sessions.list()).data.map((value) => value.id)).toEqual([
										session.id,
									])
								}),
							)
						} finally {
							await owner.close()
						}
					})
				}).pipe(Effect.scoped),
			)
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	},
)
