import * as Domain from "@alchemy.run/domain"
import { ArtifactBytesKept } from "@checkfu/domain/Artifact/ArtifactBytes.external"
import { FileBytesKept } from "@checkfu/domain/File/FileBytes.external"
import { OutputsUnsaved } from "@checkfu/domain/Session/OutputsSaver.external"
import { SessionInputsUnresolved } from "@checkfu/domain/Automation/SessionInputs.external"
import { AgentVersionByNumberView } from "@checkfu/domain/Agent/AgentVersionByNumberView.view"
import { Harness } from "@checkfu/domain/Session/Harness.external"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import type { TranscriptContext } from "@earendil-works/pi-ai"
import { describe, expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import { Checkfu, CheckfuHandlersLive } from "@checkfu/domain/Checkfu.model"
import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook/WebhookEvents.external"
import { makeWebhooksTestSupport } from "../src/Webhooks/WebhookTestLayer.ts"
import { makeWorkspacesTestSupport } from "../src/Workspaces/WorkspaceTestLayer.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AgentVersionLookupTimeout,
	HarnessTurnDeadlineMargin,
	HarnessTurnTimeout,
	SessionHarnessLive,
} from "../src/Harness/SessionHarness.ts"
import { makeTurnExecutorLayer } from "./helpers/TurnExecutorLayer.ts"
import { HarnessLimits } from "../src/HarnessCall.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	TestRuntimeContext,
	createIdleSession,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	makeScriptedPiModels,
	providerError,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import {
	createInMemoryPiDurableBackend,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "@checkfu/harnesses/testing/pi"
import { makeArtifactStoreMemory } from "../src/Artifacts/ArtifactStoreMemory.ts"
import { makeArtifactDatabaseMemory } from "../src/ArtifactData/ArtifactDatabaseMemory.ts"
import { makeFileStoreMemory } from "../src/Files/FileStoreMemory.ts"
import { ArtifactLinksTest } from "../src/Content/ArtifactLinks.ts"
import { VaultsTestLive } from "./helpers/VaultsHarness.ts"

describe("interrupted turns and turn recovery", () => {
	it("keeps a prompt interrupted mid-stream out of the conversation", async () => {
		const textOf = (message: TranscriptContext["messages"][number]) =>
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
		const contexts: Array<ReadonlyArray<{ readonly role: string; readonly text: string }>> = []

		let midStreamStartedResolve: (() => void) | undefined
		const midStreamStarted = new Promise<void>((resolve) => {
			midStreamStartedResolve = resolve
		})

		const { layer, closeAll } = makePiDurableTestLayer(async (model, context, signal) => {
			const lastText = extractLastUserText(context)
			if (lastText === "mid-stream-interrupted") {
				midStreamStartedResolve?.()
				await new Promise<void>((resolve) => {
					if (signal?.aborted) {
						resolve()
						return
					}
					signal?.addEventListener("abort", () => resolve(), { once: true })
				})
				return {
					...makeAssistantReply(model, null, "", 0, 0),
					stopReason: "aborted" as const,
				}
			}
			contexts.push(
				context.messages
					.filter((message) => message.role === "user" || message.role === "assistant")
					.map((message) => ({ role: message.role, text: textOf(message) })),
			)
			return makeAssistantReply(model, null, `Echo: ${lastText}`, 5, 3)
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const waitIdle = (expectedTurn: number) =>
						Effect.gen(function* () {
							for (let attempt = 0; attempt < 400; attempt++) {
								const res = yield* sendRequest(apiFetch, {
									method: "GET",
									path: `/v1/sessions/${session.id}`,
									headers: AUTH_HEADERS,
								})
								const body = (yield* Effect.promise(() => res.json())) as {
									status: string
									turn: number
								}
								if (body.status === "idle" && body.turn >= expectedTurn) {
									return
								}
								yield* Effect.sleep("5 millis")
							}
							throw new Error(`Session did not become idle at turn ${expectedTurn}`)
						})

					yield* sendAndSettle(apiFetch, session.id, ["kept-1"], 1)

					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "mid-stream-interrupted" }],
								},
							],
						},
					})
					yield* Effect.promise(() => midStreamStarted)
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.interrupt" }] },
					})
					yield* waitIdle(2)

					yield* sendAndSettle(apiFetch, session.id, ["kept-3"], 3)
					const turn3Retained = contexts.at(-1)
					expect(turn3Retained).toEqual([
						{ role: "user", text: "kept-1" },
						{ role: "assistant", text: "Echo: kept-1" },
						{ role: "user", text: "kept-3" },
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps a prompt interrupted before Pi admitted it out of the conversation", async () => {
		const textOf = (message: TranscriptContext["messages"][number]) =>
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
		const contexts: Array<ReadonlyArray<{ readonly role: string; readonly text: string }>> = []

		const backends = new Map<string, ReturnType<typeof createInMemoryPiDurableBackend>>()
		const models = makeScriptedPiModels(async (model, context) => {
			contexts.push(
				context.messages
					.filter((message) => message.role === "user" || message.role === "assistant")
					.map((message) => ({ role: message.role, text: textOf(message) })),
			)
			return makeAssistantReply(model, null, `Echo: ${extractLastUserText(context)}`, 5, 3)
		})
		const getBackend = (conversation: string) => {
			let backend = backends.get(conversation)
			if (backend === undefined) {
				backend = createInMemoryPiDurableBackend(models)
				backends.set(conversation, backend)
			}
			return backend
		}
		let releaseTurn2Admit: (() => void) | undefined
		let reachedTurn2AdmitResolve: (() => void) | undefined
		let turn2AbortedResolve: (() => void) | undefined
		const reachedTurn2Admit = new Promise<void>((resolve) => {
			reachedTurn2AdmitResolve = resolve
		})
		const turn2AdmitGate = new Promise<void>((resolve) => {
			releaseTurn2Admit = resolve
		})
		const turn2Aborted = new Promise<void>((resolve) => {
			turn2AbortedResolve = resolve
		})

		const executorLayer = makeTurnExecutorLayer({
			recoverTurn: (conversation, operationId) =>
				!backends.has(conversation)
					? Effect.succeed(null)
					: Effect.flatMap(
							Effect.promise(() => getBackend(conversation)),
							(backend) => recoverPiDurableTurn(backend, operationId),
						),
			runTurn: (conversation, request) =>
				Effect.gen(function* () {
					const backend = yield* Effect.promise(() => getBackend(conversation))
					if (request.turn === 2) {
						reachedTurn2AdmitResolve?.()
						yield* Effect.promise(() => turn2AdmitGate)
					}
					return yield* runPiDurableTurn(backend, request)
				}),
			abortTurn: (conversation, operationId) =>
				Effect.gen(function* () {
					const backend = yield* Effect.promise(() => getBackend(conversation))
					yield* backend.abort(operationId)
					if (operationId === "turn:2") {
						turn2AbortedResolve?.()
					}
				}),
		})
		const CheckfuLive = Checkfu.layer(
			CheckfuHandlersLive.pipe(
				Layer.provide(ArtifactBytesKept),
				Layer.provide(FileBytesKept),
				Layer.provide(OutputsUnsaved),
				Layer.provide(SessionInputsUnresolved),
				Layer.provide(ListingStore.memory),
				Layer.provide(WebhookEventsNoop),
				Layer.provide(SessionHarnessLive),
			),
		).pipe(Layer.provide(executorLayer))
		const PiProviderLive = SessionHarnessLive.pipe(
			Layer.provide(executorLayer),
			Layer.provide(CheckfuLive),
		)
		const layer = Layer.mergeAll(
			makeWebhooksTestSupport().layer,
			makeWorkspacesTestSupport().layer,
			CheckfuLive,
			PiProviderLive,
		).pipe(
			Layer.provideMerge(makeArtifactStoreMemory().layer),
			Layer.provideMerge(makeFileStoreMemory().layer),
			Layer.provideMerge(makeArtifactDatabaseMemory().layer),
			Layer.provideMerge(ArtifactLinksTest),
			Layer.provideMerge(
				Layer.succeed(HarnessLimits, {
					attempts: 2,
					baseDelay: "1 millis",
					interruptTimeout: "50 millis",
					settleMargin: "50 millis",
				}),
			),
			Layer.provide(Domain.InMemory),
			Layer.provideMerge(VaultsTestLive),
			Layer.provideMerge(Digest.layerWebCrypto),
			Layer.provideMerge(TestRuntimeContext),
			Layer.provideMerge(SecureRandom.layerWebCrypto),
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						CHECKFU_API_KEY: TEST_API_KEY,
						OPENAI_API_KEY: "sk-test",
					}),
				),
			),
		)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* sendAndSettle(apiFetch, session.id, ["turn-1"], 1)

					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "before-submit-cut" }] },
							],
						},
					})
					yield* Effect.promise(() => reachedTurn2Admit)
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.interrupt" }] },
					})

					yield* Effect.promise(() => turn2Aborted)
					releaseTurn2Admit?.()

					for (let attempt = 0; attempt < 400; attempt++) {
						const res = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}`,
							headers: AUTH_HEADERS,
						})
						const body = (yield* Effect.promise(() => res.json())) as {
							status: string
							turn: number
						}
						if (body.status === "idle" && body.turn >= 2) {
							break
						}
						yield* Effect.sleep("5 millis")
					}

					yield* sendAndSettle(apiFetch, session.id, ["turn-3"], 3)
					expect(contexts.at(-1)).toEqual([
						{ role: "user", text: "turn-1" },
						{ role: "assistant", text: "Echo: turn-1" },
						{ role: "user", text: "turn-3" },
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			for (const b of backends.values()) {
				await (await b).close()
			}
		}
	})

	it("replays a settled Pi turn before checking API key or view prerequisites", async () => {
		let modelCalls = 0
		let apiKeyConfigured = true
		const backends = new Map<string, ReturnType<typeof createInMemoryPiDurableBackend>>()
		const models = makeScriptedPiModels(async (model, context) => {
			modelCalls += 1
			return makeAssistantReply(model, null, `Saved:${extractLastUserText(context)}`, 11, 5)
		})
		const getBackend = (conversation: string) => {
			let backend = backends.get(conversation)
			if (backend === undefined) {
				backend = createInMemoryPiDurableBackend(
					models,
					undefined,
					undefined,
					() => apiKeyConfigured,
				)
				backends.set(conversation, backend)
			}
			return backend
		}
		const executorLayer = makeTurnExecutorLayer({
			recoverTurn: (conversation, operationId) =>
				!backends.has(conversation)
					? Effect.succeed(null)
					: Effect.flatMap(
							Effect.promise(() => getBackend(conversation)),
							(backend) => recoverPiDurableTurn(backend, operationId),
						),
			runTurn: (conversation, request) =>
				Effect.flatMap(
					Effect.promise(() => getBackend(conversation)),
					(backend) => runPiDurableTurn(backend, request),
				),
			abortTurn: (conversation, operationId) =>
				Effect.suspend(() =>
					!backends.has(conversation)
						? Effect.void
						: Effect.flatMap(
								Effect.promise(() => getBackend(conversation)),
								(backend) => Effect.asVoid(backend.abort(operationId)),
							),
				),
		})

		let breakViews: false | "timeout" | "unreachable" = false
		const BrokenVersionView = Layer.effect(
			AgentVersionByNumberView,
			Effect.map(AgentVersionByNumberView, (real) => ({
				...real,
				waitFor: (key, predicate, options) =>
					breakViews === "unreachable"
						? Effect.die(new Error("Agent version view RPC is unavailable."))
						: breakViews
							? Effect.fail(new Domain.WaitTimeout({ view: "AgentVersionByNumberView", key }))
							: real.waitFor(key, predicate, options),
			})),
		)
		const CheckfuLive = Checkfu.layer(
			CheckfuHandlersLive.pipe(
				Layer.provide(ArtifactBytesKept),
				Layer.provide(FileBytesKept),
				Layer.provide(OutputsUnsaved),
				Layer.provide(SessionInputsUnresolved),
				Layer.provide(ListingStore.memory),
				Layer.provide(WebhookEventsNoop),
				Layer.provide(SessionHarnessLive),
			),
		).pipe(Layer.provide(executorLayer))
		const PiProviderLive = SessionHarnessLive.pipe(
			Layer.provide(executorLayer),
			Layer.provide(CheckfuLive),
		)
		const layer = Layer.mergeAll(
			makeWebhooksTestSupport().layer,
			makeWorkspacesTestSupport().layer,
			CheckfuLive,
			PiProviderLive,
		).pipe(
			Layer.provideMerge(makeArtifactStoreMemory().layer),
			Layer.provideMerge(makeFileStoreMemory().layer),
			Layer.provideMerge(makeArtifactDatabaseMemory().layer),
			Layer.provideMerge(ArtifactLinksTest),
			Layer.provideMerge(Layer.succeed(AgentVersionLookupTimeout, "40 millis")),
			Layer.provideMerge(
				Layer.succeed(HarnessLimits, {
					attempts: 2,
					baseDelay: "1 millis",
					interruptTimeout: "50 millis",
					settleMargin: "50 millis",
				}),
			),
			Layer.provide(Domain.InMemory),
			Layer.provideMerge(VaultsTestLive),
			Layer.provideMerge(Digest.layerWebCrypto),
			Layer.provideMerge(TestRuntimeContext),
			Layer.provideMerge(SecureRandom.layerWebCrypto),
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						CHECKFU_API_KEY: TEST_API_KEY,
						OPENAI_API_KEY: "sk-openai-test",
					}),
				),
			),
		)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const provider = yield* Harness

					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Replay Agent", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Replay Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const sessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

					const initialReply = yield* provider.runTurn({
						last_reply_turn: 0,
						segment: 1,
						session_id: SessionId.make(session.id),
						agent_id: agent.id,
						agent_version: 1,
						environment_id: env.id,
						resources: [],
						turn: 1,
						input: ["before restart"],
					})
					expect(initialReply).toMatchObject({
						text: "Saved:before restart",
						input_tokens: 11,
						output_tokens: 5,
					})
					expect(modelCalls).toBe(1)

					apiKeyConfigured = false
					const restartedProviderLayer = Layer.fresh(SessionHarnessLive).pipe(
						Layer.provide(BrokenVersionView),
						Layer.provide(executorLayer),
						Layer.provideMerge(Layer.succeed(AgentVersionLookupTimeout, "40 millis")),
						Layer.provideMerge(
							Layer.succeed(HarnessLimits, {
								attempts: 2,
								baseDelay: "1 millis",
								interruptTimeout: "50 millis",
								settleMargin: "50 millis",
							}),
						),
						Layer.provideMerge(
							ConfigProvider.layer(ConfigProvider.fromUnknown({ CHECKFU_API_KEY: TEST_API_KEY })),
						),
					)

					for (const failure of ["timeout", "unreachable"] as const) {
						breakViews = failure
						const replayed = yield* Harness.pipe(
							Effect.flatMap((restarted) =>
								restarted.runTurn({
									last_reply_turn: 0,
									segment: 1,
									session_id: SessionId.make(session.id),
									agent_id: agent.id,
									agent_version: 1,
									environment_id: env.id,
									resources: [],
									turn: 1,
									input: ["before restart"],
								}),
							),
							Effect.provide(restartedProviderLayer),
						)
						expect(replayed).toEqual(initialReply)
						expect(modelCalls).toBe(1)
					}

					const brokenViewTurn2 = yield* Effect.flip(
						Harness.pipe(
							Effect.flatMap((restarted) =>
								restarted.runTurn({
									last_reply_turn: 0,
									segment: 1,
									session_id: SessionId.make(session.id),
									agent_id: agent.id,
									agent_version: 1,
									environment_id: env.id,
									resources: [],
									turn: 2,
									input: ["unsubmitted while views broken"],
								}),
							),
							Effect.provide(restartedProviderLayer),
						),
					)
					expect(providerError(brokenViewTurn2).error_type).toBe("agent_version_not_found")

					breakViews = false
					const missingKeyTurn2 = yield* Effect.flip(
						Harness.pipe(
							Effect.flatMap((restarted) =>
								restarted.runTurn({
									last_reply_turn: 0,
									segment: 1,
									session_id: SessionId.make(session.id),
									agent_id: agent.id,
									agent_version: 1,
									environment_id: env.id,
									resources: [],
									turn: 2,
									input: ["new turn without api key"],
								}),
							),
							Effect.provide(restartedProviderLayer),
						),
					)
					expect(providerError(missingKeyTurn2).error_type).toBe("missing_api_key_error")
					expect(modelCalls).toBe(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			for (const b of backends.values()) {
				await (await b).close()
			}
		}
	})

	it("never submits with no attempts allowed, and returns a reply the final read-only probe finds", async () => {
		let runTurnCalls = 0
		let recoverCalls = 0
		let recoverOnFinalProbe = false
		const recoveredReply = {
			thinking: null,
			text: "Recovered from final read-only probe",
			input_tokens: 7,
			output_tokens: 4,
			stop_reason: { type: "end_turn" as const },
		}
		const executorLayer = makeTurnExecutorLayer({
			recoverTurn: () =>
				Effect.sync(() => {
					recoverCalls += 1
					if (recoverOnFinalProbe && recoverCalls === 2) {
						return { ok: true as const, reply: recoveredReply }
					}
					return null
				}),
			runTurn: () =>
				Effect.sync(() => {
					runTurnCalls += 1
					return { ok: true as const, reply: recoveredReply }
				}),
			abortTurn: () => Effect.void,
		})
		const CheckfuLive = Checkfu.layer(
			CheckfuHandlersLive.pipe(
				Layer.provide(ArtifactBytesKept),
				Layer.provide(FileBytesKept),
				Layer.provide(OutputsUnsaved),
				Layer.provide(SessionInputsUnresolved),
				Layer.provide(ListingStore.memory),
				Layer.provide(WebhookEventsNoop),
				Layer.provide(SessionHarnessLive),
			),
		).pipe(Layer.provide(executorLayer))
		const PiProviderLive = SessionHarnessLive.pipe(
			Layer.provide(executorLayer),
			Layer.provide(CheckfuLive),
		)
		const layer = Layer.mergeAll(
			makeWebhooksTestSupport().layer,
			makeWorkspacesTestSupport().layer,
			CheckfuLive,
			PiProviderLive,
		).pipe(
			Layer.provideMerge(makeArtifactStoreMemory().layer),
			Layer.provideMerge(makeFileStoreMemory().layer),
			Layer.provideMerge(makeArtifactDatabaseMemory().layer),
			Layer.provideMerge(ArtifactLinksTest),
			Layer.provideMerge(
				Layer.succeed(HarnessLimits, {
					attempts: 0,
					baseDelay: "1 millis",
					interruptTimeout: "50 millis",
					settleMargin: "50 millis",
				}),
			),
			Layer.provide(Domain.InMemory),
			Layer.provideMerge(VaultsTestLive),
			Layer.provideMerge(Digest.layerWebCrypto),
			Layer.provideMerge(TestRuntimeContext),
			Layer.provideMerge(SecureRandom.layerWebCrypto),
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						CHECKFU_API_KEY: TEST_API_KEY,
						OPENAI_API_KEY: "sk-openai-test",
					}),
				),
			),
		)

		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const provider = yield* Harness
				const agentRes = yield* sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/agents",
					headers: AUTH_HEADERS,
					body: { name: "Zero Budget Agent", model: "gpt-4o-mini" },
				})
				const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }
				const envRes = yield* sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/environments",
					headers: AUTH_HEADERS,
					body: { name: "Zero Budget Env" },
				})
				const env = (yield* Effect.promise(() => envRes.json())) as { id: string }
				const sessRes = yield* sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/sessions",
					headers: AUTH_HEADERS,
					body: { agent: agent.id, environment_id: env.id },
				})
				const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

				const unavailable = yield* Effect.flip(
					provider.runTurn({
						last_reply_turn: 0,
						segment: 1,
						session_id: SessionId.make(session.id),
						agent_id: agent.id,
						agent_version: 1,
						environment_id: env.id,
						resources: [],
						turn: 1,
						input: ["do not start model work"],
					}),
				)
				expect(unavailable).toEqual({ _tag: "HarnessUnavailable" })
				expect(runTurnCalls).toBe(0)
				expect(recoverCalls).toBe(2)

				recoverCalls = 0
				recoverOnFinalProbe = true
				const reply = yield* provider.runTurn({
					last_reply_turn: 0,
					segment: 1,
					session_id: SessionId.make(session.id),
					agent_id: agent.id,
					agent_version: 1,
					environment_id: env.id,
					resources: [],
					turn: 1,
					input: ["recover without starting model work"],
				})
				expect(reply).toEqual(recoveredReply)
				expect(runTurnCalls).toBe(0)
				expect(recoverCalls).toBe(2)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	})

	it("gives recovery and submission one deadline, so the saga step ends inside its alarm", async () => {
		const submitted = Deferred.makeUnsafe<void>()
		const executorLayer = makeTurnExecutorLayer({
			recoverTurn: () => Effect.as(Effect.sleep("1 second"), null),
			runTurn: () => Effect.andThen(Deferred.succeed(submitted, undefined), Effect.never),
			abortTurn: () => Effect.void,
		})
		const CheckfuLive = Checkfu.layer(
			CheckfuHandlersLive.pipe(
				Layer.provide(ArtifactBytesKept),
				Layer.provide(FileBytesKept),
				Layer.provide(OutputsUnsaved),
				Layer.provide(SessionInputsUnresolved),
				Layer.provide(ListingStore.memory),
				Layer.provide(WebhookEventsNoop),
				Layer.provide(SessionHarnessLive),
			),
		).pipe(Layer.provide(executorLayer))
		const PiProviderLive = SessionHarnessLive.pipe(
			Layer.provide(executorLayer),
			Layer.provide(CheckfuLive),
		)
		const layer = Layer.mergeAll(
			makeWebhooksTestSupport().layer,
			makeWorkspacesTestSupport().layer,
			CheckfuLive,
			PiProviderLive,
		).pipe(
			Layer.provideMerge(makeArtifactStoreMemory().layer),
			Layer.provideMerge(makeFileStoreMemory().layer),
			Layer.provideMerge(makeArtifactDatabaseMemory().layer),
			Layer.provideMerge(ArtifactLinksTest),
			Layer.provideMerge(
				Layer.succeed(HarnessLimits, {
					attempts: 1,
					baseDelay: "1 millis",
					interruptTimeout: "50 millis",
					settleMargin: "500 millis",
				}),
			),
			Layer.provideMerge(Layer.succeed(HarnessTurnTimeout, "1 second")),
			Layer.provideMerge(VaultsTestLive),
			Layer.provide(Domain.InMemory),
			Layer.provideMerge(Digest.layerWebCrypto),
			Layer.provideMerge(TestRuntimeContext),
			Layer.provideMerge(SecureRandom.layerWebCrypto),
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						CHECKFU_API_KEY: TEST_API_KEY,
						OPENAI_API_KEY: "sk-openai-test",
					}),
				),
			),
		)

		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const provider = yield* Harness
				const agentRes = yield* sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/agents",
					headers: AUTH_HEADERS,
					body: { name: "Deadline Agent", model: "gpt-4o-mini" },
				})
				const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }
				const envRes = yield* sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/environments",
					headers: AUTH_HEADERS,
					body: { name: "Deadline Env" },
				})
				const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

				const outcome = yield* Effect.gen(function* () {
					const turn = yield* Effect.forkChild(
						Effect.flip(
							provider.runTurn({
								last_reply_turn: 0,
								segment: 1,
								session_id: SessionId.make("sesn_deadline"),
								agent_id: agent.id,
								agent_version: 1,
								environment_id: env.id,
								resources: [],
								turn: 1,
								input: ["hello"],
							}),
						),
					)

					yield* TestClock.adjust("1 second")
					yield* Deferred.await(submitted)

					yield* TestClock.adjust("500 millis")
					return yield* TestClock.withLive(Effect.timeout(Fiber.join(turn), "2 seconds"))
				}).pipe(Effect.provide(TestClock.layer()))
				expect(outcome).toEqual({ _tag: "HarnessUnavailable" })
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	})

	it("stops a turn at the graceful deadline while preserving completed tool calls and real model usage", async () => {
		const aborted = Deferred.makeUnsafe<void>()
		let workspaceInterrupted = 0
		let turnCount = 0
		const executorLayer = makeTurnExecutorLayer(
			{
				recoverTurn: () => Effect.succeed(null),
				runTurn: (_conversation, request) => {
					turnCount += 1
					if (request.turn === 1) {
						return Effect.andThen(
							Deferred.await(aborted),
							Effect.succeed({
								ok: false as const,
								tool_events: [
									{
										type: "tool_use" as const,
										tool_use_id: "toolu_saved_1",
										name: "bash",
										input: { command: "echo hi" },
									},
									{
										type: "tool_result" as const,
										tool_use_id: "toolu_saved_1",
										content: [{ type: "text" as const, text: "hi" }],
										is_error: false,
									},
								],
								error: {
									_tag: "TurnInterrupted" as const,
									model_usage: { input_tokens: 1200, output_tokens: 340 },
								},
							}),
						)
					}
					return Effect.succeed({
						ok: true as const,
						reply: {
							thinking: null,
							text: "Turn 2 completed cleanly",
							input_tokens: 50,
							output_tokens: 20,
							stop_reason: { type: "end_turn" as const },
						},
					})
				},
				abortTurn: () => Deferred.succeed(aborted, undefined).pipe(Effect.asVoid),
			},
			{
				prepareWorkspace: (_sessionId, _token, _repositories, _hosts, config) =>
					Effect.succeed({ ok: true, environment_config: config ?? null, machine_credentials: [] }),
				storeRepositoryToken: () => Effect.void,
				interruptWorkspace: () =>
					Effect.sync(() => {
						workspaceInterrupted += 1
					}),
				checkpointWorkspace: () => Effect.void,
				listOutputs: () => Effect.succeed({ ok: true, files: [], skipped: [] }),
				readOutputs: () => Effect.succeed([]),
				discardWorkspace: () => Effect.void,
			},
		)
		const CheckfuLive = Checkfu.layer(
			CheckfuHandlersLive.pipe(
				Layer.provide(ArtifactBytesKept),
				Layer.provide(FileBytesKept),
				Layer.provide(OutputsUnsaved),
				Layer.provide(SessionInputsUnresolved),
				Layer.provide(ListingStore.memory),
				Layer.provide(WebhookEventsNoop),
				Layer.provide(SessionHarnessLive),
			),
		).pipe(Layer.provide(executorLayer))
		const PiProviderLive = SessionHarnessLive.pipe(
			Layer.provide(executorLayer),
			Layer.provide(CheckfuLive),
		)
		const layer = Layer.mergeAll(
			makeWebhooksTestSupport().layer,
			makeWorkspacesTestSupport().layer,
			CheckfuLive,
			PiProviderLive,
		).pipe(
			Layer.provideMerge(makeArtifactStoreMemory().layer),
			Layer.provideMerge(makeFileStoreMemory().layer),
			Layer.provideMerge(makeArtifactDatabaseMemory().layer),
			Layer.provideMerge(ArtifactLinksTest),
			Layer.provideMerge(
				Layer.succeed(HarnessLimits, {
					attempts: 1,
					baseDelay: "1 millis",
					interruptTimeout: "100 millis",
					settleMargin: "500 millis",
				}),
			),
			Layer.provideMerge(Layer.succeed(HarnessTurnTimeout, "300 millis")),
			Layer.provideMerge(Layer.succeed(HarnessTurnDeadlineMargin, "100 millis")),
			Layer.provideMerge(VaultsTestLive),
			Layer.provide(Domain.InMemory),
			Layer.provideMerge(Digest.layerWebCrypto),
			Layer.provideMerge(TestRuntimeContext),
			Layer.provideMerge(SecureRandom.layerWebCrypto),
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						CHECKFU_API_KEY: TEST_API_KEY,
						OPENAI_API_KEY: "sk-openai-test",
					}),
				),
			),
		)

		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const session = yield* createIdleSession(apiFetch)
				const sent = yield* sendRequest(apiFetch, {
					method: "POST",
					path: `/v1/sessions/${session.id}/events`,
					headers: AUTH_HEADERS,
					body: {
						events: [{ type: "user.message", content: [{ type: "text", text: "long work" }] }],
					},
				})
				expect(sent.status).toBe(200)

				let status = ""
				for (let i = 0; i < 60; i += 1) {
					const got = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}`,
						headers: AUTH_HEADERS,
					})
					const body = (yield* Effect.promise(() => got.json())) as {
						status: string
						turn: number
					}
					status = body.status
					if (body.status === "idle" && body.turn === 1) {
						break
					}
					yield* Effect.sleep("25 millis")
				}
				expect(status).toBe("idle")
				expect(workspaceInterrupted).toBe(1)

				const eventsRes = yield* sendRequest(apiFetch, {
					method: "GET",
					path: `/v1/sessions/${session.id}/events`,
					headers: AUTH_HEADERS,
				})
				const events = (
					(yield* Effect.promise(() => eventsRes.json())) as {
						data: ReadonlyArray<{
							type: string
							tool_use_id?: string
							model_usage?: { input_tokens: number; output_tokens: number }
							error?: { type: string; message: string }
						}>
					}
				).data
				expect(events.map((event) => event.type)).toEqual([
					"user.message",
					"session.status_running",
					"span.model_request_start",
					"agent.tool_use",
					"agent.tool_result",
					"span.model_request_end",
					"session.error",
					"session.status_idle",
				])
				expect(events[3]?.tool_use_id).toContain("toolu_saved_1")
				expect(events[4]?.tool_use_id).toBe(events[3]?.tool_use_id)
				expect(events[5]?.model_usage).toMatchObject({
					input_tokens: 1200,
					output_tokens: 340,
				})
				expect(events[6]?.error).toMatchObject({
					type: "model_request_timeout",
					message: "The turn reached its time limit before finishing.",
				})

				yield* sendAndSettle(apiFetch, session.id, ["continue"], 2)
				expect(turnCount).toBe(2)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	})

	it("preserves a finished reply that settles right as the graceful deadline fires", async () => {
		const aborted = Deferred.makeUnsafe<void>()
		const executorLayer = makeTurnExecutorLayer({
			recoverTurn: () => Effect.succeed(null),
			runTurn: () =>
				Effect.andThen(
					Deferred.await(aborted),
					Effect.succeed({
						ok: true as const,
						reply: {
							thinking: null,
							text: "Finished just in time",
							input_tokens: 400,
							output_tokens: 150,
							stop_reason: { type: "end_turn" as const },
						},
					}),
				),
			abortTurn: () => Deferred.succeed(aborted, undefined).pipe(Effect.asVoid),
		})
		const CheckfuLive = Checkfu.layer(
			CheckfuHandlersLive.pipe(
				Layer.provide(ArtifactBytesKept),
				Layer.provide(FileBytesKept),
				Layer.provide(OutputsUnsaved),
				Layer.provide(SessionInputsUnresolved),
				Layer.provide(ListingStore.memory),
				Layer.provide(WebhookEventsNoop),
				Layer.provide(SessionHarnessLive),
			),
		).pipe(Layer.provide(executorLayer))
		const PiProviderLive = SessionHarnessLive.pipe(
			Layer.provide(executorLayer),
			Layer.provide(CheckfuLive),
		)
		const layer = Layer.mergeAll(
			makeWebhooksTestSupport().layer,
			makeWorkspacesTestSupport().layer,
			CheckfuLive,
			PiProviderLive,
		).pipe(
			Layer.provideMerge(makeArtifactStoreMemory().layer),
			Layer.provideMerge(makeFileStoreMemory().layer),
			Layer.provideMerge(makeArtifactDatabaseMemory().layer),
			Layer.provideMerge(ArtifactLinksTest),
			Layer.provideMerge(
				Layer.succeed(HarnessLimits, {
					attempts: 1,
					baseDelay: "1 millis",
					interruptTimeout: "100 millis",
					settleMargin: "500 millis",
				}),
			),
			Layer.provideMerge(Layer.succeed(HarnessTurnTimeout, "1 second")),
			Layer.provideMerge(Layer.succeed(HarnessTurnDeadlineMargin, "250 millis")),
			Layer.provideMerge(VaultsTestLive),
			Layer.provide(Domain.InMemory),
			Layer.provideMerge(Digest.layerWebCrypto),
			Layer.provideMerge(TestRuntimeContext),
			Layer.provideMerge(SecureRandom.layerWebCrypto),
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						CHECKFU_API_KEY: TEST_API_KEY,
						OPENAI_API_KEY: "sk-openai-test",
					}),
				),
			),
		)

		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const provider = yield* Harness
				const agentRes = yield* sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/agents",
					headers: AUTH_HEADERS,
					body: { name: "Race Agent", model: "gpt-4o-mini" },
				})
				const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }
				const envRes = yield* sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/environments",
					headers: AUTH_HEADERS,
					body: { name: "Race Env" },
				})
				const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

				const reply = yield* Effect.gen(function* () {
					const turn = yield* Effect.forkChild(
						provider.runTurn({
							last_reply_turn: 0,
							segment: 1,
							session_id: SessionId.make("sesn_graceful_race"),
							agent_id: agent.id,
							agent_version: 1,
							environment_id: env.id,
							resources: [],
							turn: 1,
							input: ["finish in time"],
						}),
					)
					yield* TestClock.adjust("750 millis")
					return yield* TestClock.withLive(Effect.timeout(Fiber.join(turn), "2 seconds"))
				}).pipe(Effect.provide(TestClock.layer()))
				expect(reply.text).toBe("Finished just in time")
				expect(reply.input_tokens).toBe(400)
				expect(reply.output_tokens).toBe(150)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	})
})
