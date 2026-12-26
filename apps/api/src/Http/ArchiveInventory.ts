import type { AgentId } from "@checkfu/domain/Agent"
import { MAX_LIVE_AUTOMATIONS, decodeGraph } from "@checkfu/domain/Automation"
import type { EnvironmentId } from "@checkfu/domain/Environment"
import type { MemoryStoreId } from "@checkfu/domain/Memory"
import type { ArtifactId } from "@checkfu/domain/Artifact"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { AutomationId, DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type { TenantAgentMutationResult } from "../Tenant/TenantResourceStore.ts"
import type { TenantListingEntry } from "../Tenant/TenantStore.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import { collectAutomationResourceRefs } from "../Workflow/PlatformDispatch.ts"
import { graphOfSnapshot } from "./AutomationGraphValidation.ts"
import { reject } from "./HttpHelpers.ts"

export type ArchiveResource =
	| { readonly field: "agent_id"; readonly id: AgentId }
	| { readonly field: "environment_id"; readonly id: EnvironmentId }
	/** `versions` are the Agent versions that have the artifact as a skill. */
	| {
			readonly field: "artifact_id"
			readonly id: ArtifactId
			readonly versions: ReadonlyArray<string>
	  }
	/** An archived store can still be read, so only its deletion waits for an Automation that reads it. */
	| { readonly field: "memory_store_id"; readonly id: MemoryStoreId; readonly deleting: boolean }

const rejectInUse = (automationId: string) =>
	reject(
		409,
		`Automation ${automationId} still references this resource. Change or archive that Automation first.`,
		{
			code: ERROR_CODES.automationDependencyInUse,
			automation_id: AutomationId.make(automationId),
		},
	)

type InUse = Extract<TenantAgentMutationResult, { readonly status: "in_use" }>

const isInUse = (result: { readonly status: string } | null): result is InUse =>
	result?.status === "in_use"

const RELEASE_LIMIT = "2 seconds"

/** Whether the Automation's own object gave its claim back. No answer in time counts as no. */
const isClaimReleased = (automation_id: string, workspace_id: WorkspaceId) =>
	Effect.gen(function* () {
		const automations = Option.getOrUndefined(yield* Effect.serviceOption(AutomationClient))
		if (automations === undefined) {
			return false
		}
		const released = yield* automations
			.forAutomation(automation_id)
			.releaseUnsavedClaim({ automation_id, workspace_id })
			.pipe(Effect.timeoutOption(RELEASE_LIMIT))
		return Option.getOrElse(released, () => false)
	}).pipe(
		Effect.catchDefect((defect) =>
			Effect.as(Effect.logWarning("Automation claim not released", defect), false),
		),
	)

/**
 * Archives or deletes something that Automations may claim. A create that saved nothing can leave a
 * claim, so a refusal asks that Automation once, and tries again only when it gave the claim back.
 */
export const refuseWhileClaimed = <A extends { readonly status: string } | null, E, R>(
	workspaceId: WorkspaceId,
	attempt: Effect.Effect<A | InUse, E, R>,
) =>
	Effect.gen(function* () {
		const asked = new Set<string>()
		for (;;) {
			const result = yield* attempt
			if (!isInUse(result)) {
				return result
			}
			const id = result.automation_id
			if (asked.has(id) || !(yield* isClaimReleased(id, workspaceId))) {
				return yield* rejectInUse(id)
			}
			asked.add(id)
		}
	})

const isReferenced = (
	refs: ReturnType<typeof collectAutomationResourceRefs>,
	resource: ArchiveResource,
): boolean => {
	switch (resource.field) {
		case "agent_id":
			return refs.agent_ids.includes(resource.id)
		case "environment_id":
			return refs.environment_ids.includes(resource.id)
		case "artifact_id":
			return (
				refs.artifact_ids.includes(resource.id) ||
				refs.agent_versions.some((version) => resource.versions.includes(version))
			)
		case "memory_store_id":
			return refs.memory_stores.some(
				({ id, read_only }) => id === resource.id && (resource.deleting || !read_only),
			)
	}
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
						const refs = collectAutomationResourceRefs(
							details,
							Option.getOrElse(decodeGraph(config.graphJson), () => graphOfSnapshot(undefined)),
						)
						if (isReferenced(refs, resource)) {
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
