import { createHash } from "node:crypto"
import { DEFAULT_WORKSPACE_ID, MAX_MEMORIES_PER_STORE } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import { expect, it } from "vitest"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

interface RunBody {
	readonly id: string
	readonly status: string
	readonly result?: string
	readonly steps?: ReadonlyArray<AutomationRunStep>
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")
const between = (text: string, open: string, close: string) =>
	text.slice(text.indexOf(open) + open.length, text.indexOf(close)).trim()
const factsIn = (text: string) => text.match(/fact [a-z0-9]+/g) ?? []

it(
	"folds two weeks of sessions into notes a chunk at a time within the budget, reads no transcript twice, and keeps a note written by hand during the run",
	{ timeout: 120_000 },
	async () => {
		const prompts: Array<string> = []
		// What the test writes into the notes file by hand while the next model call is out.
		const handEdits: Array<(notes: string) => string> = []
		let writeByHand: (content: string) => void = () => {}
		const notesNow = { read: (): string => "" }
		let hang = false
		let free = false
		let unknown = false
		let previousObject = false
		let omitPricingFlag = false
		let unrelatedCharge = false
		let mergeUnpriced = false
		let responseText: string | undefined
		let duringRead: (() => Effect.Effect<void>) | undefined
		let cutAt: "usage stored" | "committed" | "ack" | "refusal" | undefined
		const { layer, closeAll, tenantClient, automationClient } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Noted.", 1, 1),
			{
				wrapAutomationClient: (client) => ({
					...client,
					forRun: (runId) => {
						const run = client.forRun(runId)
						return {
							...run,
							recordModelUsage: (usage, priced) =>
								Effect.tap(
									run.recordModelUsage(usage, priced).pipe(
										Effect.map(({ previous, ...receipt }) => {
											if (previousObject || previous === undefined) {
												return receipt
											}
											const { unpriced: _unpriced, ...legacy } = previous
											return { ...receipt, previous: omitPricingFlag ? legacy : previous }
										}),
									),
									() => {
										if (cutAt !== "usage stored") {
											return Effect.void
										}
										cutAt = undefined
										if (unrelatedCharge) {
											return Effect.andThen(
												run.recordModelUsage({ ...usage, id: usage.id + "/other" }, false),
												Effect.never,
											)
										}
										return Effect.never
									},
								),
							patchDetails: (patch) => {
								if (
									(cutAt !== "ack" ||
										!patch.position_json?.includes('"consolidation"') ||
										patch.position_json.includes('"pending":{')) &&
									(cutAt !== "refusal" || !patch.progress_json?.includes("budget_reached")) &&
									(cutAt !== "committed" || !patch.progress_json?.includes('"stopped":"budget"'))
								) {
									return run.patchDetails(patch)
								}
								cutAt = undefined
								return Effect.never
							},
						}
					},
				}),
				workflowModelDispatch: (workspace, credential, body) =>
					Effect.gen(function* () {
						const sent = yield* Effect.promise(() =>
							credentials.store.dispatchWorkflowModel(workspace, credential, body),
						)
						const { model, messages } = JSON.parse(sent.text) as {
							model: string
							messages: [{ content: string }]
						}
						models.push(model)
						const prompt = messages[0].content
						prompts.push(prompt)
						if (duringRead) {
							yield* duringRead()
						}
						if (hang) {
							hang = false
							return yield* Effect.never
						}
						const edit = handEdits.shift()
						if (edit !== undefined) {
							writeByHand(edit(notesNow.read()))
						}
						let reply: string
						if (prompt.includes("<sessions>")) {
							const notes = between(prompt, "<notes>", "</notes>")
							const learned = factsIn(between(prompt, "<sessions>", "</sessions>")).map(
								(fact) => `- ${fact}`,
							)
							reply = [notes === "" ? "# Notes" : notes, ...learned].join("\n")
						} else if (prompt === "Hello") {
							reply = "Hi"
						} else {
							const person = between(prompt, "<edit by a person>", "</edit by a person>")
							const job = between(
								prompt,
								"<edit by the consolidation job>",
								"</edit by the consolidation job>",
							)
							const kept = person.split("\n")
							reply = [...kept, ...job.split("\n").filter((line) => !kept.includes(line))].join(
								"\n",
							)
						}
						return {
							status: 200,
							text: JSON.stringify({
								choices: [{ finish_reason: "stop", message: { content: responseText ?? reply } }],
								usage: {
									prompt_tokens: 100,
									completion_tokens: 20,
									...(unknown || (mergeUnpriced && prompt.includes("<edit by a person>"))
										? {}
										: { cost: free ? 0 : 0.001 }),
									is_byok: false,
								},
							}),
						}
					}),
			},
		)
		const models: Array<string> = []
		// Echo the provider request so the fixture answers the same prompt the wire carries.
		const credentials = makeProviderCredentialTestStore(async (input, init) => {
			const request = new Request(input, init)
			return request.method === "POST"
				? new Response(await request.text())
				: Response.json({ data: [] })
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					let keys = 0
					const call = <A>(method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: { ...AUTH_HEADERS, "idempotency-key": `fold-${++keys}` },
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as A,
							}
						})
					const runOnce = (automationId: string) =>
						Effect.gen(function* () {
							const queued = yield* call<RunBody>("POST", `/v1/automations/${automationId}/run`)
							expect(queued.status).toBe(201)
							const settled = yield* call<RunBody>(
								"GET",
								`/v1/automation_runs/${queued.body.id}`,
							).pipe(
								Effect.repeat({
									while: ({ body }) => body.status === "queued" || body.status === "running",
									schedule: Schedule.spaced("50 millis"),
									times: 100,
								}),
							)
							return settled.body
						})
					const foldStep = (run: RunBody) => run.steps?.find(({ node }) => node === "fold")

					const credential = yield* call<{ readonly id: string }>(
						"POST",
						"/v1/provider_credentials",
						{ provider: "openrouter", display_name: "Notes model", key: "sk-or-fixture" },
					)
					expect(credential.status).toBe(201)
					const agent = yield* call<{ readonly id: string }>("POST", "/v1/agents", {
						name: "Support",
						model: "gpt-4o-mini",
					})
					const environment = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
						name: "Env",
					})
					const store = yield* call<{ readonly id: string }>("POST", "/v1/memory_stores", {
						name: "Support notes",
					})
					expect(store.status).toBe(201)
					const tenant = tenantClient.storeFor(DEFAULT_WORKSPACE_ID)
					notesNow.read = () => tenant.getMemoryByPathV2(store.body.id, "/notes.md")?.content ?? ""
					writeByHand = (content) => {
						const current = tenant.getMemoryByPathV2(store.body.id, "/notes.md")
						expect(
							tenant.writeMemoryV2({
								id: current?.id ?? "mem_by_hand",
								workspace_id: DEFAULT_WORKSPACE_ID,
								memory_store_id: store.body.id,
								path: "/notes.md",
								content,
								content_sha256: sha256(content),
								content_size_bytes: Buffer.byteLength(content),
								precondition: { type: "none" },
								max_memories: MAX_MEMORIES_PER_STORE,
							}).status,
						).toBe("written")
					}

					// A later turn, and the idle status a Session object sends its workspace when the turn
					// ends: the in-memory Session of this test sends none, so the test records it.
					let synced = yield* Clock.currentTimeMillis
					const laterTurn = (session: string, text: string) =>
						Effect.gen(function* () {
							yield* sendAndSettle(apiFetch, session, [text], 2)
							synced += 1000
							tenant.recordListingRows(
								[
									{
										kind: "session",
										id: session,
										workspace_id: DEFAULT_WORKSPACE_ID,
										created_at: synced,
										agent_id: null,
										status: 0,
										resource_created_at: null,
										resource_name_search: null,
										resource_name_version: null,
										session_agent_version: null,
										session_title_search: null,
										file_name_search: null,
										file_session_id: null,
										deployment_id: null,
										run_trigger: null,
										run_has_error: null,
										run_status: null,
										session_status: "idle",
										session_status_seq: synced,
										session_requires_action: 0,
									},
								],
								[],
							)
						})

					// Two weeks, two sessions a day, each with something to remember.
					const sessions: Array<string> = []
					for (let day = 1; day <= 14; day++) {
						for (const part of ["a", "b"]) {
							const session = yield* call<{ readonly id: string }>("POST", "/v1/sessions", {
								agent: agent.body.id,
								environment_id: environment.body.id,
							})
							yield* sendAndSettle(
								apiFetch,
								session.body.id,
								[`Day ${day}: fact d${day}${part}`],
								1,
							)
							sessions.push(session.body.id)
						}
					}

					const foldInto = (path: string, cap: number | null = 1000) => ({
						name: "Fold support notes",
						start: "fold",
						nodes: {
							fold: {
								type: "consolidate",
								agent_id: agent.body.id,
								memory_store_id: store.body.id,
								path,
								model: "openrouter/anthropic/claude-sonnet-5.5",
								provider_credential_id: credential.body.id,
								...(cap === null ? {} : { max_cost_micro_usd: cap }),
								then: { out: "done", none: "idle", conflict: "clash", error: null },
							},
							done: { type: "end", result: "folded" },
							idle: { type: "end", result: "nothing new" },
							clash: { type: "end", result: "conflict" },
						},
					})
					const automation = yield* call<{ readonly id: string }>(
						"POST",
						"/v1/automations",
						foldInto("/notes.md"),
					)
					expect(automation.status).toBe(201)
					expect(yield* call("DELETE", `/v1/memory_stores/${store.body.id}`)).toMatchObject({
						status: 409,
						body: { error: { automation_id: automation.body.id } },
					})

					const archiveAgent = call("POST", `/v1/agents/${agent.body.id}/archive`)
					const inUse = {
						status: 409,
						body: {
							error: {
								code: "automation_dependency_in_use",
								automation_id: automation.body.id,
							},
						},
					}
					expect(yield* archiveAgent).toMatchObject(inUse)
					expect(tenant.archiveAgentV2({ id: agent.body.id })).toEqual({
						status: "in_use",
						automation_id: automation.body.id,
					})
					// An Automation saved before the workspace kept this reference still holds the Agent.
					tenant.clearAutomationResourceRefs(automation.body.id)
					expect(yield* archiveAgent).toMatchObject(inUse)

					// The budget stops the first run after its first chunk of twenty sessions commits.
					const until = (done: () => boolean) =>
						Effect.sync(done).pipe(
							Effect.repeat({
								until: (reached) => reached,
								schedule: Schedule.spaced("20 millis"),
								times: 250,
							}),
						)
					const executor = yield* AutomationRunExecutor
					const cutAndTakeUp = (
						automationId: string,
						at: NonNullable<typeof cutAt>,
						beforeRecovery?: () => void,
					) =>
						Effect.gen(function* () {
							cutAt = at
							const { id } = (yield* call<RunBody>("POST", `/v1/automations/${automationId}/run`))
								.body
							yield* until(() => cutAt === undefined)
							const runStore = automationClient.runStoreFor(id)
							const run = runStore.getRun()
							if (cutAt !== undefined || run === null) {
								throw new Error("Expected the run to be cut")
							}
							beforeRecovery?.()
							yield* executor.drivePiece({ runId: id, meta: run, recovering: true })
							yield* until(() => runStore.getRun()?.status !== "running")
							return { id, status: runStore.getRun()?.status, spend: runStore.getModelSpend() }
						})
					const interrupted = yield* cutAndTakeUp(automation.body.id, "committed")
					expect(interrupted.spend).toEqual({ spent_micro_usd: 1000, unpriced_requests: 0 })
					expect(prompts).toHaveLength(1)
					expect(models).toEqual(["anthropic/claude-sonnet-5.5"])
					expect(
						tenant.listUsageLedgerRows({ workspace_id: DEFAULT_WORKSPACE_ID }).entries,
					).toContainEqual(
						expect.objectContaining({
							automation_run_id: interrupted.id,
							model: "openrouter/anthropic/claude-sonnet-5.5",
							cost_micro_usd: 1000,
						}),
					)
					const first = (yield* call<RunBody>("GET", `/v1/automation_runs/${interrupted.id}`)).body
					expect(first).toMatchObject({ status: "succeeded", result: "folded" })
					expect(foldStep(first)).toMatchObject({
						exit: "out",
						output: { chunks: 1, sessions: 20, cost_micro_usd: 1000, stopped: "budget" },
						input_tokens: 100,
						output_tokens: 20,
					})
					const recovered = yield* cutAndTakeUp(automation.body.id, "ack")
					expect(recovered.spend).toEqual({ spent_micro_usd: 1000, unpriced_requests: 0 })
					const second = (yield* call<RunBody>("GET", `/v1/automation_runs/${recovered.id}`)).body
					expect(foldStep(second)).toMatchObject({
						exit: "out",
						output: { chunks: 1, sessions: 8, stopped: "budget" },
					})
					const third = yield* runOnce(automation.body.id)
					expect(third).toMatchObject({ result: "nothing new" })
					expect(foldStep(third)).toMatchObject({ exit: "none", output: { chunks: 0 } })

					// Every fact went to the model once, and the notes hold all 28.
					expect(prompts).toHaveLength(2)
					const asked = prompts.flatMap((prompt) =>
						factsIn(between(prompt, "<sessions>", "</sessions>")),
					)
					expect(asked.toSorted()).toEqual(
						Array.from({ length: 14 }, (_, day) => [`fact d${day + 1}a`, `fact d${day + 1}b`])
							.flat()
							.toSorted(),
					)
					expect(factsIn(notesNow.read())).toHaveLength(28)

					// A new turn in the first session is read alone: its earlier message is not sent again.
					yield* laterTurn(sessions[0] ?? "", "Later: fact late")
					// While the model works, a person adds a note at the top of the file.
					handEdits.push((notes) =>
						notes.replace("# Notes", "# Notes\n- by hand: ask before deploys"),
					)
					const fourth = yield* runOnce(automation.body.id)
					expect(foldStep(fourth)).toMatchObject({
						exit: "out",
						output: { chunks: 1, sessions: 1 },
					})
					expect(factsIn(between(prompts[2] ?? "", "<sessions>", "</sessions>"))).toEqual([
						"fact late",
					])
					expect(prompts).toHaveLength(3)
					const merged = notesNow.read()
					expect(merged).toContain("- by hand: ask before deploys")
					expect(merged).toContain("- fact late")
					expect(factsIn(merged)).toHaveLength(29)

					const other = (path: string, cap: number | null) =>
						call<{ readonly id: string }>("POST", "/v1/automations", foldInto(path, cap))
					const twoCalls = yield* other("/notes.md", 2000)
					// A note added at the same place the job adds its own goes to the model once more.
					yield* laterTurn(sessions[1] ?? "", "Later: fact clash")
					handEdits.push((notes) => `${notes}\n- by hand: the office closes at six`)
					const fifth = yield* runOnce(twoCalls.body.id)
					expect(foldStep(fifth)).toMatchObject({ exit: "out", output: { chunks: 1 } })
					expect(prompts).toHaveLength(5)
					expect(prompts[4]).toContain("<edit by a person>")
					const remerged = notesNow.read()
					expect(remerged).toContain("- by hand: the office closes at six")
					expect(remerged).toContain("- fact clash")

					// When the file changes again under that merge, the step reports a conflict and keeps
					// its place, so the next run reads the same message again.
					yield* laterTurn(sessions[2] ?? "", "Later: fact again")
					handEdits.push(
						(notes) => `${notes}\n- by hand: one`,
						(notes) => `${notes}\n- by hand: two`,
					)
					const sixth = yield* runOnce(twoCalls.body.id)
					expect(sixth).toMatchObject({ result: "conflict" })
					expect(foldStep(sixth)).toMatchObject({
						exit: "conflict",
						output: { stopped: "conflict" },
					})
					expect(notesNow.read()).toContain("- by hand: two")
					expect(notesNow.read()).not.toContain("- fact again")
					const seventh = yield* runOnce(automation.body.id)
					expect(foldStep(seventh)).toMatchObject({ exit: "out", output: { sessions: 1 } })
					expect(factsIn(between(prompts.at(-1) ?? "", "<sessions>", "</sessions>"))).toEqual([
						"fact again",
					])
					expect(notesNow.read()).toContain("- by hand: two")
					expect(notesNow.read()).toContain("- fact again")

					const memories = `/v1/memory_stores/${store.body.id}/memories`
					const listed = yield* call<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
						"GET",
						memories,
					)
					const versions = yield* call<{
						readonly data: ReadonlyArray<{ readonly author: string }>
					}>("GET", `${memories}/${listed.body.data[0]?.id}/versions`)
					expect(versions.body.data.map(({ author }) => author)).toEqual(
						[seventh, fifth, fourth, second, first].map(({ id }) => `automation_run:${id}`),
					)

					const usage = (run: RunBody) => automationClient.runStoreFor(run.id).getModelSpend()
					const unpriced = yield* other("/unpriced.md", 1000)
					const initial = prompts.length
					unknown = true
					const missing = yield* runOnce(unpriced.body.id)
					expect(usage(missing)).toEqual({ spent_micro_usd: 0, unpriced_requests: 1 })
					expect(foldStep(missing)).toMatchObject({
						exit: "error",
						error: { type: "budget_unavailable" },
					})
					expect(prompts).toHaveLength(initial + 1)
					expect(
						factsIn(tenant.getMemoryByPathV2(store.body.id, "/unpriced.md")?.content ?? ""),
					).toHaveLength(23)
					const interruptedUnknown = yield* cutAndTakeUp(unpriced.body.id, "ack")
					expect(interruptedUnknown.spend).toEqual({ spent_micro_usd: 0, unpriced_requests: 1 })
					expect(interruptedUnknown.status).toBe("failed")
					expect(prompts).toHaveLength(initial + 2)
					const chunks = prompts
						.slice(initial)
						.map(
							(prompt) =>
								between(prompt, "<sessions>", "</sessions>").match(/## Session [^\n]+/g) ?? [],
						)
					expect(chunks.map((chunk) => chunk.length)).toEqual([20, 8])
					expect(new Set(chunks.flat()).size).toBe(28)
					expect(foldStep(yield* runOnce(unpriced.body.id))).toMatchObject({ exit: "none" })
					const withoutLimit = yield* other("/notes.md", null)
					const freeRun = yield* other("/free.md", 1000)
					unknown = false
					free = true
					expect(foldStep(yield* runOnce(freeRun.body.id))).toMatchObject({
						exit: "out",
						output: { sessions: 28, chunks: 2, cost_micro_usd: 0, stopped: "caught_up" },
					})
					free = false
					// A run cut while its request is out asks again, and counts the first at an unknown price.
					yield* laterTurn(sessions[3] ?? "", "Later: fact cut")
					const loseRequest = (automationId: string) =>
						Effect.gen(function* () {
							const sentBefore = prompts.length
							hang = true
							const cutRun = (yield* call<RunBody>("POST", `/v1/automations/${automationId}/run`))
								.body.id
							yield* until(() => prompts.length > sentBefore)
							const cutStore = automationClient.runStoreFor(cutRun)
							const meta = cutStore.getRun()
							if (meta === null) {
								throw new Error("Expected the cut run")
							}
							yield* executor.drivePiece({ runId: cutRun, meta, recovering: true })
							yield* until(() => cutStore.getRun()?.status !== "running")
							return {
								calls: prompts.length - sentBefore,
								status: cutStore.getRun()?.status,
								spend: cutStore.getModelSpend(),
							}
						})
					expect(yield* loseRequest(automation.body.id)).toEqual({
						calls: 1,
						status: "failed",
						spend: { spent_micro_usd: 0, unpriced_requests: 1 },
					})
					expect(notesNow.read()).not.toContain("- fact cut")
					expect(yield* loseRequest(withoutLimit.body.id)).toEqual({
						calls: 2,
						status: "completed",
						spend: { spent_micro_usd: 1000, unpriced_requests: 1 },
					})
					expect(notesNow.read()).toContain("- fact cut")

					// A request whose usage was stored before the cut keeps its price: a free one leaves a
					// blocking budget open, for a consolidation and for a model step.
					const budget = (hard_limit: number) =>
						call<{ readonly id: string }>("POST", "/v1/budgets", {
							name: `Cap ${hard_limit}`,
							scope_kind: "workspace",
							metric: "total_spend_micro_usd",
							window_kind: "lifetime",
							soft_limit: 0,
							hard_limit,
							action: "block",
						})
					const open = yield* budget(1_000_000)
					expect(open.status).toBe(201)
					free = true
					yield* laterTurn(sessions[4] ?? "", "Later: fact free")
					const known = { spent_micro_usd: 0, unpriced_requests: 0 }
					expect(yield* cutAndTakeUp(automation.body.id, "usage stored")).toEqual({
						id: expect.any(String),
						status: "completed",
						spend: known,
					})
					expect(notesNow.read()).toContain("- fact free")
					const ask = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
						name: "Ask",
						start: "ask",
						nodes: {
							ask: {
								type: "model",
								model: "openrouter/openai/gpt-4o-mini",
								provider_credential_id: credential.body.id,
								prompt: "Hello",
								then: { out: "done", error: "lost" },
							},
							done: { type: "end", result: "answered" },
							lost: { type: "end", result: "lost" },
						},
					})
					expect(ask.status).toBe(201)
					expect(yield* cutAndTakeUp(ask.body.id, "usage stored")).toEqual({
						id: expect.any(String),
						status: "completed",
						spend: known,
					})
					expect(yield* runOnce(ask.body.id)).toMatchObject({
						result: "answered",
					})
					expect(models.at(-1)).toBe("openai/gpt-4o-mini")
					free = false

					// A request the budget refused was never sent, so a run cut there counts none.
					expect((yield* call("POST", `/v1/budgets/${open.body.id}/archive`)).status).toBe(200)
					const spentOut = yield* budget(1000)
					expect(yield* runOnce(ask.body.id)).toMatchObject({ result: "answered" })
					yield* laterTurn(sessions[5] ?? "", "Later: fact refused")
					expect(yield* cutAndTakeUp(automation.body.id, "refusal")).toMatchObject({ spend: known })
					expect((yield* call("POST", `/v1/budgets/${spentOut.body.id}/archive`)).status).toBe(200)

					const count = prompts.length
					const paid = yield* cutAndTakeUp(automation.body.id, "usage stored")
					expect(paid.spend).toEqual({ spent_micro_usd: 1000, unpriced_requests: 0 })
					expect(
						foldStep((yield* call<RunBody>("GET", `/v1/automation_runs/${paid.id}`)).body),
					).toMatchObject({
						input_tokens: 100,
						output_tokens: 20,
						output: { cost_micro_usd: 1000, chunks: 0, sessions: 0, stopped: "budget" },
					})
					expect(prompts).toHaveLength(count + 1)
					previousObject = true
					const old = yield* cutAndTakeUp(automation.body.id, "usage stored")
					expect(
						foldStep((yield* call<RunBody>("GET", `/v1/automation_runs/${old.id}`)).body),
					).toMatchObject({ error: { type: "workflow_model_outcome_unconfirmed" } })
					expect(prompts).toHaveLength(count + 2)
					previousObject = false
					yield* runOnce(automation.body.id)
					yield* laterTurn(sessions[6] ?? "", "fact first " + "🚀".repeat(4000) + " fact last")
					writeByHand("# Notes\n" + "a".repeat(52_000))
					const beforeLong = prompts.length
					const tooLong = yield* runOnce(automation.body.id)
					expect(foldStep(tooLong)).toMatchObject({
						exit: "error",
						error: { type: "workflow_consolidation_message_too_large" },
					})
					expect(prompts).toHaveLength(beforeLong)
					writeByHand("# Notes")
					expect(foldStep(yield* runOnce(automation.body.id))).toMatchObject({
						exit: "out",
						output: { sessions: 1 },
					})
					expect(prompts.at(-1)).toContain("fact first " + "🚀".repeat(4000) + " fact last")
					expect(foldStep(yield* runOnce(automation.body.id))).toMatchObject({ exit: "none" })
					yield* laterTurn(sessions[7] ?? "", "fact retained")
					const begin = prompts.length
					unknown = true
					const interruptedPrice = yield* cutAndTakeUp(automation.body.id, "usage stored")
					expect(interruptedPrice.status).toBe("failed")
					expect(interruptedPrice.spend).toEqual({ spent_micro_usd: 0, unpriced_requests: 1 })
					expect(prompts).toHaveLength(begin + 1)
					omitPricingFlag = true
					const legacyUnknown = yield* cutAndTakeUp(automation.body.id, "usage stored")
					expect(legacyUnknown.status).toBe("failed")
					expect(prompts).toHaveLength(begin + 2)
					omitPricingFlag = false
					for (const [index, kind] of ["budget_unavailable", "conflict"].entries()) {
						unknown = kind === "budget_unavailable"
						handEdits.push((notes) => `${notes}\n- user ${index}`)
						const merge = yield* runOnce(automation.body.id)
						expect(prompts).toHaveLength(begin + 3 + index)
						expect(foldStep(merge)).toMatchObject(
							unknown
								? { exit: "error", error: { type: kind } }
								: { exit: kind, output: { stopped: kind, cost_micro_usd: 1000 } },
						)
						expect(notesNow.read()).not.toContain("fact retained")
					}
					mergeUnpriced = true
					handEdits.push(
						(notes) => notes + "\n- by hand: three",
						(notes) => notes + "\n- by hand: four",
					)
					const mergeUnknown = yield* runOnce(twoCalls.body.id)
					expect(foldStep(mergeUnknown)).toMatchObject({
						exit: "error",
						error: { type: "budget_unavailable" },
					})
					expect(usage(mergeUnknown)).toEqual({ spent_micro_usd: 1000, unpriced_requests: 1 })
					expect(notesNow.read()).not.toContain("fact retained")
					mergeUnpriced = false
					unknown = true
					expect(foldStep(yield* runOnce(withoutLimit.body.id))).toMatchObject({
						exit: "out",
						output: { sessions: 1, chunks: 1 },
					})
					expect(notesNow.read()).toContain("fact retained")
					yield* laterTurn(sessions[8] ?? "", "fact distinct")
					unknown = false
					free = true
					unrelatedCharge = true
					const sameRun = yield* cutAndTakeUp(automation.body.id, "usage stored")
					expect(sameRun).toMatchObject({
						status: "completed",
						spend: { spent_micro_usd: 0, unpriced_requests: 1 },
					})
					expect(notesNow.read()).toContain("fact distinct")
					// While the second page is being folded, the first page gains a new message.
					const scan = yield* other("/scan.md", 1000)
					const start = prompts.length
					duringRead = () =>
						prompts.length === start + 2
							? laterTurn(sessions[9] ?? "", "fact concurrent")
							: Effect.void
					const caughtUp = yield* runOnce(scan.body.id)
					duringRead = undefined
					expect(foldStep(caughtUp)).toMatchObject({
						exit: "out",
						output: { sessions: 28, chunks: 3, stopped: "caught_up" },
					})
					expect(factsIn(between(prompts[start + 2] ?? "", "<sessions>", "</sessions>"))).toEqual([
						"fact concurrent",
					])
					expect(foldStep(yield* runOnce(scan.body.id))).toMatchObject({ exit: "none" })
					expect(prompts).toHaveLength(start + 3)
					free = false
					unrelatedCharge = false
					const path = "/recreated.md"
					const prior = yield* call<{ id: string }>("POST", memories, {
						path,
						content: "A private note before deletion",
					})
					expect(prior.status).toBe(201)
					expect((yield* call("DELETE", `${memories}/${prior.body.id}`)).status).toBe(200)
					expect((yield* call("GET", `${memories}/${prior.body.id}`)).status).toBe(404)
					const recreated = yield* other(path, 1000)
					const before = prompts.length
					const recoveredWrite = yield* cutAndTakeUp(recreated.body.id, "ack")
					expect(tenant.getMemoryByPathV2(store.body.id, path)?.version).toBe(3)
					expect(recoveredWrite.status).toBe("completed")
					expect(prompts).toHaveLength(before + 1)
					expect(prompts.at(-1)).not.toContain("A private note before deletion")
					expect(
						foldStep(
							(yield* call<RunBody>("GET", `/v1/automation_runs/${recoveredWrite.id}`)).body,
						),
					).toMatchObject({
						exit: "out",
						output: { chunks: 1, sessions: 20, cost_micro_usd: 1000 },
					})
					const overwritten = yield* cutAndTakeUp(recreated.body.id, "ack", () => {
						const live = tenant.getMemoryByPathV2(store.body.id, path)
						if (live === null) {
							throw new Error("Expected the saved notes")
						}
						expect(
							tenant.writeMemoryV2({
								...live,
								precondition: { type: "none" },
								max_memories: MAX_MEMORIES_PER_STORE,
							}),
						).toMatchObject({ status: "written", memory: { version: 5 } })
					})
					expect(
						foldStep((yield* call<RunBody>("GET", `/v1/automation_runs/${overwritten.id}`)).body),
					).toMatchObject({ exit: "error", error: { type: "workflow_consolidation_unconfirmed" } })
					expect(prompts).toHaveLength(before + 2)
					yield* laterTurn(sessions[10] ?? "", "fact tail")
					const base = "Header\nFooter"
					writeByHand(base)
					const note = () => tenant.getMemoryByPathV2(store.body.id, "/notes.md")
					const previousVersion = note()?.version
					for (const excess of ["x".repeat(100_001), "x".repeat(99_998) + "🚀"]) {
						responseText = excess
						expect(foldStep(yield* runOnce(automation.body.id))).toMatchObject({
							exit: "error",
							error: { type: "workflow_consolidation_result_too_large" },
						})
						expect(note()).toMatchObject({ version: previousVersion, content: base })
						expect(prompts.at(-1)).toContain("fact tail")
					}
					const prefix = "prefixed\n"
					responseText = prefix + base
					const tail = "🚀1234567"
					const edited = (size: number) =>
						base + "\n" + "x".repeat(size - Buffer.byteLength(base + "\n" + tail)) + tail
					const manual = edited(100_000)
					handEdits.push(() => manual)
					expect(foldStep(yield* runOnce(automation.body.id))).toMatchObject({
						exit: "conflict",
						output: { chunks: 0, stopped: "conflict" },
					})
					expect(note()).toMatchObject({ content: manual, content_size_bytes: 100_000 })
					writeByHand(base)
					const room = edited(100_000 - Buffer.byteLength(prefix))
					handEdits.push(() => room)
					expect(foldStep(yield* runOnce(automation.body.id))).toMatchObject({
						exit: "out",
						output: { chunks: 1, sessions: 2 },
					})
					expect(prompts.at(-1)).toContain("fact concurrent")
					expect(prompts.at(-1)).toContain("fact tail")
					expect(note()).toMatchObject({ content: prefix + room, content_size_bytes: 100_000 })
					writeByHand(base)
					expect(foldStep(yield* runOnce(automation.body.id))).toMatchObject({ exit: "none" })
					yield* laterTurn(sessions[11] ?? "", "fact exact")
					responseText = "x".repeat(100_000)
					expect(foldStep(yield* runOnce(automation.body.id))).toMatchObject({
						exit: "out",
						output: { chunks: 1, sessions: 1 },
					})
					expect(note()).toMatchObject({ content: responseText, content_size_bytes: 100_000 })
					responseText = undefined
					const askedBefore = prompts.length
					const reserved = yield* call<{ readonly id: string }>(
						"POST",
						"/v1/automations",
						foldInto("/.checkfu/notes.md"),
					)
					expect((yield* runOnce(reserved.body.id)).status).toBe("failed")
					expect(prompts).toHaveLength(askedBefore)
					expect(tenant.getMemoryByPathV2(store.body.id, "/.checkfu/notes.md")).toBeNull()

					for (const { id } of [
						automation.body,
						reserved.body,
						twoCalls.body,
						unpriced.body,
						freeRun.body,
						withoutLimit.body,
						scan.body,
						recreated.body,
					]) {
						expect((yield* call("POST", `/v1/automations/${id}/archive`)).status).toBe(200)
					}
					expect((yield* archiveAgent).status).toBe(200)
					expect(yield* call("POST", "/v1/automations", foldInto("/late.md"))).toMatchObject({
						status: 409,
						body: { error: { message: `Agent ${agent.body.id} is archived.` } },
					})
				}).pipe(
					Effect.scoped,
					Effect.provide(
						layer.pipe(
							Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, credentials.registry)),
						),
					),
				),
			)
		} finally {
			credentials.close()
			await closeAll()
		}
	},
)
