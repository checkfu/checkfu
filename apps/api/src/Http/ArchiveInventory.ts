import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import type { AutomationView } from "@checkfu/domain/Automation/AutomationView.view"
import { MAX_LIVE_AUTOMATIONS } from "@checkfu/domain/Automation/AutomationCapacity.aggregate"
import { AUTOMATION_CAPACITY } from "@checkfu/domain/Automation/AutomationCapacity.id"
import type { AutomationCapacityId } from "@checkfu/domain/Automation/AutomationCapacity.id"
import { AutomationDependencyInUse } from "@checkfu/domain/Automation/GuardedArchives"
import type { AutomationReference } from "@checkfu/domain/Automation/GuardedArchives"
import { decodeGraph } from "@checkfu/domain/Automation/Graph"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { AutomationCapacityScope } from "./AutomationCapacityScope.ts"
import { present, reject } from "./HttpHelpers.ts"
import type { makeLister } from "./Listing.ts"

const inventoryUnavailable = "The automation inventory is changing. Run apply again."

type ArchiveResource =
	| { readonly field: "agent_id"; readonly id: AgentId }
	| { readonly field: "environment_id"; readonly id: EnvironmentId }

const readAutomationSnapshot = (
	views: Effect.Success<typeof AutomationView>,
	id: string,
	resource: ArchiveResource,
	unavailableMessage = `Automation ${id} projection is not ready.`,
) =>
	Effect.gen(function* () {
		const snapshot = yield* present(yield* views.get(Automation.ref(id)), 503, unavailableMessage)
		const graph = yield* present(decodeGraph(snapshot.graph), 503, unavailableMessage)
		const graph_uses_resource = Object.values(graph.nodes).some((step) => {
			const node = step.type === "each" ? step.do : step
			return resource.field === "agent_id"
				? (node.type === "agent" && node.agent?.id === resource.id) ||
						(node.type === "sessions" && node.agent_id === resource.id)
				: node.type === "agent" && node.environment_id === resource.id
		})
		return {
			id: snapshot.id,
			revision: snapshot.revision,
			agent_id: snapshot.agent_id === null ? null : AgentId.make(snapshot.agent_id),
			environment_id:
				snapshot.environment_id === null ? null : EnvironmentId.make(snapshot.environment_id),
			graph_uses_resource,
			archived_at: snapshot.archived_at,
		}
	})

export const withArchiveInventory = <A, E, R>(
	list: Effect.Success<typeof makeLister>,
	views: Effect.Success<typeof AutomationView>,
	resource: ArchiveResource,
	send: (
		inventory: ReadonlyArray<AutomationReference>,
		capacityId: AutomationCapacityId,
	) => Effect.Effect<A, E, R>,
	workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
) =>
	Effect.gen(function* () {
		const scope = yield* AutomationCapacityScope
		if (scope.capacityId !== undefined) {
			const ids = yield* scope.archiveInventory
			if (ids === null || ids.length > MAX_LIVE_AUTOMATIONS) {
				return yield* reject(503, inventoryUnavailable)
			}
			return {
				capacityId: scope.capacityId,
				inventory: yield* Effect.forEach(
					ids,
					(id) => readAutomationSnapshot(views, id, resource, inventoryUnavailable),
					{ concurrency: 8 },
				),
			}
		}
		const page = yield* list(
			"automation",
			{ limit: MAX_LIVE_AUTOMATIONS, workspace_id: workspaceId },
			(id) => readAutomationSnapshot(views, id, resource),
		)
		if (page.next_page !== null) {
			return yield* reject(503, inventoryUnavailable)
		}
		return {
			capacityId: workspaceId === DEFAULT_WORKSPACE_ID ? AUTOMATION_CAPACITY : workspaceId,
			inventory: page.data,
		}
	}).pipe(
		Effect.flatMap(({ capacityId, inventory }) =>
			send(
				inventory.map(({ archived_at: _archivedAt, ...entry }) => entry),
				capacityId,
			),
		),
		Effect.retry({
			while: Predicate.isTagged("AutomationInventoryChanged"),
			schedule: Schedule.spaced("200 millis"),
			times: 4,
		}),
		Effect.catchIf(Schema.is(AutomationDependencyInUse), (error) =>
			reject(409, `Automation ${error.automation_id} still references this resource.`, {
				code: ERROR_CODES.automationDependencyInUse,
				automation_id: error.automation_id,
			}),
		),
	)
