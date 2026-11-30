import { EMPTY_RESOURCE_METADATA } from "../src/ResourceMetadata.ts"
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
import { AutomationId } from "../src/Automation/Automation.id.ts"
import { CreateAutomation } from "../src/Automation/CreateAutomation.command.ts"
import { PauseAutomation } from "../src/Automation/PauseAutomation.command.ts"
import { SuspendAutomation } from "../src/Automation/SuspendAutomation.command.ts"
import { ResumeAutomation } from "../src/Automation/ResumeAutomation.command.ts"
import { Automations } from "../src/Automations.model.ts"

describe("Automation alarms", () => {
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
				agent_id: AgentId.make("agent_alarm"),
				version_id: AgentVersionId.make("aver_alarm"),
				name: "Reporter",
				model: { id: "gpt-4o-mini", provider_credential_id: "" },
				system: null,
				description: null,
			})
			yield* domain.CreateEnvironment({
				environment_id: EnvironmentId.make("env_alarm"),
				name: "Cloud",
				description: null,
				config: { type: "cloud", networking: { type: "unrestricted" } },
			})
			yield* domain.AdmitAutomation({
				automation_id: id,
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
