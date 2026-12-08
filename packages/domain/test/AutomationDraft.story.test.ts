import assert from "node:assert/strict"
import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { AutomationId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { Agent } from "../src/Agent/Agent.aggregate.ts"
import { AgentId } from "../src/Agent/Agent.id.ts"
import { AgentVersionId } from "../src/Agent/AgentVersion.id.ts"
import { CreateAgent } from "../src/Agent/CreateAgent.command.ts"
import { CreateAgentDecision } from "../src/Agent/CreateAgent.decision.ts"
import { Automation } from "../src/Automation/Automation.aggregate.ts"
import {
	AutomationDraft,
	AutomationDraftRestored,
	AutomationDraftSaved,
	SealAutomationDraft,
} from "../src/Automation/AutomationDraft.aggregate.ts"
import { AutomationDraftDefinition } from "../src/Automation/AutomationDraftDefinition.ts"
import { AutomationView } from "../src/Automation/AutomationView.view.ts"
import { CreateAutomation } from "../src/Automation/CreateAutomation.command.ts"
import {
	DiscardAutomationDraft,
	DiscardAutomationDraftDecision,
} from "../src/Automation/DiscardAutomationDraft.decision.ts"
import {
	EraseAutomationDraft,
	makeEraseAutomationDraft,
} from "../src/Automation/EraseAutomationDraft.rewrite.ts"
import {
	PublishAutomationDraft,
	PublishAutomationDraftDecision,
	PublishAutomationDraftWithAgent,
	PublishAutomationDraftWithAgentDecision,
	PublishAutomationDraftWithDefaultsDecision,
	PublishAutomationDraftWithEnvironment,
	PublishAutomationDraftWithEnvironmentDecision,
} from "../src/Automation/PublishAutomationDraft.decision.ts"
import {
	RestoreAutomationDraft,
	RestoreAutomationDraftDecision,
} from "../src/Automation/RestoreAutomationDraft.decision.ts"
import {
	SaveAutomationDraft,
	SaveAutomationDraftDecision,
} from "../src/Automation/SaveAutomationDraft.decision.ts"
import { UpdateAutomationWithoutDefaults } from "../src/Automation/UpdateAutomation.command.ts"
import { UpdateAutomationWithoutDefaultsDecision } from "../src/Automation/UpdateAutomation.decision.ts"
import { Environment } from "../src/Environment/Environment.aggregate.ts"
import { EnvironmentId } from "../src/Environment/Environment.id.ts"
import { CreateEnvironment } from "../src/Environment/CreateEnvironment.command.ts"
import { NO_AGENT_TOOLS, NO_MCP_SERVERS } from "../src/Mcp/McpServers.ts"
import { WorkspaceId } from "../src/Workspaces/WorkspaceTypes.ts"

class DraftSaveHistory extends Domain.View("DraftSaveHistory", {
	from: [AutomationDraft],
	key: AutomationDraft,
	events: [AutomationDraftSaved, AutomationDraftRestored],
	state: Schema.Array(Schema.NullOr(AutomationDraftDefinition)),
	initial: [],
	evolve: {
		"automation_draft.saved": (history, event) => [...history, event.definition],
		"automation_draft.restored": (history, event) => [...history, event.definition],
	},
}) {}

class AutomationDrafts extends Domain.Model("AutomationDrafts", {
	aggregates: [Automation, AutomationDraft, Agent, Environment],
	views: [AutomationView, DraftSaveHistory],
	rewrites: [EraseAutomationDraft],
	decisions: [
		CreateAgentDecision,
		SaveAutomationDraftDecision,
		RestoreAutomationDraftDecision,
		DiscardAutomationDraftDecision,
		PublishAutomationDraftDecision,
		PublishAutomationDraftWithAgentDecision,
		PublishAutomationDraftWithEnvironmentDecision,
		PublishAutomationDraftWithDefaultsDecision,
		UpdateAutomationWithoutDefaultsDecision,
	],
}) {}

const automation_id = AutomationId.make("auto_draft")
const owner = WorkspaceId.make("ws_draft_owner")
const stranger = WorkspaceId.make("ws_other")
const definition = {
	name: "Live workflow",
	description: null,
	text: "Run this",
	schedule: null,
}
const create = new CreateAutomation({
	automation_id,
	workspace_id: owner,
	agent_id: "agent_1",
	agent_version: 1,
	environment_id: "env_1",
	...definition,
})
const save = (
	expected_revision: number,
	base_revision: number,
	name: string,
	workspace_id = owner,
) =>
	new SaveAutomationDraft({
		automation_id,
		workspace_id,
		expected_revision,
		base_revision,
		definition: modelFree(name, "ready"),
	})

const modelFree = (name: string, result: string) =>
	AutomationDraftDefinition.make({
		name,
		description: null,
		text: null,
		schedule: null,
		agent_id: "",
		agent_version: 0,
		environment_id: "",
		graph: JSON.stringify({ start: "done", nodes: { done: { type: "end", result } } }),
	})

it.effect("publishes exactly the stored draft and changes the live view once", () => {
	const platform = InMemory.make({ manual: true })
	return Effect.gen(function* () {
		const automations = yield* Automation
		const drafts = yield* AutomationDraft
		const saves = yield* SaveAutomationDraftDecision
		const publishes = yield* PublishAutomationDraftDecision
		const publishesWithAgent = yield* PublishAutomationDraftWithAgentDecision
		const views = yield* AutomationView
		const ref = Automation.ref(automation_id)
		yield* automations.send(create)
		const next = modelFree("Published workflow", "accepted")
		yield* saves.send(
			new SaveAutomationDraft({
				automation_id,
				workspace_id: owner,
				expected_revision: 0,
				base_revision: 1,
				definition: next,
			}),
		)
		yield* platform.control.drain
		expect((yield* views.snapshot(ref)).state?.name).toBe("Live workflow")
		const command = {
			automation_id,
			workspace_id: owner,
			expected_revision: 1,
		}
		const foreignPublish = yield* Effect.flip(
			publishes.send(new PublishAutomationDraft({ ...command, workspace_id: stranger })),
		)
		expect(foreignPublish).toMatchObject({ _tag: "AutomationNotFound" })
		const changedReferences = yield* Effect.flip(
			publishesWithAgent.send(
				new PublishAutomationDraftWithAgent({ ...command, agent_id: AgentId.make("agent_other") }),
			),
		)
		expect(changedReferences).toMatchObject({ _tag: "AutomationDraftUnavailable" })
		expect((yield* drafts.get(automation_id)).status).toBe("saved")
		const [first, second] = yield* Effect.all(
			[
				Effect.result(
					publishes.send(new PublishAutomationDraft(command), { commandId: "publish-a" }),
				),
				Effect.result(
					publishes.send(new PublishAutomationDraft(command), { commandId: "publish-b" }),
				),
			],
			{ concurrency: "unbounded" },
		)
		const firstWon = Result.isSuccess(first)
		const winner = firstWon ? first : second
		const loser = firstWon ? second : first
		expect(firstWon).not.toBe(Result.isSuccess(second))
		expect(Result.isSuccess(winner) && winner.success).toMatchObject({
			reply: { revision: 2, draft_revision: 2 },
			events: [
				{ _tag: "automation.updated", revision: 2, name: next.name, graph: next.graph },
				{ _tag: "automation_draft.published", live_revision: 2 },
			],
		})
		expect(Result.isFailure(loser) && loser.failure).toMatchObject({
			_tag: "AutomationDraftRevisionConflict",
			current_revision: 2,
		})
		expect(yield* drafts.get(automation_id)).toEqual({ status: "empty", revision: 2 })
		yield* platform.control.drain
		expect((yield* views.snapshot(ref)).state).toMatchObject({
			name: next.name,
			graph: next.graph,
			revision: 2,
		})
	}).pipe(
		Effect.scoped,
		Effect.provide(AutomationDrafts.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})

it.effect("refuses both kinds of foreign default when publishing an owned draft", () => {
	const platform = InMemory.make({ manual: true })
	return Effect.gen(function* () {
		const automations = yield* Automation
		const drafts = yield* AutomationDraft
		const agents = yield* CreateAgentDecision
		const environments = yield* Environment
		const saves = yield* SaveAutomationDraftDecision
		const publishesWithAgent = yield* PublishAutomationDraftWithAgentDecision
		const publishesWithEnvironment = yield* PublishAutomationDraftWithEnvironmentDecision
		const agent_id = AgentId.make("agent_elsewhere")
		const environment_id = EnvironmentId.make("env_elsewhere")
		yield* automations.send(create)
		yield* agents.send(
			new CreateAgent({
				agent_id,
				version_id: AgentVersionId.make("aver_elsewhere"),
				workspace_id: stranger,
				harness: "pi",
				name: "Agent in another workspace",
				model: { id: "test-model" },
				system: null,
				description: null,
				mcp_servers: NO_MCP_SERVERS,
				tools: NO_AGENT_TOOLS,
			}),
		)
		yield* environments.send(
			new CreateEnvironment({
				environment_id,
				workspace_id: stranger,
				name: "Environment in another workspace",
				description: null,
				config: { type: "cloud", networking: { type: "unrestricted" } },
			}),
		)
		const workflow = modelFree("Owned draft", "ready")
		for (const [index, resource, definition] of [
			[0, "agent", { ...workflow, agent_id, agent_version: 1 }],
			[1, "environment", { ...workflow, environment_id }],
		] as const) {
			yield* saves.send(
				new SaveAutomationDraft({
					automation_id,
					workspace_id: owner,
					expected_revision: index,
					base_revision: 1,
					definition,
				}),
			)
			const command = { automation_id, workspace_id: owner, expected_revision: index + 1 }
			const refusal = yield* Effect.flip(
				resource === "agent"
					? publishesWithAgent.send(new PublishAutomationDraftWithAgent({ ...command, agent_id }))
					: publishesWithEnvironment.send(
							new PublishAutomationDraftWithEnvironment({ ...command, environment_id }),
						),
			)
			expect(refusal).toMatchObject({ _tag: "AutomationDraftDefaultUnavailable", resource })
		}
		expect((yield* automations.get(automation_id)).revision).toBe(1)
		expect(yield* drafts.get(automation_id)).toMatchObject({ status: "saved", revision: 2 })
	}).pipe(
		Effect.scoped,
		Effect.provide(AutomationDrafts.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})

it.live("erases earlier draft contents and preserves the sealed revision fence", () => {
	const platform = InMemory.make()
	return Effect.gen(function* () {
		const automations = yield* Automation
		const drafts = yield* AutomationDraft
		const saves = yield* SaveAutomationDraftDecision
		const history = yield* DraftSaveHistory
		const erase = yield* makeEraseAutomationDraft
		const ref = AutomationDraft.ref(automation_id)
		const first = save(0, 1, "First private draft")
		const second = save(1, 1, "Second private draft")
		yield* automations.send(create)
		yield* saves.send(first)
		const secondSave = yield* saves.send(second)
		const commit = secondSave.commits.find(
			({ stream }) => stream === `AutomationDraft/${automation_id}`,
		)
		assert.ok(commit)
		const saved = yield* history.get(ref, { atLeast: commit })
		expect(Option.getOrNull(saved)).toEqual([first.definition, second.definition])
		const erased = yield* erase(automation_id, "erase-draft")
		expect(erased.changed).toBe(2)
		expect((yield* history.snapshot(ref)).state).toEqual([null, null])
		expect(yield* drafts.get(automation_id)).toEqual({ status: "sealed", revision: 3 })
		expect(yield* erase(automation_id, "erase-draft")).toEqual(erased)
		const lateSave = yield* Effect.flip(saves.send(save(3, 1, "After erasure")))
		expect(lateSave).toMatchObject({ _tag: "AutomationDraftUnavailable" })
	}).pipe(
		Effect.scoped,
		Effect.provide(AutomationDrafts.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})

it.effect("allows one concurrent draft save at a given revision", () => {
	const platform = InMemory.make({ manual: true })
	return Effect.gen(function* () {
		const drafts = yield* AutomationDraft
		const automations = yield* Automation
		const saves = yield* SaveAutomationDraftDecision
		yield* automations.send(create)
		const first = save(0, 1, "First editor")
		const second = save(0, 1, "Second editor")
		const [firstResult, secondResult] = yield* Effect.all(
			[Effect.result(saves.send(first)), Effect.result(saves.send(second))],
			{ concurrency: "unbounded" },
		)
		const firstWon = Result.isSuccess(firstResult)
		const conflict = firstWon ? secondResult : firstResult
		expect(firstWon).not.toBe(Result.isSuccess(secondResult))
		expect(Result.isFailure(conflict) && conflict.failure).toMatchObject({
			_tag: "AutomationDraftRevisionConflict",
			expected_revision: 0,
			current_revision: 1,
		})
		expect(yield* drafts.get(automation_id)).toEqual({
			status: "saved",
			revision: 1,
			base_revision: 1,
			definition: firstWon ? first.definition : second.definition,
		})
		expect((yield* automations.get(automation_id)).revision).toBe(1)
	}).pipe(
		Effect.scoped,
		Effect.provide(AutomationDrafts.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})

it.live("fences concurrent restores and erases the retained draft definition", () => {
	const platform = InMemory.make()
	return Effect.gen(function* () {
		const automations = yield* Automation
		const drafts = yield* AutomationDraft
		const updates = yield* UpdateAutomationWithoutDefaultsDecision
		const restores = yield* RestoreAutomationDraftDecision
		const saves = yield* SaveAutomationDraftDecision
		const history = yield* DraftSaveHistory
		const erase = yield* makeEraseAutomationDraft
		yield* automations.send(create)
		yield* updates.send(
			new UpdateAutomationWithoutDefaults({
				automation_id,
				expected_revision: 1,
				...definition,
				name: "Updated live workflow",
				content_changed: true,
				clear_agent: false,
				clear_environment: false,
			}),
		)
		const restored = {
			automation_id,
			workspace_id: owner,
			expected_revision: 0,
			base_revision: 2,
			source_revision: 1,
			definition: modelFree("Earlier private workflow", "original"),
		}
		const denied = yield* Effect.flip(
			restores.send(new RestoreAutomationDraft({ ...restored, workspace_id: stranger })),
		)
		expect(denied._tag).toBe("AutomationNotFound")
		const races = yield* Effect.forEach(
			[restored, restored],
			(input) => Effect.result(restores.send(new RestoreAutomationDraft(input))),
			{ concurrency: "unbounded" },
		)
		expect(races.filter(Result.isSuccess)).toHaveLength(1)
		expect(races.filter(Result.isFailure).map((result) => result.failure._tag)).toEqual([
			"AutomationDraftRevisionConflict",
		])
		const edited = save(1, 2, "Edited restored workflow")
		const saved = yield* saves.send(edited)
		const ref = AutomationDraft.ref(automation_id)
		const commit = saved.commits.find(({ stream }) => stream === `AutomationDraft/${automation_id}`)
		assert.ok(commit)
		expect(Option.getOrNull(yield* history.get(ref, { atLeast: commit }))).toEqual([
			restored.definition,
			edited.definition,
		])
		expect(yield* drafts.get(automation_id)).toEqual({
			status: "saved",
			revision: 2,
			base_revision: 2,
			source_revision: 1,
			definition: edited.definition,
		})
		expect((yield* erase(automation_id, "erase-restored-draft")).changed).toBe(2)
		expect((yield* history.snapshot(ref)).state).toEqual([null, null])
		expect(yield* drafts.get(automation_id)).toEqual({ status: "sealed", revision: 3 })
		expect((yield* automations.get(automation_id)).revision).toBe(2)
	}).pipe(
		Effect.scoped,
		Effect.provide(AutomationDrafts.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})

it.effect("fences stale edits after discard and closes a sealed draft permanently", () => {
	const platform = InMemory.make({ manual: true })
	return Effect.gen(function* () {
		const drafts = yield* AutomationDraft
		const automations = yield* Automation
		const saves = yield* SaveAutomationDraftDecision
		const discards = yield* DiscardAutomationDraftDecision
		const updates = yield* UpdateAutomationWithoutDefaultsDecision
		yield* automations.send(create)
		const wrongWorkspace = yield* Effect.flip(saves.send(save(0, 1, "Foreign draft", stranger)))
		expect(wrongWorkspace).toMatchObject({ _tag: "AutomationNotFound" })
		yield* saves.send(save(0, 1, "Original draft"))
		const foreignDiscard = yield* Effect.flip(
			discards.send(
				new DiscardAutomationDraft({ automation_id, workspace_id: stranger, expected_revision: 1 }),
			),
		)
		expect(foreignDiscard).toMatchObject({ _tag: "AutomationNotFound" })
		const changedBase = yield* Effect.flip(saves.send(save(1, 2, "Changed base")))
		expect(changedBase).toMatchObject({
			_tag: "AutomationDraftBaseConflict",
			requested_base: 2,
			saved_base: 1,
		})
		yield* updates.send(
			new UpdateAutomationWithoutDefaults({
				automation_id,
				expected_revision: 1,
				...definition,
				name: "Updated live workflow",
				content_changed: true,
				clear_agent: false,
				clear_environment: false,
			}),
		)
		const staleBase = yield* Effect.flip(saves.send(save(1, 1, "Edit based on old live workflow")))
		expect(staleBase).toMatchObject({
			_tag: "AutomationRevisionConflict",
			expected_revision: 1,
			current_revision: 2,
		})
		yield* discards.send(
			new DiscardAutomationDraft({ automation_id, workspace_id: owner, expected_revision: 1 }),
		)
		const staleEdit = yield* Effect.flip(saves.send(save(1, 1, "Stale edit")))
		expect(staleEdit).toMatchObject({
			_tag: "AutomationDraftRevisionConflict",
			expected_revision: 1,
			current_revision: 2,
		})
		expect(yield* drafts.get(automation_id)).toEqual({ status: "empty", revision: 2 })
		yield* saves.send(save(2, 2, "New draft"))
		yield* drafts.send(new SealAutomationDraft({ automation_id }))
		yield* drafts.send(new SealAutomationDraft({ automation_id }))
		const sealedEdit = yield* Effect.flip(saves.send(save(4, 2, "Edit after seal")))
		const sealedDiscard = yield* Effect.flip(
			discards.send(
				new DiscardAutomationDraft({ automation_id, workspace_id: owner, expected_revision: 4 }),
			),
		)
		expect(sealedEdit).toMatchObject({ _tag: "AutomationDraftUnavailable" })
		expect(sealedDiscard).toMatchObject({ _tag: "AutomationDraftUnavailable" })
		expect(yield* drafts.get(automation_id)).toEqual({ status: "sealed", revision: 4 })
	}).pipe(
		Effect.scoped,
		Effect.provide(AutomationDrafts.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})
