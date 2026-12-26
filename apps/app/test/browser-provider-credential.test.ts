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
	"adds a provider key during the first Session and protects its use and revocation",
	{ tags: ["acceptance"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the provider credential browser journey")
		const key = "browser-fixture-credential"
		const name = "Reading list key"
		const agentKey = "editor-fixture-credential"
		const agentKeyName = "Catalog agent key"
		const agentName = "Reading list helper"
		const agentInstructions = "Make a concise reading list."
		const firstTask = "List the titles in the reading room."
		const task = "Summarize the reading list status."
		const answer = "The reading list is ready."
		const modelSearch = "gpt-6."
		const selectedModel = "gpt-6.2-sol"
		const rejected = "Check the list with a key the provider has rejected."
		const provider = await startFakeOpenAIResponsesServer(({ lastUserText }) =>
			lastUserText === rejected
				? { kind: "http_error", status: 401, message: `Revoked key Bearer ${agentKey}` }
				: { kind: "reply", text: answer },
		)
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
			const { apiFetch, apiJson, listAllEvents, waitForSession } = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const deletes: Array<string> = []
			const creates: Array<string> = []
			const attempts: Array<string | null> = []
			const modelReads: Array<ReadonlyArray<{ readonly id: string }>> = []
			const credentialPath = "/v1/provider_credentials"
			let duplicate = ""
			const forward: typeof fetch = async (input, init) => {
				const request = new Request(input, init)
				const url = new URL(request.url)
				if (request.method === "DELETE") {
					deletes.push(url.pathname)
				}
				const response = await fetch(new Request(baseUrl + url.pathname + url.search, request))
				if (
					request.method === "GET" &&
					url.pathname === "/v1/models" &&
					url.searchParams.get("search") === modelSearch
				) {
					expect(response.status).toBe(200)
					const { data } = (await response.clone().json()) as {
						readonly data: ReadonlyArray<{ readonly id: string }>
					}
					modelReads.push(data)
				}
				if (request.method === "POST" && url.pathname === credentialPath) {
					attempts.push(request.headers.get("idempotency-key"))
					expect(response.status).toBe(201)
					const { id } = (await response.clone().json()) as { readonly id: string }
					if (!creates.includes(id)) {
						creates.push(id)
					}
					if (attempts.length === 1) {
						const created = await apiJson<{ readonly id: string }>(credentialPath, {
							method: "POST",
							body: { provider: "openai", display_name: name, key: "secondary-fixture-credential" },
						})
						expect(created.status).toBe(201)
						duplicate = created.body.id
						return new Response(null, { status: 503 })
					}
				}
				return response
			}
			await withDashboard(
				forward,
				(origin) =>
					withChrome(chrome, async (browser) => {
						const { send, evaluate } = browser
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
										field.select();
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
						await go("/sessions")
						await contains("Sign in")
						await fill('document.querySelector("input[name=key]")', TEST_API_KEY)
						await click("button", "Sign in")
						await click("a", "New session")
						await fill(control("Task"), firstTask)
						await fill(control("Agent name"), "Reading room helper")
						await click("button", "Browse models")
						await fill(control("Model"), modelSearch)
						const beforeKey = await until(
							async () => modelReads[0],
							"the catalog before saving a key",
						)
						expect(beforeKey.map(({ id }) => id)).not.toContain(selectedModel)
						expect(await evaluate<boolean>(`Boolean(${control("Environment name")})`)).toBe(false)
						const draftDocument = await evaluate<number>("performance.timeOrigin")
						await until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll("main button, main a")].some(control =>
									["Add provider key", "Manage provider keys (new tab)"].includes(control.textContent.trim()))`),
							"the provider key setup action",
						)
						expect(
							await evaluate<boolean>(
								`[...document.querySelectorAll("main button")].some(button => button.textContent.trim() === "Add provider key")`,
							),
						).toBe(true)
						await click("button", "Add provider key")
						await until(
							() => evaluate<boolean>(`document.activeElement === ${control("Credential name")}`),
							"focus in the inline credential form",
						)
						await fill(control("Credential name"), "Unused credential")
						await click("button", "Cancel")
						await until(
							() =>
								evaluate<boolean>(
									`document.activeElement?.textContent.trim() === "Add provider key"`,
								),
							"focus returned to Add provider key",
						)
						expect(creates).toEqual([])
						await evaluate(`(() => {
							const observer = new MutationObserver(() => {
								const key = document.querySelector("#provider-credential-key");
								if (!key) return;
								observer.disconnect();
								key.focus();
								const initialFocus = document.activeElement?.id;
								requestAnimationFrame(() => requestAnimationFrame(() => {
									window.reopenedCredentialFocus = [initialFocus, document.activeElement?.id];
								}));
							});
							observer.observe(document.querySelector("main"), { childList: true, subtree: true });
						})()`)
						await click("button", "Add provider key")
						await until(
							() => evaluate<boolean>("Array.isArray(window.reopenedCredentialFocus)"),
							"the credential form's initial focus work to finish",
						)
						expect(await evaluate("window.reopenedCredentialFocus")).toEqual([
							"provider-credential-key",
							"provider-credential-key",
						])
						await until(
							() => evaluate<boolean>(`(${control("Credential name")})?.value === ""`),
							"a fresh credential form after cancellation",
						)
						await fill(control("Credential name"), name)
						await fill(control("API key"), key)
						await click("button", "Add credential")
						await until(
							() =>
								evaluate<boolean>(`!document.querySelector('main input[autocomplete="new-password"]') &&
								[...(${control("Model credential")})?.selectedOptions ?? []].some(option => option.textContent.includes(${JSON.stringify(name)}))`),
							"the exact saved credential selected without a manual refresh",
						)
						const listed = await apiFetch(credentialPath)
						expect(listed.status).toBe(200)
						const listedBody = await listed.text()
						expect(listedBody.includes(key), "The credential list returned the key").toBe(false)
						const { data } = JSON.parse(listedBody) as {
							readonly data: ReadonlyArray<{ readonly id: string; readonly display_name: string }>
						}
						expect(data).toHaveLength(2)
						const credential = creates[0]
						assert.ok(credential)
						expect(data).toEqual(
							expect.arrayContaining([
								expect.objectContaining({ id: duplicate, display_name: name }),
								expect.objectContaining({ id: credential, display_name: name }),
							]),
						)
						expect(creates).toEqual([credential])
						expect(attempts).toHaveLength(2)
						expect(attempts[1]).toBe(attempts[0])
						expect(await evaluate<string>(`(${control("Model credential")})?.value`)).toBe(
							credential,
						)
						expect(
							await evaluate<boolean>(
								`document.activeElement?.textContent.trim() === "Add provider key"`,
							),
						).toBe(true)
						expect(
							await evaluate<boolean>(`[document.body.textContent, ...Object.values(sessionStorage),
							...Object.values(localStorage)].some(value => value.includes(${JSON.stringify(key)}))`),
						).toBe(false)
						expect(await evaluate<string>(`(${control("Task")})?.value`)).toBe(firstTask)
						expect(await evaluate<string>(`(${control("Agent name")})?.value`)).toBe(
							"Reading room helper",
						)
						expect(await evaluate<string>(`(${control("Model")})?.value`)).toBe(modelSearch)
						const catalog = await apiJson<{
							readonly data: ReadonlyArray<{ readonly id: string }>
						}>(`/v1/models?search=${encodeURIComponent(modelSearch)}`)
						expect(catalog.status).toBe(200)
						expect(catalog.body.data.map(({ id }) => id)).toContain(selectedModel)
						await until(
							async () =>
								modelReads.slice(1).some((rows) => rows.some(({ id }) => id === selectedModel)),
							"the refreshed catalog with the newly available model",
							5000,
						)
						await click("button", selectedModel)
						expect(await evaluate<string>(`(${control("Model")})?.value`)).toBe(selectedModel)
						expect(await evaluate<number>("performance.timeOrigin")).toBe(draftDocument)
						await click("button", "Create agent")
						await click("button", "New environment")
						await fill(control("Environment name"), "Reading list workspace")
						await click("button", "Create environment")
						await click("button", "Start session")
						const currentSession = () =>
							until(async () => {
								const path = await evaluate<string>("location.pathname")
								return path.startsWith("/sessions/sess_") ? path.split("/").at(-1) : undefined
							}, "session details")
						const firstSession = await currentSession()
						await waitForSession(
							firstSession,
							(state) => state.status === "idle" && state.turn === 1,
							60_000,
							signal,
						)
						await contains(answer)
						const savedFirst = await apiJson<{ readonly environment_id: string }>(
							`/v1/sessions/${firstSession}`,
						)
						expect(savedFirst).toMatchObject({
							status: 200,
							body: {
								agent: {
									name: "Reading room helper",
									model: { id: selectedModel, provider_credential_id: credential },
								},
							},
						})
						expect(
							await apiJson(`/v1/environments/${savedFirst.body.environment_id}`),
						).toMatchObject({
							status: 200,
							body: { name: "Reading list workspace" },
						})
						expect(provider.requests.length).toBe(1)
						expect(
							provider.requests[0]?.authorization === `Bearer ${key}`,
							"The first Session used the saved key",
						).toBe(true)
						expect(provider.requests[0]?.lastUserText).toBe(firstTask)

						const savedOther = await apiJson<{ readonly id: string }>(credentialPath, {
							method: "POST",
							body: {
								provider: "openrouter",
								display_name: name,
								key: "secondary-fixture-credential",
							},
						})
						expect(savedOther.status).toBe(201)
						const other = savedOther.body.id
						const credentialLabel = `${name} · OpenAI · ${credential}`
						const duplicateLabel = `${name} · OpenAI · ${duplicate}`

						await send("Emulation.setDeviceMetricsOverride", {
							width: 390,
							height: 844,
							deviceScaleFactor: 1,
							mobile: false,
						})
						await go("/agents/new")
						await fill(control("Name"), agentName)
						await fill(control("Model"), "gpt-5.4")
						await fill(control("System prompt"), agentInstructions)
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
								evaluate<boolean>(
									`(${control("Model credential")})?.value === ${JSON.stringify(credential)}`,
								),
							"the same saved credential on Pi",
						)
						const editorDocument = await evaluate<number>("performance.timeOrigin")
						expect(
							await evaluate<boolean>(`[...document.querySelectorAll("main button")].some(button =>
								button.textContent.trim() === "Add provider key")`),
						).toBe(true)
						await click("button", "Add provider key")
						await until(
							() => evaluate<boolean>(`document.activeElement === ${control("Credential name")}`),
							"focus moved to the new credential name",
						)
						expect(
							await evaluate<boolean>(`(() => {
							const viewport = document.documentElement
							const form = (${control("Credential name")})?.form
							return viewport.scrollWidth <= viewport.clientWidth && !!form &&
								[...form.querySelectorAll('input, select, button')].every(control => {
									const { left, right, width } = control.getBoundingClientRect()
									return width > 0 && left >= 0 && right <= viewport.clientWidth
								})
						})()`),
						).toBe(true)
						await click("button", "Cancel")
						await until(
							() =>
								evaluate<boolean>(`(${control("Model credential")})?.value === ${JSON.stringify(credential)} &&
								document.activeElement?.textContent.trim() === "Add provider key"`),
							"the original editor selection and focus after cancelling",
						)
						expect(creates).toHaveLength(1)
						await click("button", "Add provider key")
						await fill(control("Credential name"), agentKeyName)
						await fill(control("API key"), agentKey)
						await click("button", "Add credential")
						await until(
							() =>
								evaluate<boolean>(`!document.querySelector('main input[autocomplete="new-password"]') &&
								[...(${control("Model credential")})?.selectedOptions ?? []].some(option => option.textContent.includes(${JSON.stringify(agentKeyName)}))`),
							"the new key selected inside the Agent editor",
						)
						const editorCredential = creates[1]
						assert.ok(editorCredential)
						expect(creates).toEqual([credential, editorCredential])
						expect(
							await evaluate(`[location.pathname, performance.timeOrigin, ${control("Name")}.value,
								${control("Model")}.value, ${control("System prompt")}.value,
								${control("Model credential")}.value]`),
						).toEqual([
							"/agents/new",
							editorDocument,
							agentName,
							"gpt-5.4",
							agentInstructions,
							editorCredential,
						])
						expect(
							await evaluate<boolean>(
								`document.activeElement?.textContent.trim() === "Add provider key"`,
							),
						).toBe(true)
						expect(
							await evaluate<boolean>(`[document.body.textContent, ...Object.values(sessionStorage),
							...Object.values(localStorage)].some(value => value.includes(${JSON.stringify(agentKey)}))`),
						).toBe(false)
						const readAgents = () =>
							apiJson<{
								readonly data: ReadonlyArray<{ readonly id: string; readonly name: string }>
							}>("/v1/agents")
						const beforeCreate = await readAgents()
						expect(beforeCreate.status).toBe(200)
						expect(beforeCreate.body.data.some(({ name }) => name === agentName)).toBe(false)
						await click("button", "Create and test")
						const testAgent = await until(
							() =>
								evaluate<string | null>(`location.pathname === "/sessions/new" &&
								new URLSearchParams(location.search).get("agent_version") === "1"
									? new URLSearchParams(location.search).get("agent") : null`),
							"the new Agent revision pinned for the test Session",
						)
						expect(
							(await readAgents()).body.data.filter(({ name }) => name === agentName),
						).toMatchObject([{ id: testAgent, name: agentName }])
						expect(await apiJson(`/v1/agents/${testAgent}?version=1`)).toMatchObject({
							status: 200,
							body: {
								version: 1,
								name: agentName,
								system: agentInstructions,
								model: { id: "gpt-5.4", provider_credential_id: editorCredential },
							},
						})
						await send("Emulation.clearDeviceMetricsOverride")
						await fill(control("Task"), task)
						await click("button", "Start session")
						const session = await currentSession()
						const sessionPath = `/v1/sessions/${session}`
						expect(await apiJson(sessionPath)).toMatchObject({
							status: 200,
							body: {
								agent: {
									id: testAgent,
									version: 1,
									model: { id: "gpt-5.4", provider_credential_id: editorCredential },
								},
							},
						})
						await waitForSession(
							session,
							(state) => state.status === "idle" && state.turn === 1,
							60_000,
							signal,
						)
						await contains(answer)
						const usagePath = `${sessionPath}/usage`
						const usage = await apiJson(usagePath)
						expect(usage).toMatchObject({
							status: 200,
							body: { requests_started: 1, requests_settled: 1 },
						})
						const receiptsPath = `${usagePath}/requests`
						const readReceipts = () =>
							apiJson<{ readonly data: ReadonlyArray<{ readonly turn: number }> }>(receiptsPath)
						const receipts = await readReceipts()
						expect(receipts).toMatchObject({
							status: 200,
							body: { data: [{ turn: 1, status: "settled" }], next_page: null },
						})
						expect(provider.requests.length).toBe(2)
						expect(
							provider.requests[1]?.authorization === `Bearer ${agentKey}`,
							"The provider received the selected key",
						).toBe(true)
						expect(
							provider.requests[1]?.lastUserText === task,
							"The provider received the task",
						).toBe(true)

						await fill('document.querySelector("textarea[aria-label=Message]")', rejected)
						await click("button", "Send")
						const rejection = "OpenAI returned 401: Revoked key [redacted]"
						await contains(rejection)
						await contains(answer)
						expect(
							await evaluate<boolean>(
								`document.body.innerText.includes(${JSON.stringify(agentKey)})`,
							),
						).toBe(false)
						await waitForSession(session, (state) => state.status === "idle" && state.turn === 2)
						expect(
							(await listAllEvents(session)).filter(({ type }) => type === "session.error"),
						).toMatchObject([
							{
								error: {
									type: "model_authentication_error",
									message: `${rejection}. The request used the saved provider credential ${editorCredential}; replace its key on the Models page of the Dashboard, with "checkfu provider-credentials update" or with POST /v1/provider_credentials/${editorCredential}.`,
									retry_status: { type: "exhausted" },
								},
							},
						])
						expect(
							provider.requests.filter(({ lastUserText }) => lastUserText === rejected),
						).toHaveLength(1)
						await expect.poll(readReceipts, { timeout: 30_000 }).toMatchObject({
							status: 200,
							body: {
								data: expect.arrayContaining([
									{ ...receipts.body.data[0] },
									expect.objectContaining({
										turn: 2,
										status: "settled",
										usage: {
											input_tokens: 0,
											output_tokens: 0,
											cache_read_input_tokens: 0,
											cache_creation_input_tokens: 0,
											cache_creation: {
												ephemeral_5m_input_tokens: 0,
												ephemeral_1h_input_tokens: 0,
											},
										},
									}),
								]),
							},
						})
						const afterRejected = await readReceipts()
						expect(afterRejected.body.data).toHaveLength(2)
						const usageAfterRejected = await apiJson(usagePath)

						await go("/models")
						await click("button", `Revoke ${duplicateLabel}`)
						await contains(`Revoke ${name} for OpenAI? Credential ID ${duplicate}`)
						await click("button", "Cancel")
						expect(deletes).toEqual([])
						await click("button", `Revoke ${agentKeyName} · OpenAI`)
						await contains(`Credential ID ${editorCredential}`)
						await click("button", "Revoke credential")
						await until(
							() =>
								evaluate<boolean>(
									`[...document.querySelectorAll("button")].every(button => button.getAttribute("aria-label") !== ${JSON.stringify(`Revoke ${agentKeyName} · OpenAI`)})`,
								),
							"the editor credential removed from the Models page",
						)
						const revoked = await apiJson<{
							readonly data: ReadonlyArray<{ readonly id: string }>
						}>(credentialPath)
						expect(revoked.status).toBe(200)
						expect(revoked.body.data.map(({ id }) => id).sort()).toEqual(
							[credential, duplicate, other].sort(),
						)
						expect(deletes).toEqual([`${credentialPath}/${editorCredential}`])
						await go(`/sessions/${session}`)
						await contains(answer)
						await fill(
							'document.querySelector("textarea[aria-label=Message]")',
							"Review the status again.",
						)
						await click("button", "Send")
						await contains(
							`Model credential ${editorCredential} is no longer available. Choose an active one for the agent, or for the workspace's default model if the agent uses it, then start a new session or move this one to the new agent version`,
						)
						await contains(answer)
						await waitForSession(session, (state) => state.status === "idle" && state.turn === 3)
						expect(await apiJson(usagePath)).toEqual(usageAfterRejected)
						expect(await readReceipts()).toEqual(afterRejected)
						expect(provider.requests.length).toBe(3)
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
