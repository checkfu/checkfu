import assert from "node:assert/strict"
import { Checkfu, secret } from "@checkfu/sdk"
import { AutomationId } from "@checkfu/sdk/Schemas"
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Clock, Deferred, Duration, Effect, Layer } from "effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { expect, it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import {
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
	"authors delay and signal Wait steps and follows their saved runtime routes",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		let now = Date.now()
		const sleepers: Array<{
			readonly wakeAt: number
			readonly deferred: Deferred.Deferred<void>
		}> = []
		const makeVirtualClock = (base: Clock.Clock): Clock.Clock => ({
			currentTimeMillisUnsafe: () => now,
			currentTimeMillis: Effect.sync(() => now),
			currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
			currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
			monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
			monotonicTimeNanos: base.monotonicTimeNanos,
			sleep: (duration) =>
				Effect.gen(function* () {
					const wakeAt = now + Duration.toMillis(duration)
					if (wakeAt <= now) {
						return
					}
					const deferred = yield* Deferred.make<void>()
					const entry = { wakeAt, deferred }
					sleepers.push(entry)
					return yield* Deferred.await(deferred).pipe(
						Effect.onInterrupt(() =>
							Effect.sync(() => {
								const index = sleepers.indexOf(entry)
								if (index >= 0) {
									sleepers.splice(index, 1)
								}
							}),
						),
					)
				}),
		})
		const { closeAll, layer } = makePiDurableTestLayer(async () =>
			assert.fail("Waiting should never dispatch a model call"),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const baseClock = yield* Clock.Clock
					const virtualClock = makeVirtualClock(baseClock)
					const clockLayer = Layer.succeed(Clock.Clock, virtualClock)
					yield* Effect.gen(function* () {
						const api = yield* makeApiHandler
						const runEffect = Effect.runPromiseWith(yield* Effect.context<never>())
						const apiFetch: typeof fetch = (input, init) =>
							runEffect(
								api.fetch.pipe(
									Effect.provideService(
										HttpServerRequest.HttpServerRequest,
										HttpServerRequest.fromWeb(new Request(input, init)),
									),
									Effect.provideService(RuntimeContext, TEST_RUNTIME),
									Effect.provideService(Clock.Clock, virtualClock),
									Effect.map(HttpServerResponse.toWeb),
								),
							)
						yield* Effect.promise(async () => {
							const client = new Checkfu({
								dangerouslyAllowBrowser: true,
								baseURL: "https://api.test",
								apiKey: TEST_API_KEY,
								fetch: apiFetch,
							})
							try {
								const agent = await client.agents.create({
									name: "Delivery assistant",
									model: "gpt-4o-mini",
								})
								const environment = await client.environments.create({ name: "Order desk" })
								const graph = {
									start: "request",
									nodes: {
										request: {
											type: "if",
											cases: [
												{
													when: {
														all: [{ value: "{{trigger.body.skip_wait}}", op: "equals", to: true }],
													},
													then: "expired",
												},
											],
											else: "complete",
										},
										complete: { type: "end", result: "Package ready for pickup" },
										expired: { type: "end", result: "Pickup confirmation expired" },
									},
								} as const satisfies AutomationGraph
								const automation = await client.automations.create({
									...graph,
									name: "Wait for pickup confirmation",
									agent: agent.id,
									environment_id: environment.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Prepare the package." }],
										},
									],
								})
								const advance = async (seconds: number) => {
									now += seconds * 1000
									const ready = sleepers.filter((entry) => entry.wakeAt <= now)
									for (const entry of ready) {
										const index = sleepers.indexOf(entry)
										if (index >= 0) {
											sleepers.splice(index, 1)
										}
										await runEffect(Deferred.succeed(entry.deferred, undefined))
									}
									await new Promise<void>((resolve) => {
										setTimeout(resolve, 20)
									})
								}
								await withDashboard(
									apiFetch,
									(origin) =>
										withChrome(chrome, async (browser) => {
											const { evaluate, send } = browser
											const { click, choose, fill, text } = connectionControls(browser)
											const node = (id: string) =>
												until(
													() =>
														evaluate<boolean>(`(() => {
											const node = document.querySelector('[aria-label="Workflow map"] button[title="${id}"]')
											if (!node) return false
											if (node.getAttribute('aria-pressed') === 'true') return true
											node.click()
											return false
										})()`),
													`selected step ${id}`,
												)
											const addWait = async (position: string) => {
												await click("Add step", "summary")
												await until(
													() =>
														evaluate<boolean>(
															"[...document.getElementById('workflow-step-kind').options].some(option => option.value === 'wait')",
														),
													"Wait in the Add step menu",
													3000,
												)
												await choose("workflow-step-kind", "wait")
												await choose("workflow-step-position", position)
												await click("Insert step")
											}
											const waitForStep = (id: string, node: string, kind: string) =>
												until(async () => {
													const run = await client.automationRuns.retrieve(id)
													return run.status === "waiting" &&
														run.wait?.node === node &&
														run.wait.kind === kind
														? run
														: undefined
												}, `the ${kind} wait on ${node}`)
											const completed = (
												id: string,
												exit: string,
												target: string,
												result: string,
											) =>
												until(async () => {
													const run = await client.automationRuns.retrieve(id)
													if (run.status === "succeeded") {
														expect(run.result).toBe(result)
														expect(run.session_id).toBeNull()
														expect(run.steps?.map(({ node, exit }) => [node, exit])).toEqual([
															["request", "else"],
															["wait_1", "out"],
															["wait_2", exit],
															[target, null],
														])
														return run
													}
												}, `the saved ${exit} route`)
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

											await addWait("route:request:else")
											await fill("#workflow-wait_1-wait-time", "15")
											await addWait("route:wait_1:out")
											await choose("workflow-wait_2-wait-kind", "signal")
											await fill("#workflow-wait_2-signal", "Needs spaces")
											await text("Start with a lowercase letter")
											await node("request")
											await text("Fix the signal name before saving or testing.")
											await click("Open wait_2 signal")
											expect(await evaluate("document.activeElement?.id")).toBe(
												"workflow-wait_2-signal",
											)
											expect(await evaluate("document.activeElement?.value")).toBe("Needs spaces")
											await fill("#workflow-wait_2-signal", "package_ready")
											await fill("#workflow-wait_2-wait-time", "0")
											await text("Enter a whole number between")
											expect(
												await evaluate<boolean>(
													"[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Save workflow' && button.disabled)",
												),
											).toBe(true)
											await fill("#workflow-wait_2-wait-time", "45")
											await choose("workflow-wait_2-timed_out", "expired")
											expect(
												await evaluate<boolean>(`(() => {
										const panel = document.querySelector('[aria-label="Selected workflow node"]')
										const delay = document.querySelector('#workflow-wait_2-wait-kind option[value="delay"]')
										return delay.disabled && panel.scrollWidth <= panel.clientWidth + 1
									})()`),
											).toBe(true)
											await click("Save workflow")
											const saved = await until(async () => {
												const changed = await client.automations.retrieve(automation.id)
												return changed.revision === automation.revision + 1 ? changed : undefined
											}, "the saved Wait configuration")
											expect(saved.nodes).toEqual({
												...graph.nodes,
												request: { ...graph.nodes.request, else: "wait_1" },
												wait_1: { type: "wait", for: 15, then: { out: "wait_2" } },
												wait_2: {
													type: "wait",
													until: { signal: "package_ready", timeout: 45 },
													then: { out: "complete", timed_out: "expired" },
												},
											})
											await text("When the signal arrives")
											await text("package_ready")
											const selectionVisible = () =>
												evaluate<boolean>(`(() => {
													const map = document.querySelector('[aria-label="Workflow map"]')
													const selected = map?.querySelector('button[aria-pressed="true"]')
													if (selected?.title !== "wait_2") return false
													const card = selected.getBoundingClientRect()
													const frame = map.getBoundingClientRect()
													return card.left >= frame.left && card.right <= frame.right
												})()`)
											await until(selectionVisible, "the saved selection visible in the map")
											await click("Edit workflow")
											await until(
												() =>
													evaluate<boolean>(
														"document.getElementById('workflow-wait_2-signal')?.value === 'package_ready'",
													),
												"the saved signal open for editing",
											)
											await until(
												selectionVisible,
												"the selection visible after reopening the editor",
											)
											await click("Cancel")
											await click("Run now")
											const first = await until(
												async () =>
													(
														await client.automationRuns.list({
															automation_id: AutomationId.make(automation.id),
															status: "waiting",
														})
													).data[0],
												"the run created in Chrome",
											)
											const delay = await waitForStep(first.id, "wait_1", "delay")
											expect(delay.wait?.expires_at).toBe(new Date(now + 15_000).toISOString())
											await advance(14)
											expect((await client.automationRuns.retrieve(first.id)).wait?.node).toBe(
												"wait_1",
											)
											await advance(2)
											const signal = await waitForStep(first.id, "wait_2", "signal")
											expect(signal.wait?.message).toBe("package_ready")
											await send("Page.navigate", {
												url: `${origin}/automations/${automation.id}/runs/${signal.run}`,
											})
											await text("wait_2 (signal)")
											await text("package_ready")
											const permit = await client.automationRuns.signalToken(first.id)
											expect(permit.node).toBe("wait_2")
											expect(
												await client.automationRuns.resume(first.id, {
													...permit,
													token: secret(permit.token),
												}),
											).toMatchObject({
												run_id: first.id,
												resolution: "received",
											})
											await completed(first.id, "out", "complete", "Package ready for pickup")
											await until(
												() =>
													evaluate<boolean>(
														"document.querySelector('[aria-label=\"Run details\"]')?.innerText.includes('Package ready for pickup') === true",
													),
												"the completed result on the open Run page",
												12_000,
											)

											const second = await client.automations.runWithInput(automation.id, {
												input: {},
											})
											await waitForStep(second.id, "wait_1", "delay")
											await advance(16)
											const pending = await waitForStep(second.id, "wait_2", "signal")
											expect(pending.wait?.expires_at).toBe(new Date(now + 45_000).toISOString())
											await advance(46)
											const timedOut = await completed(
												second.id,
												"timed_out",
												"expired",
												"Pickup confirmation expired",
											)
											await send("Page.navigate", {
												url: `${origin}/automations/${automation.id}/runs/${timedOut.run}`,
											})
											await text("Pickup confirmation expired")
										}),
									TEST_API_KEY,
								)
							} finally {
								await client.close()
							}
						})
					}).pipe(Effect.provide(layer.pipe(Layer.provideMerge(clockLayer))))
				}).pipe(Effect.scoped),
			)
		} finally {
			await closeAll()
		}
	},
)
