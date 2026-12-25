import type { AgentId } from "@checkfu/domain/Agent"
import { MAX_LIVE_AUTOMATIONS, decodeGraph } from "@checkfu/domain/Automation"
import type { EnvironmentId } from "@checkfu/domain/Environment"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { AutomationId, DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type { TenantListingEntry } from "../Tenant/TenantStore.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import { reject } from "./HttpHelpers.ts"

export type ArchiveResource =
	| { readonly field: "agent_id"; readonly id: AgentId }
	| { readonly field: "environment_id"; readonly id: EnvironmentId }

export const rejectInUse = (automationId: string) =>
	reject(409, `Automation ${automationId} still references this resource.`, {
		code: ERROR_CODES.automationDependencyInUse,
		automation_id: AutomationId.make(automationId),
	})

const graphReferencesResource = (graphJson: string, resource: ArchiveResource): boolean => {
	const graph = Option.getOrNull(decodeGraph(graphJson))
	if (graph === null) {
		return false
	}
	return Object.values(graph.nodes).some((step) => {
		const node = step.type === "each" ? step.do : step
		return resource.field === "agent_id"
			? (node.type === "agent" && node.agent?.id === resource.id) ||
					(node.type === "sessions" && node.agent_id === resource.id)
			: node.type === "agent" && node.environment_id === resource.id
	})
}

export const checkAutomationArchiveConflict = (
	tenants: TenantClientService,
	resource: ArchiveResource,
	workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
) =>
	Effect.gen(function* () {
		const automationsOpt = yield* Effect.serviceOption(AutomationClient)
		if (Option.isNone(automationsOpt)) {
			return
		}
		const automations = automationsOpt.value
		const tenant = tenants.forTenant(workspaceId)
		const pageSize = Math.max(1, MAX_LIVE_AUTOMATIONS)
		let after: TenantListingEntry | undefined

		for (let page = 0; page < 50; page += 1) {
			const rows = yield* tenant.pageListingRows(
				{
					kind: "automation",
					workspace_id: workspaceId,
					include_archived: false,
					agent_id: null,
					order: "asc",
				},
				after,
				pageSize,
			)
			if (rows.length === 0) {
				break
			}
			const conflicts = yield* Effect.forEach(
				rows,
				(row) =>
					Effect.gen(function* () {
						const stub = automations.forAutomation(row.id)
						const config = yield* stub.getConfig()
						if (config === null || config.status === "archived") {
							return null
						}
						const details = yield* stub.getDetails()
						if (details.archived_at !== null) {
							return null
						}
						const topLevelMatch =
							resource.field === "agent_id"
								? details.agent_id === resource.id
								: details.environment_id === resource.id
						if (topLevelMatch || graphReferencesResource(config.graphJson, resource)) {
							return row.id
						}
						return null
					}),
				{ concurrency: 8 },
			)
			const conflictId = conflicts.find((id): id is string => id !== null)
			if (conflictId !== undefined) {
				return yield* rejectInUse(conflictId)
			}
			if (rows.length < pageSize) {
				break
			}
			after = rows.at(-1)
		}
	})
