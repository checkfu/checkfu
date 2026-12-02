import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"keeps a saved model credential when changing harness in Chrome, uses it in Codex, and explains revocation",
	{ tags: ["acceptance", "browser-provider-credential-custody"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the provider credential browser journey")
		const key = "browser-fixture-credential"
		const name = "Reading list key"
		const task = "Summarize the reading list status."
		const answer = "The reading list is ready."
		const provider = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: answer }))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				canonicalOpenAI: true,
				oauthProviderUrl: `${provider.baseUrl}/responses`,
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const baseUrl = worker.baseUrl
			const { apiFetch, apiJson, createResource, waitForSession } = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			await createResource("/v1/environments", { name: "Reading list workspace" })
			const deletes: Array<string> = []
			const forward: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const url = new URL(request.url)
				if (request.method === "DELETE") {
					deletes.push(url.pathname)
				}
				return fetch(new Request(baseUrl + url.pathname + url.search, request))
			}
			await withDashboard(
				forward,
				(origin) =>
					withChrome(chrome, async ({ send, evaluate }) => {
						const go = (path: string) => send("Page.navigate", { url: origin + path })
						const contains = (text: string) =>
							until(
								() =>
									evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(text)})`),
								text,
							)
						const control = (label: string) =>
							`[...document.querySelectorAll("label")].find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control`
						const fill = async (field: string, value: string) => {
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const field = ${field};
										if (!field || field.disabled) return false;
										field.focus();
										return true;
									})()`),
								field,
							)
							await send("Input.insertText", { text: value })
						}
						const click = (tag: "a" | "button", label: string) =>
							until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(tag)})].some(element => {
										if ((element.getAttribute("aria-label") ?? element.textContent.trim()) !== ${JSON.stringify(label)} || element.disabled) return false;
										element.click();
										return true;
									})`),
								label,
							)
						const credentialPath = "/v1/provider_credentials"
						await go("/vaults")
						await contains("Sign in")
						await fill('document.querySelector("input[name=key]")', TEST_API_KEY)
						await click("button", "Sign in")
						await contains("Model provider credentials")
						await fill(control("Credential name"), name)
						await fill(control("API key"), key)
						await click("button", "Add credential")
						await contains(name)
						await until(
							() => evaluate<boolean>(`(${control("API key")})?.value === ""`),
							"the cleared password field",
						)
						const listed = await apiFetch(credentialPath)
						expect(listed.status).toBe(200)
						const listedBody = await listed.text()
						expect(listedBody.includes(key), "The credential list returned the key").toBe(false)
						const { data } = JSON.parse(listedBody) as {
							readonly data: ReadonlyArray<{ readonly id: string; readonly display_name: string }>
						}
						expect(data).toMatchObject([
							{ id: expect.stringMatching(/^pcrd_/u), display_name: name },
						])
						const credential = data[0]!.id
						const duplicate = `pcrd_${"a".repeat(24)}${credential.slice(-8)}`
						const other = `pcrd_${"b".repeat(24)}${credential.slice(-8)}`
						for (const [id, provider] of [
							[duplicate, "openai"],
							[other, "openrouter"],
						] as const) {
							const saved = await apiJson(`${credentialPath}/${id}`, {
								method: "PUT",
								body: { provider, display_name: name, key: "secondary-fixture-credential" },
							})
							expect([200, 201]).toContain(saved.status)
						}
						const credentialLabel = `${name} · OpenAI · ${credential}`
						const duplicateLabel = `${name} · OpenAI · ${duplicate}`

						await go("/agents/new")
						await fill(control("Name"), "Reading list helper")
						await fill(control("Model"), "gpt-5.4")
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const field = ${control("Model credential")};
									const selected = ${JSON.stringify(credential)};
									if (!field) return false;
									const labels = new Map([...field.options].map(option => [option.value, option.label]));
									if (labels.get(selected) !== ${JSON.stringify(credentialLabel)} ||
										labels.get(${JSON.stringify(duplicate)}) !== ${JSON.stringify(duplicateLabel)} ||
										labels.get(${JSON.stringify(other)}) !== ${JSON.stringify(`${name} · OpenRouter`)}) return false;
									field.value = selected;
									field.dispatchEvent(new Event("change", { bubbles: true }));
									return true;
								})()`),
							"saved provider credential option",
						)
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const field = ${control("Harness")};
									if (!field) return false;
									field.value = "codex";
									field.dispatchEvent(new Event("change", { bubbles: true }));
									return true;
								})()`),
							"Codex harness option",
						)
						await until(
							() =>
								evaluate<boolean>(
									`(${control("Model credential")})?.value === ${JSON.stringify(credential)}`,
								),
							"the same saved credential on Codex",
						)
						await click("button", "Create agent")
						await click("a", "Start session")
						await fill(control("Task"), task)
						await click("button", "Start session")
						const session = await until(async () => {
							const path = await evaluate<string>("location.pathname")
							return path.startsWith("/sessions/sess_") ? path.split("/").at(-1) : undefined
						}, "session details")
						await contains(answer)
						await waitForSession(session, (state) => state.status === "idle" && state.turn === 1)
						const sessionPath = `/v1/sessions/${session}`
						expect(await apiJson(sessionPath)).toMatchObject({
							status: 200,
							body: {
								agent: {
									harness: "codex",
									model: { id: "gpt-5.4", provider_credential_id: credential },
								},
							},
						})
						const usagePath = `${sessionPath}/usage`
						const usage = await apiJson(usagePath)
						expect(usage).toMatchObject({
							status: 200,
							body: { requests_started: 1, requests_settled: 1 },
						})
						const receiptsPath = `${usagePath}/requests`
						const receipts = await apiJson(receiptsPath)
						expect(receipts).toMatchObject({
							status: 200,
							body: { data: [{ turn: 1, status: "settled" }], next_page: null },
						})
						expect(provider.requests.length).toBe(1)
						expect(
							provider.requests[0]?.authorization === `Bearer ${key}`,
							"The provider received the selected key",
						).toBe(true)
						expect(
							provider.requests[0]?.lastUserText === task,
							"The provider received the task",
						).toBe(true)

						await go("/vaults")
						await click("button", `Revoke ${duplicateLabel}`)
						await contains(`Revoke ${name} for OpenAI? Credential ID ${duplicate}`)
						await click("button", "Cancel")
						expect(deletes).toEqual([])
						await click("button", `Revoke ${credentialLabel}`)
						await contains(`Credential ID ${credential}`)
						await click("button", "Revoke credential")
						await until(
							() =>
								evaluate<boolean>(
									`[...document.querySelectorAll("button")].some(button => button.getAttribute("aria-label") === ${JSON.stringify(`Revoke ${name} · OpenAI`)})`,
								),
							"the remaining OpenAI credential",
						)
						const revoked = await apiJson<{
							readonly data: ReadonlyArray<{ readonly id: string }>
						}>(credentialPath)
						expect(revoked.status).toBe(200)
						expect(revoked.body.data.map(({ id }) => id).sort()).toEqual([duplicate, other].sort())
						expect(deletes).toEqual([`${credentialPath}/${credential}`])
						await go(`/sessions/${session}`)
						await contains(answer)
						await fill(
							'document.querySelector("textarea[aria-label=Message]")',
							"Review the status again.",
						)
						await click("button", "Send")
						await contains(
							"Choose an active model credential on the agent and start a new session.",
						)
						await contains(answer)
						await waitForSession(session, (state) => state.status === "idle" && state.turn === 2)
						expect(await apiJson(usagePath)).toEqual(usage)
						expect(await apiJson(receiptsPath)).toEqual(receipts)
						expect(provider.requests.length).toBe(1)
					}),
				TEST_API_KEY,
			)
		} finally {
			try {
				await worker?.stop()
			} finally {
				await provider.close()
			}
		}
	},
)
