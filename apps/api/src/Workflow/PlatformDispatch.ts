import {
	decodePlatformAutomationConfig,
	decodeGraph,
	decodeSessionInputs,
	hasWorkflowTemplateReference,
} from "@checkfu/domain/Automation"
import type { AutomationGraph, AutomationSessionInputs } from "@checkfu/domain/Automation"
import * as Option from "effect/Option"
import type { AlarmJobRecord, makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { makeAutomationListingRow } from "./AutomationArchive.ts"
import { LISTED } from "@checkfu/domain/Listing"
import * as Clock from "effect/Clock"
import type { AutomationDetailsRecord } from "./AutomationRuntimeStore.ts"
import type { AutomationStore } from "./AutomationStore.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { agentVersionRef } from "../Tenant/TenantResourceStore.ts"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { absurd } from "effect/Function"
import * as Schema from "effect/Schema"

/** Each alarm continues one scan page or retries one recipient of the original event. */
export const PlatformPage = Schema.Struct({
	event: Schema.Struct({
		workspaceId: WorkspaceId,
		eventId: Schema.String,
		eventType: Schema.String,
		resourceId: Schema.String,
		resourceType: Schema.String,
		occurredAt: Schema.Finite,
		originSessionId: Schema.optionalKey(Schema.String),
		originTurn: Schema.optionalKey(Schema.Int),
		originRunId: Schema.optionalKey(Schema.String),
		automationId: Schema.optionalKey(Schema.String),
	}),
	attempt: Schema.String,
	after: Schema.String,
	retry: Schema.optionalKey(Schema.String),
	first: Schema.optionalKey(
		Schema.Array(Schema.Struct({ id: Schema.String, epoch: Schema.NullOr(Schema.Int) })),
	),
})
export type PlatformPage = typeof PlatformPage.Type
export type DeliverPlatformPage = (page: PlatformPage) => Effect.Effect<ReadonlyArray<PlatformPage>>

/** Connects the dispatcher object's alarms to the API's run executor. */
export class PlatformDriver extends Context.Service<PlatformDriver, DeliverPlatformPage>()(
	"@checkfu/api/Workflow/PlatformDriver",
) {}

/** Invalidate before changing the owner. A stale reader cannot commit against a different epoch. */
export const patchAutomationDetails = (
	store: AutomationStore,
	tenants: TenantClientService | undefined,
	patch: Parameters<AutomationStore["patchDetails"]>[0],
) =>
	Effect.gen(function* () {
		if (patch.platform_config_json === undefined || !tenants) {
			return store.patchDetails(patch)
		}
		const config = store.getConfig()
		if (!config) {
			return store.patchDetails(patch)
		}
		const { automationId: id, tenantId: workspace } = config
		const tenant = tenants.forTenant(workspace)
		const { details, epoch } = yield* Effect.acquireUseRelease(
			Effect.sync(store.beginPlatformEdit),
			() =>
				Effect.gen(function* () {
					const epoch = yield* tenant.editingPlatform(id, workspace)
					return { details: store.patchDetails(patch), epoch }
				}),
			(finish) => Effect.sync(finish),
		)
		const snapshot = store.getDetails()
		if (epoch !== 0 && !snapshot.platformEditing) {
			yield* tenant.indexPlatform({
				id,
				workspace,
				epoch,
				events: decodePlatformAutomationConfig(snapshot.platform_config_json ?? undefined).map(
					(trigger) => trigger.event,
				),
			})
		}
		return details
	})

/** What must stay for this Automation, also the Agent versions it is pinned to, whose skills it needs. */
export const collectAutomationResourceRefs = (
	{
		agent_id: agentId,
		agent_version: agentVersion,
		agent_profile: agentProfile,
		environment_id: environmentId,
		session_inputs_json,
	}: Pick<
		AutomationDetailsRecord,
		"agent_id" | "agent_version" | "agent_profile" | "environment_id" | "session_inputs_json"
	>,
	graph: AutomationGraph,
) => {
	const agentIds = new Set<string>()
	const environmentIds = new Set<string>()
	const agentVersions = new Set<string>()
	const artifactIds = new Set<string>()
	const usedStores = new Set<string>()
	const readStores = new Set<string>()
	// A templated ID is resolved, and checked against the workspace, when the step runs.
	const addStore = (id: string, stores = usedStores) => {
		if (!hasWorkflowTemplateReference(id)) {
			stores.add(id)
		}
	}
	const addArtifact = (id: string) => {
		if (!hasWorkflowTemplateReference(id)) {
			artifactIds.add(id)
		}
	}
	const addMounts = (resources: AutomationSessionInputs["resources"]) => {
		for (const resource of resources) {
			if (resource.type === "memory_store") {
				addStore(resource.memory_store_id)
			} else if (resource.type === "artifact" || resource.type === "skill") {
				addArtifact(resource.artifact_id)
			}
		}
	}
	addMounts(Option.getOrUndefined(decodeSessionInputs(session_inputs_json))?.resources ?? [])
	if (agentId !== null && agentId !== "") {
		agentIds.add(agentId)
		// A profile keeps the version it points to by itself.
		if (!agentProfile && agentVersion > 0) {
			agentVersions.add(agentVersionRef(agentId, agentVersion))
		}
	}
	if (environmentId !== null && environmentId !== "") {
		environmentIds.add(environmentId)
	}
	for (const step of Object.values(graph.nodes)) {
		const node = step.type === "each" ? step.do : step
		switch (node.type) {
			case "agent":
			case "batch":
				if (node.agent?.id !== undefined && node.agent.id !== "") {
					agentIds.add(node.agent.id)
					agentVersions.add(agentVersionRef(node.agent.id, node.agent.version))
				}
				if (node.environment_id !== undefined && node.environment_id !== "") {
					environmentIds.add(node.environment_id)
				}
				if (node.type === "agent") {
					addMounts(node.resources ?? [])
					if (node.criteria?.source !== undefined) {
						addArtifact(node.criteria.source.artifact_id)
					}
				}
				break
			case "artifact":
				addArtifact(node.artifact_id)
				break
			case "memory":
				addStore(node.memory_store_id, node.action === "read" ? readStores : usedStores)
				break
			case "consolidate":
				// This step takes its IDs as written, so a template here names no Agent.
				agentIds.add(node.agent_id)
				addStore(node.memory_store_id)
				break
			case "sessions":
				// A templated Agent is resolved, and checked against the workspace, when the step runs.
				if (node.agent_id !== "" && !hasWorkflowTemplateReference(node.agent_id)) {
					agentIds.add(node.agent_id)
				}
				break
			// Credentials, Automations, Sessions and files can be taken away while a step names them.
			case "http":
			case "tool":
			case "code":
			case "model":
			case "decide":
			case "run":
			case "parallel":
			case "message":
			case "file":
			case "transform":
			case "if":
			case "wait":
			case "approve":
			case "end":
				break
			default:
				absurd(node)
		}
	}
	return {
		agent_ids: Array.from(agentIds),
		environment_ids: Array.from(environmentIds),
		agent_versions: Array.from(agentVersions),
		artifact_ids: Array.from(artifactIds),
		memory_stores: [
			...Array.from(usedStores, (id) => ({ id, read_only: false })),
			...Array.from(readStores, (id) => ({ id, read_only: true })),
		],
	}
}

type AutomationResourceRefs = ReturnType<typeof collectAutomationResourceRefs>

/** Marks what the saved Automation names too: it may be gone, and an edit of the rest still saves. */
const claimOf = (refs: AutomationResourceRefs, before?: AutomationResourceRefs) => ({
	...refs,
	saved:
		before === undefined
			? []
			: [...before.agent_ids, ...before.environment_ids, ...before.artifact_ids],
	memory_stores: refs.memory_stores.map((store) => ({
		...store,
		saved:
			before?.memory_stores.some(
				({ id, read_only }) => id === store.id && (store.read_only || !read_only),
			) ?? false,
	})),
})

/** The durable projection repair is armed before claiming any additional resources. */
export const REVISION_JOB = "automation_revision"
type Revision = Parameters<AutomationStore["publishRevision"]>[0]
const graphFrom = (text: string) => Option.getOrThrow(decodeGraph(text || undefined))

/** Names an Automation whose object may still be empty when its repair runs. */
const Creating = Schema.Struct({ automation_id: Schema.String, workspace_id: Schema.String })
const decodeCreating = Schema.decodeUnknownOption(Schema.fromJsonString(Creating))

const armRepair = Effect.fnUntraced(function* (
	alarms: ReturnType<typeof makeAlarmJobs> | undefined,
	creating?: typeof Creating.Type,
) {
	const dueAt = (yield* Clock.currentTimeMillis) + 60_000
	yield* Effect.promise(async () =>
		alarms?.schedule({
			jobId: REVISION_JOB,
			kind: REVISION_JOB,
			dueAt,
			payload: creating,
			policy: "retry",
		}),
	)
})

/**
 * Reconcile either outcome of a crash at the revision transaction using committed state only.
 * An Automation the workspace refuses to list, as it is being erased, would be missed by that
 * erasure: it is erased here and the answer is false.
 */
export const reconcileRevision = (
	store: AutomationStore,
	tenants: TenantClientService | undefined,
) =>
	Effect.gen(function* () {
		const config = store.getConfig()
		if (!config || config.status === "archived") {
			return true
		}
		if (!tenants) {
			return yield* Effect.die(new Error("Missing TenantClient"))
		}
		const { automationId: id, tenantId: workspace } = config
		const tenant = tenants.forTenant(workspace)
		const details = store.getDetails()
		const refs = collectAutomationResourceRefs(details, graphFrom(config.graphJson))
		const listed = yield* tenant.recordListingRows(
			[
				makeAutomationListingRow({
					id,
					workspace_id: workspace,
					created_at: config.createdAt,
					name: config.name,
					revision: details.revision,
					agent_id: details.agent_id || null,
					status: LISTED,
					parent_session_id: details.parent_session_id,
				}),
			],
			[],
		)
		if (listed === false) {
			yield* tenants.directory.deleteAutomationDirectory(id)
			store.eraseAll()
			return false
		}
		const epoch = yield* tenant.editingPlatform(id, workspace)
		const synced = yield* tenant.claimAutomationResourceRefs({
			automation_id: id,
			workspace_id: workspace,
			...claimOf(refs, refs),
			allow_archived: true,
			epoch,
		})
		if (synced.status !== "ok") {
			return yield* Effect.die(new Error("Automation references pending"))
		}
		yield* tenant.indexPlatform({
			id,
			workspace,
			epoch,
			events: decodePlatformAutomationConfig(details.platform_config_json ?? undefined).map(
				(t) => t.event,
			),
		})
		return true
	})

/**
 * Gives back the references of a create that wrote no Automation. The permit makes this wait for a
 * create in progress; once an Automation is written, the answer is false and its references stay.
 */
export const releaseUnsavedClaim = (
	store: AutomationStore,
	tenants: TenantClientService | undefined,
	{ automation_id, workspace_id }: typeof Creating.Type,
) =>
	store.serializeRevision(
		Effect.gen(function* () {
			if (store.getConfig() !== null) {
				return false
			}
			if (!tenants) {
				return yield* Effect.die(new Error("Missing TenantClient"))
			}
			yield* tenants.forTenant(workspace_id).clearAutomationResourceRefs(automation_id)
			return true
		}),
	)

/** Settles a cut create or publication. A create that wrote no Automation gives its references back. */
export const repairRevision = (
	store: AutomationStore,
	tenants: TenantClientService | undefined,
	job: AlarmJobRecord,
) =>
	Effect.gen(function* () {
		const creating = Option.getOrUndefined(decodeCreating(job.payloadJson))
		if (creating !== undefined && (yield* releaseUnsavedClaim(store, tenants, creating))) {
			return
		}
		yield* store.serializeRevision(reconcileRevision(store, tenants))
	})

/**
 * Claims the references of a new Automation, writes it and its alarms at once, then lists it. Its
 * object repeats the listing, or gives the references back, after a cut.
 */
export const createAutomation = (
	store: AutomationStore,
	tenants: TenantClientService | undefined,
	input: Parameters<AutomationStore["create"]>[0],
	alarms?: ReturnType<typeof makeAlarmJobs>,
) =>
	store.serializeRevision(
		Effect.gen(function* () {
			if (!tenants) {
				return yield* Effect.die(new Error("Missing TenantClient"))
			}
			if (store.getConfig() !== null) {
				return { kind: "exists" } as const
			}
			const { automationId, workspace, definition } = input
			yield* armRepair(alarms, { automation_id: automationId, workspace_id: workspace })
			const claimed = yield* tenants.forTenant(workspace).claimAutomationResourceRefs({
				automation_id: automationId,
				workspace_id: workspace,
				creating: { parent_session_id: input.parentSessionId },
				...claimOf(collectAutomationResourceRefs(definition, graphFrom(definition.graph_json))),
			})
			if (claimed.status !== "ok") {
				return { kind: "unavailable", claimed } as const
			}
			yield* tenants.directory.registerAutomationDirectory(automationId, workspace)
			const created = store.create(input)
			if (!(yield* reconcileRevision(store, tenants))) {
				return { kind: "erasing" } as const
			}
			yield* Effect.promise(async () => alarms?.cancel(REVISION_JOB))
			return { kind: "created", ...created } as const
		}),
	)

/** Keep the prior references protected until the owner has committed or rejected the new revision. */
export const publishRevision = (
	store: AutomationStore,
	tenants: TenantClientService | undefined,
	input: Revision,
	alarms?: ReturnType<typeof makeAlarmJobs>,
) =>
	store.serializeRevision(
		Effect.gen(function* () {
			const config = store.getConfig()
			const revision = store.getDetails().revision
			if (
				!config ||
				config.status === "archived" ||
				config.tenantId !== input.workspace ||
				revision !== input.revision
			) {
				return { kind: "conflict", revision } as const
			}
			if (!tenants) {
				return yield* Effect.die(new Error("Missing TenantClient"))
			}
			const { automationId: id, tenantId: workspace } = config
			const tenant = tenants.forTenant(workspace)
			yield* armRepair(alarms)
			const refs = claimOf(
				collectAutomationResourceRefs(input.definition, graphFrom(input.definition.graph_json)),
				collectAutomationResourceRefs(store.getDetails(), graphFrom(config.graphJson)),
			)
			return yield* Effect.acquireUseRelease(
				Effect.sync(store.beginPlatformEdit),
				() =>
					Effect.gen(function* () {
						const epoch = yield* tenant.editingPlatform(id, workspace)
						const claimed = yield* tenant.claimAutomationResourceRefs({
							automation_id: id,
							workspace_id: workspace,
							...refs,
							allow_archived: input.allowArchived,
							reserve: true,
							epoch,
						})
						if (claimed.status === "stale") {
							return { kind: "conflict", revision: store.getDetails().revision } as const
						}
						if (claimed.status !== "ok") {
							return { kind: "unavailable", claimed } as const
						}
						return store.publishRevision(input)
					}),
				(finish) =>
					Effect.gen(function* () {
						finish()
						yield* reconcileRevision(store, tenants)
						if (alarms) {
							yield* Effect.promise(() => alarms.cancel(REVISION_JOB))
						}
					}),
			)
		}),
	)
