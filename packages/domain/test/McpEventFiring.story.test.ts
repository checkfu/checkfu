import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ArchiveAutomation } from "../src/Automation/ArchiveAutomation.command.ts"
import { Automation } from "../src/Automation/Automation.aggregate.ts"
import { AutomationId } from "../src/Automation/Automation.id.ts"
import { CreateAutomation } from "../src/Automation/CreateAutomation.command.ts"
import {
	FireAuthorizedMcpEvent,
	FireAuthorizedMcpEventDecision,
} from "../src/Automation/FireAuthorizedMcpEvent.decision.ts"
import {
	EraseMcpEventFiring,
	McpEventFiring,
	SealMcpEventFiring,
} from "../src/Automation/McpEventFiring.aggregate.ts"
import { WorkspaceId } from "../src/Workspaces/Workspace.id.ts"

class McpEventFiringModel extends Domain.Model("McpEventFiringModel", {
	aggregates: [Automation, McpEventFiring],
	decisions: [FireAuthorizedMcpEventDecision],
	rewrites: [EraseMcpEventFiring],
}) {}

it.effect(
	"commits one firing per authorized delivery across distinct concurrent command IDs",
	() => {
		const platform = InMemory.make({ manual: true, now: () => 1 })
		const layer = McpEventFiringModel.layer(Layer.empty).pipe(Layer.provide(platform.layer))
		const workspace_id = WorkspaceId.make("workspace_mcp")
		const automation_id = AutomationId.make("auto_mcp")
		const sibling = AutomationId.make("auto_mcp_sibling")
		return Effect.gen(function* () {
			const automations = yield* Automation
			const firings = yield* McpEventFiring
			const fire = yield* FireAuthorizedMcpEventDecision
			for (const id of [automation_id, sibling]) {
				yield* automations.send(
					new CreateAutomation({
						automation_id: id,
						workspace_id,
						name: "MCP delivery",
						description: null,
						agent_id: "agent_fixture",
						agent_version: 1,
						environment_id: "env_fixture",
						text: "Record the change.",
						schedule: null,
						graph: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
					}),
				)
			}
			const input = {
				receipt_id: "binding-event-digest",
				automation_id,
				workspace_id,
				delivery_digest: "approved-delivery-digest",
				delivery: { source: "mcp" as const, event: "record.changed", body: '{"change":true}' },
			}
			const wrongWorkspace = new FireAuthorizedMcpEvent({
				...input,
				workspace_id: WorkspaceId.make("workspace_other"),
			})
			expect(yield* Effect.flip(fire.send(wrongWorkspace))).toMatchObject({
				_tag: "AutomationNotFound",
			})
			expect((yield* firings.get(input.receipt_id)).receipt).toBeNull()

			const fireDelivery = new FireAuthorizedMcpEvent(input)
			const receipts = yield* Effect.all(
				[
					fire.send(fireDelivery, { commandId: "first" }),
					fire.send(fireDelivery, { commandId: "replay" }),
				],
				{ concurrency: "unbounded" },
			)
			expect(receipts.map(({ reply }) => reply.run)).toEqual([1, 1])
			expect(
				receipts
					.flatMap(({ events }) => events)
					.map(({ _tag }) => _tag)
					.sort(),
			).toEqual(["automation.fired", "mcp_event_firing.recorded"])
			expect(yield* firings.get(input.receipt_id)).toEqual({
				receipt: {
					workspace_id,
					automation_id,
					delivery_digest: input.delivery_digest,
					run: 1,
				},
				sealed: false,
			})
			expect((yield* automations.get(automation_id)).runs).toBe(1)
			for (const mismatch of [{ automation_id: sibling }, { delivery_digest: "other-digest" }]) {
				expect(
					yield* Effect.flip(fire.send(new FireAuthorizedMcpEvent({ ...input, ...mismatch }))),
				).toMatchObject({ _tag: "McpEventFiringConflict" })
			}
			expect((yield* automations.get(sibling)).runs).toBe(0)

			// Sealing and rewriting erases the durable firing receipt and blocks replay.
			yield* firings.send(new SealMcpEventFiring({ receipt_id: input.receipt_id }))
			const rewritten = yield* firings.rewrite(input.receipt_id, new EraseMcpEventFiring(), {
				rewriteId: "workspace-erasure/1",
			})
			yield* firings.rewritten(rewritten)
			expect(yield* firings.get(input.receipt_id)).toEqual({
				receipt: null,
				sealed: true,
			})
			expect(yield* Effect.flip(fire.send(new FireAuthorizedMcpEvent(input)))).toMatchObject({
				_tag: "McpEventFiringConflict",
			})

			yield* automations.send(new ArchiveAutomation({ automation_id }))
			expect(
				yield* Effect.flip(
					fire.send(new FireAuthorizedMcpEvent({ ...input, receipt_id: "later" })),
				),
			).toMatchObject({ _tag: "AutomationNotFound" })
			expect((yield* firings.get("later")).receipt).toBeNull()
		}).pipe(Effect.provide(layer))
	},
)
