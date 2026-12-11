import { SettleWorkflowSessionCursorsLive } from "../src/Automation/SettleWorkflowSessionCursors.policy.ts"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { EMPTY_RESOURCE_METADATA } from "../src/ResourceMetadata.ts"
import { NO_AGENT_SKILLS } from "../src/Agent/AgentSkills.ts"
import { messageContent } from "../src/Session/SendUserMessage.command.ts"
import { NO_AGENT_TOOLS, NO_MCP_SERVERS } from "../src/Mcp/McpServers.ts"
import { RecordInitialMessagesLive } from "../src/Session/RecordInitialMessages.policy.ts"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { ExpireArtifactReservationsLive } from "../src/Artifact/ExpireArtifactReservations.policy.ts"
import { ReleaseArtifactBytesLive } from "../src/Artifact/ReleaseArtifactBytes.policy.ts"
import { ExpireFileReservationsLive } from "../src/File/ExpireFileReservations.policy.ts"
import { ExpireFilesLive } from "../src/File/ExpireFiles.policy.ts"
import { ReleaseFileBytesLive } from "../src/File/ReleaseFileBytes.policy.ts"
import { ArtifactBytesKept } from "../src/Artifact/ArtifactBytes.external.ts"
import { FileBytesKept } from "../src/File/FileBytes.external.ts"
import { OutputsUnsaved } from "../src/Session/OutputsSaver.external.ts"
import { SessionInputsUnresolved } from "../src/Automation/SessionInputs.external.ts"
import { SaveSessionOutputsLive } from "../src/Session/SaveSessionOutputs.policy.ts"
import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import { AgentId } from "../src/Agent/Agent.id.ts"
import { AgentVersionId } from "../src/Agent/AgentVersion.id.ts"
import {
	ArmAutomationLive,
	EnsureAutomationAlarmLive,
} from "../src/Automation/ArmAutomation.policy.ts"
import { RunAutomationPollLive } from "../src/Automation/RunAutomationPoll.policy.ts"
import { FreeAutomationSlotLive } from "../src/Automation/FreeAutomationSlot.policy.ts"
import {
	ArchiveSessionAutomationsLive,
	FreeSessionAutomationSlotLive,
} from "../src/Automation/SessionAutomationOwnership.policy.ts"
import {
	EnsureAutomationRunStartedLive,
	StartAutomationRunLive,
} from "../src/Automation/StartAutomationRun.policy.ts"
import { ExecuteAutomationRunLive } from "../src/Automation/ExecuteAutomationRun.saga.ts"
import { SignalAutomationRunWaitLive } from "../src/Automation/SignalAutomationRunWait.policy.ts"
import { SignalAutomationAgentLive } from "../src/Automation/SignalAutomationAgent.policy.ts"
import { SignalAutomationParentLive } from "../src/Automation/SignalAutomationParent.policy.ts"
import { McpEventFiringListingLive } from "../src/Automation/McpEventFiringListing.projection.ts"
import { Checkfu, CheckfuDomainApi, CheckfuHandlersLive } from "../src/Checkfu.model.ts"
import { EnvironmentId } from "../src/Environment/Environment.id.ts"
import { ListingLive } from "../src/Listing/Listing.projection.ts"
import { ListingStore } from "../src/Listing/ListingStore.ts"
import { ListResourcesLive } from "../src/Listing/ListResources.query.ts"
import { BoundedAgentId, BoundedEnvironmentId } from "../src/Session/AdmitSession.command.ts"
import { EnsureTurnStarted, ensureTurnStarted } from "../src/Session/EnsureTurnStarted.policy.ts"
import {
	EnsureTurnStopped,
	EnsureTurnStoppedLive,
	ensureTurnStopped,
} from "../src/Session/EnsureTurnStopped.policy.ts"
import { DEFAULT_TURN_TIMEOUT_MS, Harness } from "../src/Session/Harness.external.ts"
import type { HarnessTurnInput } from "../src/Session/Harness.external.ts"
import type { SessionRuntime } from "../src/Session/SessionRuntime.ts"
import { RunTurnLive } from "../src/Session/RunTurn.saga.ts"
import { encodeSystemMessage } from "../src/Session/SendSystemMessage.command.ts"
import { Session } from "../src/Session/Session.aggregate.ts"
import { SessionId } from "../src/Session/Session.id.ts"
import { StartTurn, StartTurnLive } from "../src/Session/StartTurn.policy.ts"
import { PublishWebhookEventsLive } from "../src/Webhook/PublishWebhookEvents.policy.ts"
import { WebhookEventsNoop } from "../src/Webhook/WebhookEvents.external.ts"

type Platform = ReturnType<typeof InMemory.make>

const T0 = Date.parse("2026-01-01T08:00:00.000Z")

const settle = (platform: Platform) =>
	Effect.gen(function* () {
		for (let i = 0; i < 1000; i++) {
			yield* platform.control.drain
			yield* Effect.yieldNow
			if (yield* platform.control.idle) {
				yield* Effect.yieldNow
				yield* platform.control.drain
				if (yield* platform.control.idle) {
					return
				}
			}
		}
		return yield* Effect.die(new Error("the platform did not settle"))
	})

const harnessOf =
	(
		calls: Array<string>,
		hold?: Deferred.Deferred<void>,
		{
			heldTurns = [1],
			slowStop,
			contexts,
			started,
			stoppedRoutes,
			releasedWithoutReply = [],
		}: {
			readonly heldTurns?: ReadonlyArray<number>
			readonly slowStop?: number
			readonly contexts?: Array<string | undefined>
			readonly started?: Array<HarnessTurnInput>
			readonly stoppedRoutes?: Array<SessionRuntime | undefined>
			readonly releasedWithoutReply?: ReadonlyArray<number>
		} = {},
	) =>
	(platform: Platform) =>
		Harness.toLayer(
			Effect.sync(() => {
				const stopped = new Map<number, Deferred.Deferred<void>>()
				const stopOf = (turn: number) => {
					const found = stopped.get(turn)
					if (found !== undefined) {
						return found
					}
					const made = Deferred.makeUnsafe<void>()
					stopped.set(turn, made)
					return made
				}
				const isStopped = (turn: number) => Deferred.isDoneUnsafe(stopOf(turn))
				return {
					discardWorkspace: () => Effect.void,
					eraseSession: () => Effect.void,
					storeRepositoryToken: () => Effect.void,
					interrupt: ({
						turn,
						runtime,
					}: {
						readonly turn: number
						readonly runtime?: SessionRuntime
					}) =>
						Effect.gen(function* () {
							calls.push(`interrupt:${turn}`)
							stoppedRoutes?.push(runtime)
							Deferred.doneUnsafe(stopOf(turn), Effect.void)
							if (turn === slowStop) {
								return yield* platform.control.suspended(Effect.never)
							}
						}),
					runTurn: (request: HarnessTurnInput) =>
						Effect.gen(function* () {
							const { turn, system_context } = request
							started?.push(request)
							if (isStopped(turn)) {
								calls.push(`refused:${turn}`)
								return yield* Effect.fail({ _tag: "TurnInterrupted" as const })
							}
							calls.push(`run:${turn}`)
							contexts?.push(system_context)
							if (hold !== undefined && heldTurns.includes(turn)) {
								yield* platform.control.suspended(
									Effect.raceFirst(Deferred.await(hold), Deferred.await(stopOf(turn))),
								)
							}
							if (isStopped(turn) || releasedWithoutReply.includes(turn)) {
								return yield* Effect.fail({ _tag: "TurnInterrupted" as const })
							}
							calls.push(`reply:${turn}`)
							return {
								thinking: null,
								text: "ok",
								input_tokens: 1,
								output_tokens: 1,
								stop_reason: { type: "end_turn" as const },
							}
						}),
				}
			}),
		)

interface Handlers {
	readonly missStartTurn?: boolean

	readonly delayEnsure?: Deferred.Deferred<void>
	readonly delayStop?: Deferred.Deferred<void>
}

const handlersOf =
	({ missStartTurn = false, delayEnsure, delayStop }: Handlers) =>
	(platform: Platform): typeof CheckfuHandlersLive =>
		Layer.mergeAll(
			RecordInitialMessagesLive,
			missStartTurn ? StartTurn.toLayer(Effect.succeed(() => Effect.void)) : StartTurnLive,
			EnsureTurnStarted.toLayer(
				Effect.map(
					ensureTurnStarted,
					(handle) => (trigger: Parameters<typeof handle>[0]) =>
						delayEnsure === undefined
							? handle(trigger)
							: Effect.andThen(
									platform.control.suspended(Deferred.await(delayEnsure)),
									handle(trigger),
								),
				),
			),
			delayStop === undefined
				? EnsureTurnStoppedLive
				: EnsureTurnStopped.toLayer(
						Effect.map(
							ensureTurnStopped,
							(handle) => (trigger: Parameters<typeof handle>[0]) =>
								Effect.andThen(
									platform.control.suspended(Deferred.await(delayStop)),
									handle(trigger),
								),
						),
					),
			SaveSessionOutputsLive,
			RunTurnLive,
			ArmAutomationLive,
			EnsureAutomationAlarmLive,
			RunAutomationPollLive,
			StartAutomationRunLive,
			ExecuteAutomationRunLive,
			SignalAutomationRunWaitLive,
			SignalAutomationAgentLive,
			SignalAutomationParentLive,
			EnsureAutomationRunStartedLive,
			SettleWorkflowSessionCursorsLive,
			FreeAutomationSlotLive,
			ArchiveSessionAutomationsLive,
			FreeSessionAutomationSlotLive,
			ExpireArtifactReservationsLive,
			ReleaseArtifactBytesLive,
			ExpireFileReservationsLive,
			ExpireFilesLive,
			ReleaseFileBytesLive,
			PublishWebhookEventsLive,
			ListingLive,
			McpEventFiringListingLive,
			ListResourcesLive,
		)

const sessionId = SessionId.make("sess_ensure")

const moveTo = (clock: { now: number }, at: number) =>
	Effect.andThen(
		Effect.sync(() => {
			clock.now = at
		}),
		TestClock.setTime(at),
	)

const run = <A, E, R>(
	handlers: (platform: Platform) => typeof CheckfuHandlersLive,
	harness: (platform: Platform) => ReturnType<ReturnType<typeof harnessOf>>,
	body: (platform: Platform, clock: { now: number }) => Effect.Effect<A, E, R>,
) => {
	const clock = { now: T0 }
	const platform = InMemory.make({ manual: true, now: () => clock.now })
	return Effect.gen(function* () {
		const domain = yield* CheckfuDomainApi.clientInProcess
		yield* domain.CreateAgent({
			metadata: EMPTY_RESOURCE_METADATA,
			harness: "pi",
			mcp_servers: NO_MCP_SERVERS,
			tools: NO_AGENT_TOOLS,
			skills: NO_AGENT_SKILLS,
			subagents: "",
			agent_id: AgentId.make("agent_ensure"),
			workspace_id: DEFAULT_WORKSPACE_ID,
			version_id: AgentVersionId.make("aver_ensure"),
			name: "Agent",
			model: { id: "gpt-4o-mini", provider_credential_id: "", effort: "" },
			system: null,
			description: null,
		})
		yield* domain.CreateEnvironment({
			environment_id: EnvironmentId.make("env_ensure"),
			workspace_id: DEFAULT_WORKSPACE_ID,
			name: "Env",
			description: null,
			config: { type: "cloud", networking: { type: "unrestricted" } },
		})
		yield* domain.AdmitSession({
			session_id: sessionId,
			workspace_id: DEFAULT_WORKSPACE_ID,
			agent_id: BoundedAgentId.make("agent_ensure"),
			agent_version: null,
			environment_id: BoundedEnvironmentId.make("env_ensure"),
			title: null,
			mcp_server_credentials: "[]",
			resources: [],
			vault_ids: [],
			metadata: "{}",
		})
		yield* settle(platform)
		return yield* body(platform, clock)
	}).pipe(
		Effect.scoped,
		Effect.provide(
			Checkfu.layer(
				handlers(platform).pipe(
					Layer.provide([
						harness(platform),
						ListingStore.memory,
						ArtifactBytesKept,
						FileBytesKept,
						OutputsUnsaved,
						SessionInputsUnresolved,
						WebhookEventsNoop,
					]),
				),
			).pipe(Layer.provide(platform.layer)),
		),
	)
}

describe("EnsureTurnStarted", () => {
	it.effect("delivers a late interrupt to the original runtime after a later selection", () =>
		Effect.gen(function* () {
			const provider = yield* Deferred.make<void>()
			const delayedStop = yield* Deferred.make<void>()
			const started: Array<HarnessTurnInput> = []
			const stoppedRoutes: Array<SessionRuntime | undefined> = []
			const deepseek = { harness: "deepseek", model: { id: "deepseek-flash" } } as const
			const codex = { harness: "codex", model: { id: "gpt-5.4" } } as const
			yield* run(
				handlersOf({ delayStop: delayedStop }),
				harnessOf([], provider, {
					heldTurns: [2],
					releasedWithoutReply: [2],
					started,
					stoppedRoutes,
				}),
				(platform) =>
					Effect.gen(function* () {
						const domain = yield* CheckfuDomainApi.clientInProcess
						const send = (text: string) =>
							domain.SendUserMessage({ session_id: sessionId, content: messageContent(text) })
						yield* send("Published input")
						yield* settle(platform)
						yield* domain.SelectSessionRuntime({ session_id: sessionId, ...deepseek })
						yield* send("Interrupted input")
						yield* settle(platform)
						yield* domain.SendUserInterrupt({ session_id: sessionId })
						yield* Deferred.succeed(provider, undefined)
						yield* settle(platform)
						expect(stoppedRoutes).toEqual([])
						yield* domain.SelectSessionRuntime({ session_id: sessionId, ...codex })
						yield* send("New runtime")
						yield* settle(platform)
						yield* Deferred.succeed(delayedStop, undefined)
						yield* settle(platform)
						const history = [{ turn: 1, user: "Published input", assistant: "ok" }]
						expect(
							started.map(({ turn, runtime, published }) => ({ turn, runtime, published })),
						).toEqual([
							{ turn: 1, runtime: undefined, published: undefined },
							{ turn: 2, runtime: { ...deepseek, generation: 1 }, published: history },
							{ turn: 3, runtime: { ...codex, generation: 2 }, published: history },
						])
						expect(stoppedRoutes).toEqual([{ ...deepseek, generation: 1 }])
						expect(platform.control.failures).toEqual([])
					}),
			)
		}),
	)

	it.effect("uses the context committed when each turn starts after delayed delivery", () => {
		const calls: Array<string> = []
		const contexts: Array<string | undefined> = []
		return Effect.flatMap(Deferred.make<void>(), (delayEnsure) =>
			run(
				handlersOf({ missStartTurn: true, delayEnsure }),
				harnessOf(calls, undefined, { contexts }),
				(platform) =>
					Effect.gen(function* () {
						const domain = yield* CheckfuDomainApi.clientInProcess
						const context = (text: string) =>
							domain.SendSystemMessage({
								session_id: sessionId,
								content_json: encodeSystemMessage([{ type: "text", text }]),
							})
						yield* context("First instructions")
						yield* domain.SendUserMessage({
							session_id: sessionId,
							content: messageContent("first"),
						})
						yield* settle(platform)
						expect(calls).toEqual([])
						yield* context("New instructions")
						yield* domain.SendUserMessage({
							session_id: sessionId,
							content: messageContent("second"),
						})
						yield* Deferred.succeed(delayEnsure, undefined)
						yield* settle(platform)
						expect(contexts).toEqual([
							"First instructions",
							"First instructions\n\nNew instructions",
						])
						expect(calls).toEqual(["run:1", "reply:1", "run:2", "reply:2"])
						expect(platform.control.failures).toEqual([])
					}),
			),
		)
	})

	it.effect("runs a turn that StartTurn never saw", () => {
		const calls: Array<string> = []
		return run(handlersOf({ missStartTurn: true }), harnessOf(calls), (platform) =>
			Effect.gen(function* () {
				const domain = yield* CheckfuDomainApi.clientInProcess
				yield* domain.SendUserMessage({ session_id: sessionId, content: messageContent("first") })
				yield* settle(platform)
				expect(yield* (yield* Session).get(sessionId)).toMatchObject({ _tag: "Idle", turn: 1 })
				expect(calls).toEqual(["run:1", "reply:1"])
				expect(platform.control.failures).toEqual([])
			}),
		)
	})

	it.effect(
		"runs the turn of a message queued behind a running turn that StartTurn never saw",
		() => {
			const calls: Array<string> = []
			return Effect.flatMap(Deferred.make<void>(), (hold) =>
				run(handlersOf({ missStartTurn: true }), harnessOf(calls, hold), (platform) =>
					Effect.gen(function* () {
						const domain = yield* CheckfuDomainApi.clientInProcess
						yield* domain.SendUserMessage({
							session_id: sessionId,
							content: messageContent("first"),
						})
						yield* settle(platform)
						yield* domain.SendUserMessage({
							session_id: sessionId,
							content: messageContent("queued"),
						})
						yield* Deferred.succeed(hold, undefined)
						yield* settle(platform)
						expect(yield* (yield* Session).get(sessionId)).toMatchObject({ _tag: "Idle", turn: 2 })
						expect(calls).toEqual(["run:1", "reply:1", "run:2", "reply:2"])
						expect(platform.control.failures).toEqual([])
					}),
				),
			)
		},
	)

	it.effect(
		"replays a delayed start with the system context visible when the segment started",
		() => {
			const calls: Array<string> = []
			const contexts: Array<string | undefined> = []
			return Effect.flatMap(Deferred.make<void>(), (delayEnsure) =>
				run(
					handlersOf({ missStartTurn: true, delayEnsure }),
					harnessOf(calls, undefined, { contexts }),
					(platform) =>
						Effect.gen(function* () {
							const domain = yield* CheckfuDomainApi.clientInProcess
							yield* domain.SendUserMessage({
								session_id: sessionId,
								content: messageContent("first"),
							})
							yield* settle(platform)
							yield* domain.SendSystemMessage({
								session_id: sessionId,
								content_json: encodeSystemMessage([{ type: "text", text: "Use metric units." }]),
							})
							yield* settle(platform)
							expect(calls).toEqual([])
							yield* Deferred.succeed(delayEnsure, undefined)
							yield* settle(platform)
							yield* domain.SendUserMessage({
								session_id: sessionId,
								content: messageContent("second"),
							})
							yield* settle(platform)
							expect(calls).toEqual(["run:1", "reply:1", "run:2", "reply:2"])
							expect(contexts).toEqual([undefined, "Use metric units."])
							expect(platform.control.failures).toEqual([])
						}),
				),
			)
		},
	)

	it.effect("starts each turn once when StartTurn sees it too", () => {
		const calls: Array<string> = []
		return Effect.flatMap(Deferred.make<void>(), (hold) =>
			run(handlersOf({}), harnessOf(calls, hold), (platform) =>
				Effect.gen(function* () {
					const domain = yield* CheckfuDomainApi.clientInProcess
					yield* domain.SendUserMessage({ session_id: sessionId, content: messageContent("first") })
					yield* settle(platform)
					yield* domain.SendUserMessage({
						session_id: sessionId,
						content: messageContent("queued"),
					})
					yield* Deferred.succeed(hold, undefined)
					yield* settle(platform)
					expect(yield* (yield* Session).get(sessionId)).toMatchObject({ _tag: "Idle", turn: 2 })
					expect(calls).toEqual(["run:1", "reply:1", "run:2", "reply:2"])
					expect(platform.control.failures).toEqual([])
				}),
			),
		)
	})
})

describe("turn deadlines with a late EnsureTurnStarted delivery", () => {
	const lateDelivery = (missStartTurn: boolean, endsAt: number) => {
		const calls: Array<string> = []
		return Effect.flatMap(
			Effect.all([Deferred.make<void>(), Deferred.make<void>()]),
			([hold, delayEnsure]) =>
				run(handlersOf({ missStartTurn, delayEnsure }), harnessOf(calls, hold), (platform, clock) =>
					Effect.gen(function* () {
						const domain = yield* CheckfuDomainApi.clientInProcess
						const sessions = yield* Session
						yield* moveTo(clock, T0)
						yield* domain.SendUserMessage({
							session_id: sessionId,
							content: messageContent("first"),
						})
						yield* settle(platform)
						yield* moveTo(clock, T0 + DEFAULT_TURN_TIMEOUT_MS - 60 * 1000)
						yield* Deferred.succeed(delayEnsure, undefined)
						yield* settle(platform)
						yield* moveTo(clock, endsAt - 1000)
						yield* settle(platform)
						expect(yield* sessions.get(sessionId)).toMatchObject({ _tag: "Running", turn: 1 })
						yield* moveTo(clock, endsAt + 1000)
						yield* settle(platform)
						expect(yield* sessions.get(sessionId)).toMatchObject({ _tag: "Idle", turn: 1 })
						expect(calls).not.toContain("reply:1")
						expect(platform.control.failures).toEqual([])
					}),
				),
		)
	}

	it.effect("does not move the deadline StartTurn armed when its run started", () =>
		lateDelivery(false, T0 + DEFAULT_TURN_TIMEOUT_MS),
	)

	it.effect("gives a recovered run its full deadline from when it starts", () =>
		lateDelivery(true, T0 + DEFAULT_TURN_TIMEOUT_MS - 60 * 1000 + DEFAULT_TURN_TIMEOUT_MS),
	)
})

describe("EnsureTurnStopped", () => {
	it.effect("honors an interrupt sent before the recovered run starts", () => {
		const calls: Array<string> = []
		return Effect.flatMap(Deferred.make<void>(), (delayEnsure) =>
			run(handlersOf({ missStartTurn: true, delayEnsure }), harnessOf(calls), (platform) =>
				Effect.gen(function* () {
					const domain = yield* CheckfuDomainApi.clientInProcess
					yield* domain.SendUserMessage({ session_id: sessionId, content: messageContent("first") })
					yield* domain.SendUserInterrupt({ session_id: sessionId })
					yield* settle(platform)
					yield* Deferred.succeed(delayEnsure, undefined)
					yield* settle(platform)
					expect(yield* (yield* Session).get(sessionId)).toMatchObject({ _tag: "Idle", turn: 1 })
					expect(calls).toEqual(["interrupt:1", "refused:1"])
					expect(platform.control.failures).toEqual([])
				}),
			),
		)
	})

	it.effect("honors an interrupt sent while the recovered run is under way", () => {
		const calls: Array<string> = []
		return Effect.flatMap(Deferred.make<void>(), (hold) =>
			run(handlersOf({ missStartTurn: true }), harnessOf(calls, hold), (platform) =>
				Effect.gen(function* () {
					const domain = yield* CheckfuDomainApi.clientInProcess
					yield* domain.SendUserMessage({ session_id: sessionId, content: messageContent("first") })
					yield* settle(platform)
					yield* domain.SendUserInterrupt({ session_id: sessionId })
					yield* settle(platform)
					expect(yield* (yield* Session).get(sessionId)).toMatchObject({ _tag: "Idle", turn: 1 })
					expect(calls).toEqual(["run:1", "interrupt:1"])
					expect(platform.control.failures).toEqual([])
				}),
			),
		)
	})
})

describe("EnsureTurnStopped on termination", () => {
	it.effect("stops a run under way when the session is archived", () => {
		const calls: Array<string> = []
		return Effect.flatMap(Deferred.make<void>(), (hold) =>
			run(handlersOf({}), harnessOf(calls, hold), (platform) =>
				Effect.gen(function* () {
					const domain = yield* CheckfuDomainApi.clientInProcess
					yield* domain.SendUserMessage({ session_id: sessionId, content: messageContent("first") })
					yield* settle(platform)
					yield* domain.ArchiveSession({ session_id: sessionId })
					yield* settle(platform)
					expect(yield* (yield* Session).get(sessionId)).toMatchObject({
						_tag: "Terminated",
						archived: true,
					})
					expect(calls).toEqual(["run:1", "interrupt:1"])
					expect(platform.control.failures).toEqual([])
				}),
			),
		)
	})

	it.effect("refuses the recovered run of a session archived before it started", () => {
		const calls: Array<string> = []
		return Effect.flatMap(Deferred.make<void>(), (delayEnsure) =>
			run(handlersOf({ missStartTurn: true, delayEnsure }), harnessOf(calls), (platform) =>
				Effect.gen(function* () {
					const domain = yield* CheckfuDomainApi.clientInProcess
					yield* domain.SendUserMessage({ session_id: sessionId, content: messageContent("first") })
					yield* domain.ArchiveSession({ session_id: sessionId })
					yield* settle(platform)
					yield* Deferred.succeed(delayEnsure, undefined)
					yield* settle(platform)
					expect(calls).toEqual(["interrupt:1"])
					expect(platform.control.failures).toEqual([])
				}),
			),
		)
	})
})

describe("EnsureTurnStopped per turn", () => {
	it.effect("stops a later turn while an earlier turn's stop is still unacknowledged", () => {
		const calls: Array<string> = []
		return Effect.flatMap(Deferred.make<void>(), (hold) =>
			run(handlersOf({}), harnessOf(calls, hold, { heldTurns: [1, 2], slowStop: 1 }), (platform) =>
				Effect.gen(function* () {
					const domain = yield* CheckfuDomainApi.clientInProcess
					yield* domain.SendUserMessage({ session_id: sessionId, content: messageContent("first") })
					yield* settle(platform)
					yield* domain.SendUserMessage({
						session_id: sessionId,
						content: messageContent("second"),
					})
					yield* domain.SendUserInterrupt({ session_id: sessionId })
					yield* settle(platform)
					expect(yield* (yield* Session).get(sessionId)).toMatchObject({
						_tag: "Running",
						turn: 2,
					})
					yield* domain.SendUserInterrupt({ session_id: sessionId })
					yield* settle(platform)
					expect(yield* (yield* Session).get(sessionId)).toMatchObject({ _tag: "Idle", turn: 2 })
					expect(calls).toEqual(["run:1", "interrupt:1", "run:2", "interrupt:2"])
					expect(platform.control.failures).toEqual([])
				}),
			),
		)
	})
})

describe("the hosted model's handlers", () => {
	it.effect("send each stop to the harness once", () => {
		const calls: Array<string> = []
		return Effect.flatMap(Deferred.make<void>(), (hold) =>
			run(
				() => CheckfuHandlersLive,
				harnessOf(calls, hold, { heldTurns: [1, 2] }),
				(platform) =>
					Effect.gen(function* () {
						const domain = yield* CheckfuDomainApi.clientInProcess
						yield* domain.SendUserMessage({
							session_id: sessionId,
							content: messageContent("first"),
						})
						yield* settle(platform)
						yield* domain.SendUserInterrupt({ session_id: sessionId })
						yield* settle(platform)
						yield* domain.SendUserMessage({
							session_id: sessionId,
							content: messageContent("second"),
						})
						yield* settle(platform)
						yield* domain.ArchiveSession({ session_id: sessionId })
						yield* settle(platform)
						expect(calls).toEqual(["run:1", "interrupt:1", "run:2", "interrupt:2"])
						expect(platform.control.failures).toEqual([])
					}),
			),
		)
	})
})
