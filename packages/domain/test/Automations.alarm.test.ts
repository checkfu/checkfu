import { EMPTY_RESOURCE_METADATA } from "../src/ResourceMetadata.ts"
import { NO_AGENT_SKILLS } from "../src/Agent/AgentSkills.ts"
import { DEFAULT_WORKSPACE_ID, MAX_AUTOMATION_INFLIGHT_RUNS } from "@checkfu/sdk/Schemas"
import { NO_AGENT_TOOLS, NO_MCP_SERVERS } from "../src/Mcp/McpServers.ts"
import { UpdateAutomation } from "../src/Automation/UpdateAutomation.command.ts"
import { ArtifactBytesKept } from "../src/Artifact/ArtifactBytes.external.ts"
import { FileBytesKept } from "../src/File/FileBytes.external.ts"
import { OutputsUnsaved } from "../src/Session/OutputsSaver.external.ts"
import { SessionInputsUnresolved } from "../src/Automation/SessionInputs.external.ts"
import { UpdateAutomationDecision } from "../src/Automation/UpdateAutomation.decision.ts"
import { AgentId } from "../src/Agent/Agent.id.ts"
import { AgentVersionId } from "../src/Agent/AgentVersion.id.ts"
import { AUTOMATION_CAPACITY } from "../src/Automation/AutomationCapacity.id.ts"
import { Checkfu, CheckfuDomainApi, CheckfuHandlersLive } from "../src/Checkfu.model.ts"
import { EnvironmentId } from "../src/Environment/Environment.id.ts"
import { ListingStore } from "../src/Listing/ListingStore.ts"
import { WebhookEventsNoop } from "../src/Webhook/WebhookEvents.external.ts"
import { BoundedAgentId, BoundedEnvironmentId } from "../src/Session/AdmitSession.command.ts"
import { Harness } from "../src/Session/Harness.external.ts"
import * as InMemory from "@alchemy.run/domain/InMemory"
import * as Domain from "@alchemy.run/domain"
import type { AggregateStore, PolicyStore } from "@alchemy.run/domain/Platform"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ArchiveAutomation } from "../src/Automation/ArchiveAutomation.command.ts"
import {
	ArmAutomation,
	EnsureAutomationAlarmLive,
	nextFiringKey,
} from "../src/Automation/ArmAutomation.policy.ts"
import { Automation } from "../src/Automation/Automation.aggregate.ts"
import { CatalogPoll, CatalogPollFailed } from "../src/Automation/CatalogPoll.external.ts"
import { AutomationId } from "../src/Automation/Automation.id.ts"
import { RequestAutomationPoll } from "../src/Automation/AutomationPoll.command.ts"
import { CreateAutomation } from "../src/Automation/CreateAutomation.command.ts"
import { FireAutomation } from "../src/Automation/FireAutomation.command.ts"
import { PauseAutomation } from "../src/Automation/PauseAutomation.command.ts"
import { SuspendAutomation } from "../src/Automation/SuspendAutomation.command.ts"
import { ResumeAutomation } from "../src/Automation/ResumeAutomation.command.ts"
import { encodeAutomationPolling } from "../src/Automation/Polling.ts"
import { FirePlatformAutomation, RunAutomation } from "../src/Automation/RunAutomation.command.ts"
import {
	RunAutomationPoll,
	RunAutomationPollLive,
} from "../src/Automation/RunAutomationPoll.policy.ts"
import { Automations, AutomationsHandlersLive } from "../src/Automations.model.ts"

class PollingAutomations extends Domain.Model("PollingAutomations", {
	aggregates: [Automation],
	policies: [RunAutomationPoll],
}) {}

describe("Automation alarms", () => {
	it.effect(
		"settles catalog polls and retains the cursor after duplicate or oversized pages",
		() => {
			const start = Date.parse("2026-01-01T08:00:00.000Z")
			const minute = 60_000
			let now = start
			const platform = InMemory.make({ manual: true, now: () => now })
			const id = AutomationId.make("auto_catalog_poll")
			const firstCursor = "bootstrap_".repeat(80)
			const nextCursor = "next"
			const cursors: Array<string | null> = []
			const input = {
				kind: "catalog",
				source: "github",
				poll: "updated_issues",
				inputs: { owner: "fixture", repo: "sample" },
				every_seconds: 60,
				credential: { vault_id: "vault_fixture", credential_id: "vcrd_fixture" },
			} as const
			const item = { id: "42", occurredAt: "2026-01-01T08:01:01.000Z", payload: { id: 42 } }
			const catalog = CatalogPoll.toLayer(
				Effect.succeed(
					CatalogPoll.of({
						read: ({ cursor, polling, workspace_id }) =>
							Effect.suspend(() => {
								expect(polling).toEqual(input)
								expect(workspace_id).toBe(DEFAULT_WORKSPACE_ID)
								cursors.push(cursor)
								if (cursors.length === 4) {
									return Effect.fail(CatalogPollFailed.make({}))
								}
								if (cursors.length === 5) {
									return Effect.succeed({
										page: {
											items: [{ ...item, payload: "é".repeat(33_000) }],
											cursor: "oversized",
										},
									})
								}
								if (cursors.length === 6) {
									return Effect.succeed({ page: { items: [item], cursor: "recovered" } })
								}
								return Effect.succeed({
									page:
										cursor === null
											? { items: [], cursor: firstCursor }
											: { items: [item], cursor: nextCursor },
								})
							}),
					}),
				),
			)
			return Effect.gen(function* () {
				const automations = yield* Automation
				yield* automations.send(
					new CreateAutomation({
						automation_id: id,
						name: "Catalog",
						description: null,
						agent_id: "agent_001",
						agent_version: 1,
						environment_id: "env_001",
						text: "Read the issue.",
						schedule: null,
						polling: encodeAutomationPolling(input),
					}),
				)
				now += minute
				yield* automations.send(
					new RequestAutomationPoll({
						automation_id: id,
						revision: 1,
						activation: 0,
						scheduled_at: now,
					}),
				)
				yield* platform.control.drain
				expect(yield* automations.get(id)).toMatchObject({ runs: 0, poll_cursor: firstCursor })
				now += minute
				yield* platform.control.drain
				expect(yield* automations.get(id)).toMatchObject({ runs: 1, poll_cursor: nextCursor })
				now += minute
				yield* platform.control.drain
				expect(yield* automations.get(id)).toMatchObject({ runs: 1, poll_cursor: nextCursor })
				now += minute
				yield* platform.control.drain
				expect(yield* automations.get(id)).toMatchObject({ runs: 1, poll_cursor: nextCursor })
				now += minute
				yield* platform.control.drain
				expect(yield* automations.get(id)).toMatchObject({ runs: 1, poll_cursor: nextCursor })
				now += minute
				yield* platform.control.drain
				expect(yield* automations.get(id)).toMatchObject({ runs: 2, poll_cursor: "recovered" })
				expect(cursors).toEqual([null, firstCursor, nextCursor, nextCursor, nextCursor, nextCursor])
			}).pipe(
				Effect.scoped,
				Effect.provide(
					PollingAutomations.layer(RunAutomationPollLive).pipe(
						Layer.provide(catalog),
						Layer.provide(platform.layer),
					),
				),
			)
		},
	)

	it.effect("schedules from the commit time and honors a retained poll's next alarm", () => {
		const requested = Date.parse("2026-01-01T08:01:00.000Z")
		const committed = requested + 5000
		const next = committed + 60_000
		const retainedNext = committed + 70_000
		let now = committed
		const platform = InMemory.make({ manual: true, now: () => now })
		let aggregateStore: AggregateStore | undefined
		let policyStore: PolicyStore | undefined
		const captureStores = Layer.effect(
			Domain.Platform,
			Effect.map(Domain.Platform, (native) =>
				Domain.Platform.of({
					...native,
					model: (model) =>
						Effect.map(native.model(model), (host) => ({
							...host,
							aggregate: (definition, kit) =>
								Effect.tap(host.aggregate(definition, kit), (store) =>
									Effect.sync(() => {
										aggregateStore = store
									}),
								),
							policy: (definition, kit) =>
								Effect.tap(host.policy(definition, kit), (store) =>
									Effect.sync(() => {
										policyStore = store
									}),
								),
						})),
				}),
			),
		).pipe(Layer.provideMerge(platform.layer))
		const current = AutomationId.make("auto_poll_committed")
		const retained = AutomationId.make("auto_poll_retained")
		const config = {
			name: "Feed",
			description: null,
			agent_id: "agent_001",
			agent_version: 1,
			environment_id: "env_001",
			text: "Read the feed.",
			schedule: null,
			polling: encodeAutomationPolling({ url: "https://example.com/feed", every_seconds: 60 }),
			graph: "",
		}
		const request = { revision: 1, activation: 0, scheduled_at: requested }
		return Effect.gen(function* () {
			const automations = yield* Automation
			const seed = aggregateStore?.seed
			const policy = policyStore
			if (seed === undefined || policy === undefined) {
				return yield* Effect.die("Missing Automation aggregate or polling policy store")
			}
			yield* automations.send(new CreateAutomation({ ...config, automation_id: current }))
			const {
				events: [event],
			} = yield* automations.send(new RequestAutomationPoll({ ...request, automation_id: current }))
			expect(event).toMatchObject({ _tag: "automation.poll_requested", ...request })
			expect(event).not.toHaveProperty("next_at")
			const oldEvent = {
				_tag: "automation.poll_requested",
				...request,
				next_at: retainedNext,
				config: config.polling,
				cursor: null,
			}
			yield* seed(retained, [{ _tag: "automation.created", ...config, metadata: "{}" }, oldEvent])

			now = committed + 15_000
			const stream = `Automation/${retained}`
			yield* policy.receive({
				source: stream,
				seq: 2,
				origin: "Automation",
				envelope: { id: retained, stream, seq: 2, at: committed, commandId: "retained-poll" },
				target: { kind: "policy", name: "RunAutomationPoll" },
				key: stream,
				tag: oldEvent._tag,
				event: oldEvent,
			})
			yield* platform.control.drain
			expect((yield* automations.get(current)).poll_settled_at).toBe(requested)
			expect((yield* automations.get(retained)).poll_settled_at).toBe(requested)

			now = next - 1
			yield* platform.control.drain
			expect((yield* automations.get(current)).poll_requested_at).toBe(requested)
			now = next
			yield* platform.control.drain
			expect((yield* automations.get(current)).poll_requested_at).toBe(next)
			expect((yield* automations.get(retained)).poll_requested_at).toBe(requested)
			now = retainedNext
			yield* platform.control.drain
			expect((yield* automations.get(retained)).poll_requested_at).toBe(retainedNext)
		}).pipe(
			Effect.scoped,
			Effect.provide(
				PollingAutomations.layer(RunAutomationPollLive).pipe(Layer.provide(captureStores)),
			),
		)
	})

	const alarmAt = "2026-01-01T08:01:00.000Z"
	const scheduled_at = Date.parse(alarmAt)
	it.effect.each([
		{
			title: "advances an omitted cron occurrence without counting it as a run",
			schedule: { type: "cron", expression: "1 8 * * *", timezone: "UTC" },
			omission: {},
			state: { last_scheduled_at: scheduled_at, schedule_retry_at: 0 },
		},
		{
			title: "keeps an omitted one-time occurrence pending at its original instant",
			schedule: { type: "once", at: scheduled_at },
			omission: { retry_at: scheduled_at + 60_000 },
			state: { last_scheduled_at: 0, schedule_retry_at: scheduled_at + 60_000 },
		},
	] as const)("$title", ({ schedule, omission, state }) => {
		const start = Date.parse("2026-01-01T08:00:00.000Z")
		let now = start
		const platform = InMemory.make({ manual: true, now: () => now })
		const id = AutomationId.make("auto_omitted_alarm")
		return Effect.gen(function* () {
			const automations = yield* Automation
			yield* automations.send(
				new CreateAutomation({
					automation_id: id,
					name: "Capacity-limited automation",
					description: null,
					agent_id: "agent_001",
					agent_version: 1,
					environment_id: "env_001",
					text: "Run on schedule",
					schedule,
				}),
			)
			for (let count = 0; count < MAX_AUTOMATION_INFLIGHT_RUNS; count += 1) {
				yield* automations.send(new RunAutomation({ automation_id: id }))
			}
			now = scheduled_at
			const command = new FireAutomation({ automation_id: id, scheduled_at, activation: 0 })
			const before = yield* automations.get(id)
			const { events } = yield* automations.send(command)
			const after = yield* automations.get(id)
			expect(events).toEqual([
				{
					_tag: "automation.schedule_firing_omitted",
					scheduled_at,
					limit: "in_flight",
					...omission,
				},
			])
			expect(after).toMatchObject({ runs: before.runs, ...state })
			expect(
				Automation.definition.transitions?.ScheduledFiringNeedsAnActiveAutomationAndALaterInstant?.(
					{ before, after, command, events },
				),
			).toBe(true)
			expect((yield* automations.send(command)).events).toEqual([])
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Automations.layer(AutomationsHandlersLive).pipe(Layer.provide(platform.layer)),
			),
		)
	})

	it.effect(
		"arms one initial poll when the aggregate reconciliation catches up after a manual run",
		() => {
			const start = Date.parse("2026-01-01T08:00:00.000Z")
			let now = start
			const platform = InMemory.make({ manual: true, now: () => now })
			const id = AutomationId.make("auto_poll_alarm")
			return Effect.gen(function* () {
				const automations = yield* Automation
				yield* automations.send(
					new CreateAutomation({
						automation_id: id,
						name: "Feed",
						description: null,
						agent_id: "agent_001",
						agent_version: 1,
						environment_id: "env_001",
						text: "Read the feed.",
						schedule: null,
						polling: encodeAutomationPolling({
							url: "https://example.com/feed",
							every_seconds: 60,
						}),
					}),
				)
				now += 10_000
				yield* automations.send(new RunAutomation({ automation_id: id }))
				yield* platform.control.drain
				now = start + 60_000
				yield* platform.control.drain
				expect((yield* automations.get(id)).poll_requested_at).toBe(start + 60_000)
				now = start + 70_000
				yield* platform.control.drain
				expect((yield* automations.get(id)).poll_requested_at).toBe(start + 60_000)
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Automations.layer(AutomationsHandlersLive).pipe(Layer.provide(platform.layer)),
				),
			)
		},
	)

	it.effect("only consumes a platform dedupe key when a run is admitted", () => {
		const platform = InMemory.make({ manual: true })
		const id = AutomationId.make("auto_platform_retry")
		return Effect.gen(function* () {
			const automations = yield* Automation
			yield* automations.send(
				new CreateAutomation({
					automation_id: id,
					name: "Session event",
					description: null,
					agent_id: "agent_001",
					agent_version: 1,
					environment_id: "env_001",
					text: "Process the event.",
					schedule: null,
				}),
			)
			const send = (revision: number) =>
				automations.send(
					new FirePlatformAutomation({
						automation_id: id,
						expected_revision: revision,
						delivery: { source: "platform", event: "session.idle", body: "{}" },
						platform_origin: { depth: 1, ancestors: [] },
					}),
					{ commandId: "platform-event/retry" },
				)
			expect(yield* Effect.flip(send(2))).toMatchObject({ _tag: "AutomationRevisionConflict" })
			const accepted = yield* send(1)
			expect(accepted.events).toMatchObject([{ _tag: "automation.fired", run: 1 }])
			expect((yield* send(1)).events).toEqual(accepted.events)
			expect((yield* automations.get(id)).runs).toBe(1)
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Automations.layer(AutomationsHandlersLive).pipe(Layer.provide(platform.layer)),
			),
		)
	})

	it.effect("cancels the armed firing when the automation is paused or archived", () => {
		const platform = InMemory.make({
			manual: true,
			now: () => Date.parse("2026-01-01T08:00:00.000Z"),
		})
		const id = AutomationId.make("auto_alarm")
		return Effect.gen(function* () {
			const automations = yield* Automation
			const settle = platform.control.drain
			const cancelAgain = (activation: number) =>
				Effect.flip(
					automations.unschedule(
						id,
						nextFiringKey(activation, Date.parse("2026-01-01T09:00:00.000Z")),
					),
				).pipe(Effect.map((error) => error._tag))
			yield* automations.send(
				new CreateAutomation({
					automation_id: id,
					name: "Morning report",
					description: null,
					agent_id: "agent_001",
					agent_version: 1,
					environment_id: "env_001",
					text: "Write the morning report.",
					schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
				}),
			)
			yield* settle
			yield* automations.send(new PauseAutomation({ automation_id: id }))
			yield* settle
			expect(yield* cancelAgain(0)).toBe("AlreadyCancelled")

			yield* automations.send(new ResumeAutomation({ automation_id: id }))
			yield* settle
			yield* automations.send(
				new SuspendAutomation({
					automation_id: id,
					reason: "schedule_exhausted",
					expected_activation: 0,
				}),
			)
			expect(yield* automations.get(id)).toMatchObject({ status: "active", activation: 1 })
			yield* automations.send(new ArchiveAutomation({ automation_id: id }))
			yield* settle
			expect(yield* cancelAgain(1)).toBe("AlreadyCancelled")
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Automations.layer(
					Layer.merge(
						ArmAutomation.toLayer(Effect.succeed(() => Effect.void)),
						EnsureAutomationAlarmLive,
					),
				).pipe(Layer.provide(platform.layer)),
			),
		)
	})

	it.effect("arms nothing when a paused automation is updated, even with a new schedule", () => {
		const platform = InMemory.make({
			manual: true,
			now: () => Date.parse("2026-01-01T08:00:00.000Z"),
		})
		const harness = Harness.toLayer(
			Effect.succeed({
				interrupt: () => Effect.void,
				discardWorkspace: () => Effect.void,
				eraseSession: () => Effect.void,
				storeRepositoryToken: () => Effect.void,
				runTurn: () =>
					Effect.succeed({
						thinking: null,
						text: "ok",
						input_tokens: 1,
						output_tokens: 1,
						stop_reason: { type: "end_turn" as const },
					}),
			}),
		)
		const id = AutomationId.make("auto_paused")
		return Effect.gen(function* () {
			const domain = yield* CheckfuDomainApi.clientInProcess
			const automations = yield* Automation
			const settle = platform.control.drain
			yield* domain.CreateAgent({
				metadata: EMPTY_RESOURCE_METADATA,
				harness: "pi",
				mcp_servers: NO_MCP_SERVERS,
				tools: NO_AGENT_TOOLS,
				skills: NO_AGENT_SKILLS,
				subagents: "",
				agent_id: AgentId.make("agent_alarm"),
				workspace_id: DEFAULT_WORKSPACE_ID,
				version_id: AgentVersionId.make("aver_alarm"),
				name: "Reporter",
				model: { id: "gpt-4o-mini", provider_credential_id: "", effort: "" },
				system: null,
				description: null,
			})
			yield* domain.CreateEnvironment({
				environment_id: EnvironmentId.make("env_alarm"),
				workspace_id: DEFAULT_WORKSPACE_ID,
				name: "Cloud",
				description: null,
				config: { type: "cloud", networking: { type: "unrestricted" } },
			})
			yield* domain.AdmitAutomation({
				polling: "",
				graph: "",
				automation_id: id,
				workspace_id: DEFAULT_WORKSPACE_ID,
				capacity_id: AUTOMATION_CAPACITY,
				name: "Morning report",
				description: null,
				agent_id: BoundedAgentId.make("agent_alarm"),
				agent_version: null,
				environment_id: BoundedEnvironmentId.make("env_alarm"),
				text: "Write the morning report.",
				schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
			})
			yield* settle
			yield* domain.PauseAutomation({ automation_id: id })
			yield* settle
			yield* (yield* UpdateAutomationDecision).send(
				new UpdateAutomation({
					automation_id: id,
					expected_revision: 1,
					content_changed: false,
					name: "Morning report",
					description: null,
					agent_id: BoundedAgentId.make("agent_alarm"),
					agent_version: 1,
					environment_id: BoundedEnvironmentId.make("env_alarm"),
					text: "Write the morning report.",
					schedule: { type: "cron", expression: "0 12 * * *", timezone: "UTC" },
				}),
			)
			yield* settle
			const cancelled = yield* Effect.flip(
				automations.unschedule(id, nextFiringKey(0, Date.parse("2026-01-01T09:00:00.000Z"))),
			)
			expect(cancelled._tag).toBe("AlreadyCancelled")

			yield* domain.ResumeAutomation({ automation_id: id })
			yield* settle
			const scheduled = yield* automations.get(id)
			yield* (yield* UpdateAutomationDecision).send(
				new UpdateAutomation({
					automation_id: id,
					expected_revision: 2,
					content_changed: false,
					name: "Morning report",
					description: null,
					agent_id: BoundedAgentId.make("agent_alarm"),
					agent_version: 1,
					environment_id: BoundedEnvironmentId.make("env_alarm"),
					text: "Write the morning report.",
					schedule: null,
				}),
			)
			yield* settle
			const alarm = nextFiringKey(scheduled.activation, Date.parse("2026-01-01T12:00:00.000Z"))
			expect((yield* Effect.flip(automations.unschedule(id, alarm)))._tag).toBe("AlreadyCancelled")
			expect(yield* automations.get(id)).toMatchObject({
				status: "active",
				schedule_expression: "",
				runs: 0,
			})
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Checkfu.layer(
					CheckfuHandlersLive.pipe(
						Layer.provide([
							ArtifactBytesKept,
							FileBytesKept,
							OutputsUnsaved,
							SessionInputsUnresolved,
							WebhookEventsNoop,
						]),
						Layer.provide([harness, ListingStore.memory]),
					),
				).pipe(Layer.provide(platform.layer)),
			),
		)
	})
})
