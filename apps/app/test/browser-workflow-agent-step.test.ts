import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect } from "effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { expect, it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import {
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	TEST_API_KEY,
	TEST_RUNTIME,
} from "../../api/test/helpers/ApiHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"edits pinned Agent steps and follows the recorded Workflow path to a Session and back",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const prompts: Array<string> = []
		const world = makePiDurableTestLayer(
			async (model, context) => {
				const text = extractLastUserText(context)
				assert.ok(!prompts.includes(text), `Unexpected repeated provider dispatch for ${text}`)
				prompts.push(text)
				const reply = makeAssistantReply(model, null, `Reviewed: ${text}`, 4, 2)
				return text === "Summarize missing paperwork for the queue."
					? {
							...reply,
							content: [
								{ type: "toolCall", id: "attachments", name: "receive_attachments", arguments: {} },
							],
							stopReason: "toolUse",
						}
					: reply
			},
			{ mcpTools: [] },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const api = yield* makeApiHandler
					const runWithApi = Effect.runPromiseWith(yield* Effect.context<never>())
					yield* Effect.promise(async () => {
						const apiFetch: typeof fetch = (input, init) =>
							runWithApi(
								api.fetch.pipe(
									Effect.provideService(
										HttpServerRequest.HttpServerRequest,
										HttpServerRequest.fromWeb(new Request(input, init)),
									),
									Effect.provideService(RuntimeContext, TEST_RUNTIME),
									Effect.map(HttpServerResponse.toWeb),
								),
							)
						const client = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const primary = await client.agents.create({
								name: "Intake assistant",
								model: "gpt-4o-mini",
							})
							const reviewer = await client.agents.create({
								name: "Request reviewer",
								model: "gpt-4o-mini",
								tools: [
									{
										type: "custom",
										name: "receive_attachments",
										description: "Read supplied documents.",
										input_schema: { type: "object", properties: {} },
									},
								],
							})
							const workspace = await client.environments.create({ name: "Intake" })
							const reviewSpace = await client.environments.create({ name: "Review room" })
							const graph = {
								start: "intake",
								nodes: {
									intake: {
										type: "if",
										cases: [
											{
												when: {
													all: [{ value: "{{trigger.body.review}}", op: "equals", to: true }],
												},
												then: "review",
											},
										],
										else: "handoff",
									},
									review: {
										type: "agent",
										agent: { type: "agent", id: reviewer.id, version: reviewer.version },
										environment_id: reviewSpace.id,
										custom_tools: "wait",
										prompt: "Read {{trigger.body.subject}}.",
										timeout: 120,
										then: { done: "deferred", needs_action: "filed", error: null },
									},
									handoff: { type: "agent", prompt: "Acknowledge {{trigger.body.subject}}." },
									deferred: { type: "end", result: "Review needs input" },
									filed: { type: "end", result: "Filed: {{nodes.review.output.text}}" },
								},
							} as const satisfies AutomationGraph
							const automation = await client.automations.create({
								...graph,
								name: "Handle incoming requests",
								agent: primary.id,
								environment_id: workspace.id,
								initial_events: [
									{
										type: "user.message",
										content: [{ type: "text", text: "Handle this request." }],
									},
								],
							})
							for (const agent of [primary, reviewer]) {
								expect(
									(
										await client.agents.update(agent.id, {
											version: agent.version,
											system: "Updated instructions.",
										})
									).version,
								).toBe(agent.version + 1)
							}

							const task = "Summarize {{trigger.body.subject}} for the queue."
							const handoff = "Acknowledge {{trigger.body.subject}} for intake."
							await withDashboard(
								apiFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { evaluate, send } = browser
										const { click, choose, fill, text } = connectionControls(browser)
										const step = (id: string) =>
											until(
												() =>
													evaluate<boolean>(`(() => {
										const node = [...document.querySelectorAll('[aria-label="Workflow map"] button')].find(button => button.title === ${JSON.stringify(id)})
										if (!node) return false
										if (node.getAttribute('aria-pressed') === 'true') return true
										node.click()
										return false
									})()`),
												`selecting ${id}`,
											)
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: true,
										})
										await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("Sign in")
										await click("Edit workflow")
										await step("review")
										await fill("#workflow-review-prompt", task)
										await text(`Request reviewer v${reviewer.version}`)
										expect(
											await evaluate<boolean>(
												`[...document.getElementById('workflow-review-done').options].some(({ value }) => value === 'intake' || value === 'review')`,
											),
										).toBe(false)
										await choose("workflow-review-done", "filed")
										await choose("workflow-review-needs_action", "deferred")
										await fill("#workflow-review-agent-timeout", "0")
										await until(
											() =>
												evaluate<boolean>(`document.getElementById('workflow-review-agent-timeout')?.getAttribute('aria-invalid') === 'true' &&
									[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Save workflow' && button.disabled)`),
											"blocking an invalid Agent timeout",
										)
										await step("handoff")
										await fill("#workflow-handoff-prompt", handoff)
										await text(`Intake assistant v${primary.version}`)
										await click("Wait for the turn")
										await until(
											() =>
												evaluate<boolean>(
													`document.getElementById('workflow-handoff-done') !== null`,
												),
											"the handoff’s explicit outcome fields",
										)
										await click("Hand off to the Session")
										await click("Open review")
										await until(
											() =>
												evaluate<boolean>(
													`document.activeElement?.id === 'workflow-review-agent-timeout' && document.activeElement.value === '0'`,
												),
											"restoring the unfinished Agent timeout",
										)
										await fill("#workflow-review-agent-timeout", "180")
										await fill("#workflow-sample", '{"review":true,"subject":"a return"}')
										await click("Test workflow")
										await until(
											() =>
												evaluate<boolean>(
													`[...document.querySelectorAll('[aria-label="Preview result"] pre')].some(element => element.textContent.trim() === 'Summarize a return for the queue.')`,
												),
											"the rendered draft Agent task",
										)
										expect((await client.automations.retrieve(automation.id)).revision).toBe(
											automation.revision,
										)
										await click("Save workflow")
										const saved = await until(async () => {
											const current = await client.automations.retrieve(automation.id)
											return current.revision === automation.revision + 1 ? current : undefined
										}, "the edited Workflow revision")
										expect(saved.nodes).toEqual({
											...graph.nodes,
											review: {
												...graph.nodes.review,
												prompt: task,
												timeout: 180,
												then: { done: "filed", needs_action: "deferred", error: null },
											},
											handoff: { type: "agent", prompt: handoff },
										})
										await until(
											() =>
												evaluate<boolean>(
													`[...document.querySelectorAll('[aria-label="Selected workflow node"] dt')].some(entry => entry.textContent.trim() === 'Step task' && entry.nextElementSibling.textContent.trim() === ${JSON.stringify(task)})`,
												),
											"the readable saved Agent task with the review step still selected",
										)
										await until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Selected workflow node"] a')].some(link =>
										link.textContent.trim() === ${JSON.stringify(`Request reviewer v${reviewer.version}`)} &&
										new URL(link.href).searchParams.get('version') === ${JSON.stringify(String(reviewer.version))})`),
											"the link to the exact saved Agent version",
										)
									}),
								TEST_API_KEY,
							)

							const reviewRun = async (subject: string) => {
								const receipt = await client.automations.runWithInput(automation.id, {
									input: { review: true, subject },
								})
								return until(async () => {
									const current = await client.automationRuns.retrieve(receipt.id)
									if (current.status === "failed") {
										throw new Error(`The review Workflow failed: ${JSON.stringify(current.error)}`)
									}
									return current.status === "succeeded" ? current : undefined
								}, `the review Agent’s routed result for ${subject}`)
							}
							const done = await reviewRun("a return")
							expect(done.result).toBe("Filed: Reviewed: Summarize a return for the queue.")
							expect(done.steps.map(({ node, exit }) => ({ node, exit }))).toEqual([
								{ node: "intake", exit: "case_1" },
								{ node: "review", exit: "done" },
								{ node: "filed", exit: null },
							])
							const review = done.steps.find(({ node }) => node === "review")
							assert.ok(review?.session_id)
							expect(await client.sessions.retrieve(review.session_id)).toMatchObject({
								agent: { id: reviewer.id, version: reviewer.version },
								environment_id: reviewSpace.id,
							})
							const deferred = await reviewRun("missing paperwork")
							expect(deferred.result).toBe("Review needs input")
							expect(deferred.steps.map(({ node, exit }) => ({ node, exit }))).toEqual([
								{ node: "intake", exit: "case_1" },
								{ node: "review", exit: "needs_action" },
								{ node: "deferred", exit: null },
							])

							const handedOff = await client.automations.runWithInput(automation.id, {
								input: { review: false, subject: "a return" },
							})
							const opened = await until(async () => {
								const current = await client.automationRuns.retrieve(handedOff.id)
								if (current.status === "failed") {
									throw new Error(`The handoff Workflow failed: ${JSON.stringify(current.error)}`)
								}
								return current.status === "started" && current.session_id !== null
									? current.session_id
									: undefined
							}, "the handed-off Session")
							expect(await client.sessions.retrieve(opened)).toMatchObject({
								agent: { id: primary.id, version: primary.version },
							})
							const messages = await until(async () => {
								const { data } = await client.sessions.events.list(opened, {
									types: ["user.message"],
								})
								return data.length > 0 ? data : undefined
							}, "the handed-off Session’s original task")
							expect(messages).toMatchObject([
								{
									type: "user.message",
									content: [{ type: "text", text: "Acknowledge a return for intake." }],
								},
							])
							await until(() => prompts.length >= 3, "the three Agent turns reaching the provider")
							expect(prompts).toEqual([
								"Summarize a return for the queue.",
								"Summarize missing paperwork for the queue.",
								"Acknowledge a return for intake.",
							])

							const extended = await withDashboard(
								apiFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { evaluate, send } = browser
										const { click, choose, fill } = connectionControls(browser)
										await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("Sign in")
										await click("Edit workflow")
										await until(
											() =>
												evaluate<boolean>(`(() => {
									const step = document.querySelector('[aria-label="Workflow map"] button[title="handoff"]')
									if (!step) return false
									step.click()
									return true
								})()`),
											"selecting the handoff to extend it",
										)
										await click("Add step", "summary")
										await choose("workflow-step-kind", "agent")
										await choose("workflow-step-position", "route:handoff:done")
										await click("Insert step")
										await until(
											() =>
												evaluate<boolean>(
													`document.activeElement?.matches('[aria-label="Selected workflow node"] h3') === true && document.activeElement.textContent.trim() === 'agent_1'`,
												),
											"focusing the added Agent step",
										)
										await fill(
											"#workflow-agent_1-prompt",
											"Index this response: {{nodes.handoff.output.text}}",
										)
										await click("Save workflow")
										await until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Selected workflow node"] dt')].some(entry =>
												entry.textContent.trim() === 'Step task' && entry.nextElementSibling.textContent.trim() === 'Index this response: {{nodes.handoff.output.text}}')`),
											"the saved Agent task in the read-only map",
										)
										return until(async () => {
											const current = await client.automations.retrieve(automation.id)
											return current.revision === automation.revision + 2 ? current : undefined
										}, "the inserted Agent step and awaited predecessor")
									}),
								TEST_API_KEY,
							)
							expect(extended.nodes.handoff).toEqual({
								type: "agent",
								prompt: handoff,
								then: { done: "agent_1", needs_action: null, error: null },
							})
							expect(extended.nodes.agent_1).toEqual({
								type: "agent",
								prompt: "Index this response: {{nodes.handoff.output.text}}",
								then: { done: null, needs_action: null, error: null },
							})
							const appended = await client.automations.runWithInput(automation.id, {
								input: { review: false, subject: "an exchange" },
							})
							const continued = await until(async () => {
								const run = await client.automationRuns.retrieve(appended.id)
								return run.status === "succeeded" ? run : undefined
							}, "the original and inserted Agents completing in order")
							expect(continued.steps.map(({ node, exit }) => [node, exit])).toEqual([
								["intake", "else"],
								["handoff", "done"],
								["agent_1", "done"],
							])
							expect(continued.steps.slice(1)).toEqual([
								expect.objectContaining({ agent: { id: primary.id, version: primary.version } }),
								expect.objectContaining({ agent: { id: primary.id, version: primary.version } }),
							])
							expect(prompts.slice(3)).toEqual([
								"Acknowledge an exchange for intake.",
								"Index this response: Reviewed: Acknowledge an exchange for intake.",
							])
							const firstStepSession = continued.steps[1]?.session_id
							const secondStepSession = continued.steps[2]?.session_id
							assert.ok(firstStepSession && secondStepSession)
							expect(secondStepSession).not.toBe(firstStepSession)
							expect(await client.sessions.retrieve(secondStepSession)).toMatchObject({
								automation_run: {
									automation_id: automation.id,
									run_id: continued.id,
									node: "agent_1",
								},
							})
							const runHref = `/automations/${automation.id}/runs/${continued.run}?runs=completed`
							const stepHref = `${runHref}#run-step-3`
							await withDashboard(
								apiFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { evaluate, send } = browser
										const { click } = connectionControls(browser)
										const keyCodes = { Enter: 13, Tab: 9, ArrowRight: 39 }
										const press = async (name: keyof typeof keyCodes) => {
											const key = {
												key: name,
												code: name,
												windowsVirtualKeyCode: keyCodes[name],
											}
											await send("Input.dispatchKeyEvent", {
												type: "keyDown",
												...key,
												text: name === "Enter" ? "\r" : "",
											})
											await send("Input.dispatchKeyEvent", { type: "keyUp", ...key })
										}
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: false,
										})
										await send("Page.navigate", { url: origin + runHref })
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("Sign in")
										const map = `document.querySelector('[aria-label="Workflow path"] [aria-label="Workflow map"]')`
										await until(
											() =>
												evaluate<boolean>(`(() => {
												const step = ${map}?.querySelector('button[title="intake"]')
												step?.focus()
												return step != null && document.activeElement === step
											})()`),
											"the first step in the recorded run map",
											5000,
										)
										for (const step of ["handoff", "agent_1"]) {
											await press("ArrowRight")
											await until(
												() =>
													evaluate<boolean>(`${map}?.contains(document.activeElement) === true &&
													document.activeElement.title === ${JSON.stringify(step)} &&
													document.activeElement.getAttribute('aria-pressed') === 'false'`),
												`focus on the recorded ${step} step before opening it`,
												5000,
											)
										}
										await press("Enter")
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('[aria-label="Workflow map"] button[title="agent_1"]')?.getAttribute('aria-pressed') === 'true'`,
												),
											"the second Agent step selected on the map",
											5000,
										)
										await until(
											() =>
												evaluate<boolean>(`(() => {
												const row = document.activeElement?.closest('li')
												const link = row?.querySelector('a[href^="/sessions/"]')
												return row?.querySelector('strong')?.textContent.trim() === 'agent_1' &&
													new URL(link?.href ?? location.href).pathname === ${JSON.stringify(`/sessions/${secondStepSession}`)} &&
													new URL(link.href).searchParams.get('from') === ${JSON.stringify(stepHref)}
											})()`),
											"focus on the exact run step with a Session link back to that step",
											5000,
										)
										await press("Tab")
										await press("Tab")
										await press("Enter")
										const seeSession = () =>
											until(
												() =>
													evaluate<boolean>(`location.pathname === ${JSON.stringify(`/sessions/${secondStepSession}`)} &&
												document.querySelector('[aria-label="Session transcript"]')?.textContent.includes('Index this response: Reviewed: Acknowledge an exchange for intake.') === true`),
												"the recorded second Agent Session and its original task",
											)
										await seeSession()
										const sessionHref = await evaluate<string>(
											"location.pathname + location.search",
										)
										await send("Network.clearBrowserCookies")
										await send("Page.reload")
										await until(
											() =>
												evaluate<boolean>(`location.pathname === '/sign-in' &&
												new URLSearchParams(location.search).get('redirect') === ${JSON.stringify(sessionHref)}`),
											"sign-in preserving the Session and its return step",
										)
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("Sign in")
										await seeSession()
										const returnLinks = await until(async () => {
											const links = await evaluate<ReadonlyArray<string | null>>(
												`[...document.querySelectorAll('nav[aria-label="Breadcrumb"] a, aside[aria-label="Session activity and settings"] a')]
													.filter(link => ['Run #${continued.run}', 'Open run'].includes(link.textContent.trim()))
													.map(link => link.getAttribute('href'))`,
											)
											return links.length >= 2 ? links : undefined
										}, "return links in the breadcrumb and lazy Session inspector")
										expect(returnLinks).toEqual([stepHref, stepHref])
										await click(`Run #${continued.run}`, "a")
										await until(
											() =>
												evaluate<boolean>(`(() => {
												const row = document.activeElement;
												return location.pathname + location.search + location.hash === ${JSON.stringify(stepHref)} &&
													row?.id === 'run-step-3' && row.querySelector('strong')?.textContent === 'agent_1' &&
													row.getBoundingClientRect().top < innerHeight && row.getBoundingClientRect().bottom > 0;
											})()`),
											"focus restored to the exact recorded Workflow step on the filtered run",
										)
									}),
								TEST_API_KEY,
							)
						} finally {
							await client.close()
						}
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)
