import * as Workers from "@alchemy.run/cloudflare/Workers"
import * as Alchemy from "alchemy"
import * as Stage from "alchemy/Stage"
import { State, isActionState } from "alchemy/State"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export const PRODUCTION_STAGE = "production"

export const protectInProduction = Alchemy.RemovalPolicy.protect(
	Effect.map(Effect.service(Alchemy.Stage), (stage) => stage === PRODUCTION_STAGE),
)

/**
 * Runs an effect only when planning or deploying the production stage (never during `alchemy dev`).
 */
export const inProduction = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<void, E, R | Stage.Stage> =>
	Effect.gen(function* () {
		const stage = yield* Stage.Stage
		const isDev = yield* Alchemy.ALCHEMY_DEV.pipe(Effect.orElseSucceed(() => false))
		if (stage === PRODUCTION_STAGE && !isDev) {
			yield* effect
		}
	})

/**
 * Durable Object classes a retained deploy may delete with every object stored in them,
 * keyed `Worker/Class`, each with the reason.
 */
export const RETIRED_DURABLE_OBJECTS = {
	"ApiWorker/Webhooks.WebhookEndpointAggregate": "Replaced by SQLite TenantDO control plane.",
	"ApiWorker/Workspaces.WorkspaceAggregate": "Replaced by SQLite TenantDO control plane.",
	"ApiWorker/ApiKeys.ApiKeyAggregate": "Replaced by SQLite TenantDO control plane.",
	"ApiWorker/Audit.AuditChainAggregate": "Replaced by SQLite TenantDO control plane.",
	"ApiWorker/Budgets.BudgetAggregate": "Replaced by SQLite TenantDO control plane.",
	"ApiWorker/Erasure.ErasureJobAggregate": "Replaced by SQLite TenantDO control plane.",
	"ApiWorker/SiteAccess.SiteVisibilityAggregate": "Replaced by SQLite TenantDO control plane.",
	"ApiWorker/Vaults.VaultAggregate": "Replaced by SQLite TenantDO vaults store.",
	"ApiWorker/Vaults.CredentialAggregate": "Replaced by SQLite TenantDO vaults store.",
	"ApiWorker/Vaults.CredentialUrlClaimAggregate": "Replaced by SQLite TenantDO vaults store.",
	"ApiWorker/Vaults.McpEventSubscriptionAggregate": "Replaced by SQLite TenantDO vaults store.",
	"ApiWorker/Checkfu.AgentAggregate": "Replaced by SQLite TenantDO resource store.",
	"ApiWorker/Checkfu.EnvironmentAggregate": "Replaced by SQLite TenantDO resource store.",
	"ApiWorker/Checkfu.ArtifactAggregate": "Replaced by SQLite TenantDO resource store.",
	"ApiWorker/Checkfu.FileAggregate": "Replaced by SQLite TenantDO resource store.",
	"ApiWorker/Checkfu.MemoryStoreAggregate": "Replaced by SQLite TenantDO + RepoLineageDO.",
	"ApiWorker/Checkfu.MemoryAggregate": "Replaced by SQLite TenantDO + RepoLineageDO.",
	"ApiWorker/Checkfu.SessionAggregate": "Replaced by SQLite SessionDO.",
	"ApiWorker/Checkfu.SystemContextAggregate": "Replaced by SQLite SessionDO.",
	"ApiWorker/Checkfu.ModelRequestAggregate": "Replaced by SQLite SessionDO.",
	"ApiWorker/Checkfu.SessionUsageAggregate": "Replaced by SQLite SessionDO.",
	"ApiWorker/Checkfu.ToolConfirmationAggregate": "Replaced by SQLite SessionDO.",
	"ApiWorker/Checkfu.SessionOutputsAggregate": "Replaced by SQLite SessionDO.",
	"ApiWorker/Checkfu.AutomationAggregate": "Replaced by SQLite AutomationDO.",
	"ApiWorker/Checkfu.McpEventFiringAggregate": "Replaced by SQLite AutomationDO.",
	"ApiWorker/Checkfu.AutomationCapacityAggregate": "Replaced by SQLite AutomationDO.",
	"ApiWorker/Checkfu.SessionAutomationSlotsAggregate": "Replaced by SQLite AutomationDO.",
	"ApiWorker/Checkfu.AutomationRunControlAggregate": "Replaced by SQLite AutomationRunDO.",
	"ApiWorker/Checkfu.AutomationDraftAggregate": "Replaced by SQLite AutomationDO.",
	"ApiWorker/Checkfu.AutomationRunDeliveryAggregate": "Replaced by SQLite AutomationRunDO.",
	"ApiWorker/Checkfu.WorkflowActionDispatchAggregate": "Replaced by SQLite AutomationRunDO.",
	"ApiWorker/Checkfu.WorkflowForkAggregate": "Replaced by SQLite AutomationRunDO.",
	"ApiWorker/Checkfu.WorkflowForkBranchAggregate": "Replaced by SQLite AutomationRunDO.",
	"ApiWorker/Checkfu.WorkflowStepBudgetAggregate": "Replaced by SQLite AutomationRunDO.",
	"ApiWorker/Checkfu.AutomationStateAggregate": "Replaced by SQLite AutomationDO.",
	"ApiWorker/Checkfu.AutomationSamplePinAggregate": "Replaced by SQLite AutomationDO.",
	"ApiWorker/Checkfu.AutomationSessionCursorsAggregate": "Replaced by SQLite AutomationDO.",
	"ApiWorker/Checkfu.AutomationDecisionFeedbackAggregate": "Replaced by SQLite AutomationDO.",
	"ApiWorker/Checkfu.AgentView": "Replaced by direct SQLite DO reads (zero CQRS).",
	"ApiWorker/Checkfu.AgentVersionByNumberView": "Replaced by direct SQLite DO reads (zero CQRS).",
	"ApiWorker/Checkfu.EnvironmentView": "Replaced by direct SQLite DO reads (zero CQRS).",
	"ApiWorker/Checkfu.SessionView": "Replaced by direct SQLite SessionDO reads (zero CQRS).",
	"ApiWorker/Checkfu.SessionTurnCompletion":
		"Replaced by direct SQLite SessionDO reads (zero CQRS).",
	"ApiWorker/Checkfu.TurnInput": "Replaced by direct SQLite SessionDO reads (zero CQRS).",
	"ApiWorker/Checkfu.AutomationView": "Replaced by direct SQLite AutomationDO reads (zero CQRS).",
	"ApiWorker/Checkfu.AutomationVersionView":
		"Replaced by direct SQLite AutomationDO reads (zero CQRS).",
	"ApiWorker/Checkfu.AutomationRunView":
		"Replaced by direct SQLite AutomationRunDO reads (zero CQRS).",
	"ApiWorker/Checkfu.AutomationRunProgress":
		"Replaced by direct SQLite AutomationRunDO reads (zero CQRS).",
	"ApiWorker/Checkfu.ArtifactVersionView": "Replaced by direct SQLite TenantDO reads (zero CQRS).",
	"ApiWorker/Checkfu.MemoryStoreView": "Replaced by direct SQLite TenantDO reads (zero CQRS).",
	"ApiWorker/Checkfu.MemoryView": "Replaced by direct SQLite TenantDO reads (zero CQRS).",
	"ApiWorker/Checkfu.MemoryIndex": "Replaced by direct SQLite TenantDO reads (zero CQRS).",
	"ApiWorker/Checkfu.ModelUsageHistory": "Replaced by direct SQLite SessionDO reads (zero CQRS).",
	"ApiWorker/Checkfu.SessionOutputHistory":
		"Replaced by direct SQLite SessionDO reads (zero CQRS).",
	"ApiWorker/Checkfu.RunTurn": "Replaced by SessionRunner on SessionDO.",
	"ApiWorker/Checkfu.ExecuteAutomationRun": "Replaced by AutomationRunExecutor on AutomationRunDO.",
	"AlternateHarnessWorker/DurableHarnessSession": "Retired with Pi-only runtime simplification.",
} satisfies Readonly<Record<string, string>>

export class DurableObjectDeletionRefused extends Schema.TaggedError<
	DurableObjectDeletionRefused,
	{ readonly brand: unique symbol }
>()("DurableObjectDeletionRefused", {
	deleted: Schema.Array(Schema.String),
	message: Schema.String,
}) {}

export class MissingStackStateError extends Schema.TaggedError<
	MissingStackStateError,
	{ readonly brand: unique symbol }
>()("MissingStackStateError", {
	message: Schema.String,
}) {}

const BindingEnvelope = Schema.Struct({
	data: Schema.Struct({
		bindings: Schema.optional(Schema.Array(Schema.Unknown)),
		retiringClasses: Schema.optional(Schema.Array(Schema.Unknown)),
	}),
})

const DurableObjectBinding = Schema.Struct({
	type: Schema.Literal("durable_object_namespace"),
	className: Schema.String,
	scriptName: Schema.optional(Schema.String),
	renamedFrom: Schema.optional(Schema.String),
})

const RetiringClass = Schema.Struct({
	className: Schema.String,
	group: Schema.String,
	binding: Schema.String,
})

const WorkerAttr = Schema.Struct({
	workerName: Schema.optional(Schema.String),
	durableObjectNamespaces: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})

const isBindingEnvelope = Schema.is(BindingEnvelope)
const isDurableObjectBinding = Schema.is(DurableObjectBinding)
const isRetiringClass = Schema.is(RetiringClass)
const isWorkerAttr = Schema.is(WorkerAttr)

const durableObjectBindings = (bindings: ReadonlyArray<unknown> | undefined) =>
	(bindings ?? []).flatMap((binding) =>
		isBindingEnvelope(binding) ? (binding.data.bindings ?? []).filter(isDurableObjectBinding) : [],
	)

const migratedByProvider = (bindings: ReadonlyArray<unknown> | undefined) =>
	(bindings ?? []).flatMap((binding) =>
		isBindingEnvelope(binding)
			? (binding.data.retiringClasses ?? [])
					.filter(isRetiringClass)
					.map(({ className }) => className)
			: [],
	)

interface WorkerVersion {
	readonly bindings?: ReadonlyArray<unknown>
	readonly attr?: unknown
}

const workerAttr = (version: WorkerVersion) => (isWorkerAttr(version.attr) ? version.attr : {})

/**
 * The classes a Worker's state row may host on Cloudflare. A deploy that stopped part way
 * leaves the row with the bindings it was applying and the attributes from before, and either
 * may be live, so both versions count. Completed rows can still declare classes the provider
 * omitted from the upload. Use their confirmed namespaces when available.
 */
const hostedBy = (
	row: WorkerVersion & { readonly status: string; readonly old?: WorkerVersion },
) => {
	const versions = [row, row.old].filter((version) => version !== undefined)
	const names = new Set(versions.flatMap((version) => workerAttr(version).workerName ?? []))
	const hosted = new Set<string>()
	const elsewhere = new Set<string>()
	for (const version of versions) {
		const namespaces = workerAttr(version).durableObjectNamespaces
		const inProgress = version === row && row.status !== "created" && row.status !== "updated"
		for (const binding of durableObjectBindings(version.bindings)) {
			if (binding.scriptName !== undefined && !names.has(binding.scriptName)) {
				elsewhere.add(binding.className)
			} else if (
				namespaces === undefined ||
				inProgress ||
				Object.hasOwn(namespaces, binding.className)
			) {
				hosted.add(binding.className)
			}
		}
	}
	for (const className of versions.flatMap((version) =>
		Object.keys(workerAttr(version).durableObjectNamespaces ?? {}),
	)) {
		if (!elsewhere.has(className) || hosted.has(className)) {
			hosted.add(className)
		}
	}
	return { names, hosted }
}

export interface KeepDurableObjectsOptions {
	readonly retiredRegistry?: string
}

/**
 * Fails the deploy when a Durable Object class that a Worker in the stage's state may host would
 * not be hosted after it. Alchemy deletes such a class, and its data, in the Worker's update.
 * Every Worker row in the stage is checked against the planned Worker that will update it: the
 * one that claims the row with `renamedFrom`, otherwise the one with its id. A row no planned
 * Worker updates keeps nothing. A class renamed with `renamedFrom` keeps its objects. A class
 * in `retiringClasses` goes through the provider migration, which must empty it before removal.
 * A class listed in `retired` may be deleted with its data.
 */
export const keepDurableObjects = (
	retired: Readonly<Record<string, string>>,
	options?: KeepDurableObjectsOptions,
): Effect.Effect<void, never, Alchemy.Stack> =>
	Effect.gen(function* () {
		const stack = yield* Alchemy.Stack
		const store = yield* Effect.serviceOption(State)
		if (Option.isNone(store)) {
			return yield* Effect.die(
				new MissingStackStateError({
					message: "keepDurableObjects runs inside a stack, with its state.",
				}),
			)
		}
		const state = yield* store.value
		const planned = Object.values(stack.resources).filter((resource) => Workers.isWorker(resource))
		const updaterOf = (fqn: string) =>
			planned.find((worker) => worker.FormerFqns?.includes(fqn)) ??
			planned.find(
				(worker) =>
					worker.FQN === fqn &&
					!planned.some((other) => other !== worker && other.FormerFqns?.includes(fqn)),
			)
		const deleted: Array<string> = []
		for (const fqn of yield* state.list({ stack: stack.name, stage: stack.stage })) {
			const row = yield* state.get({ stack: stack.name, stage: stack.stage, fqn })
			if (
				row === undefined ||
				isActionState(row) ||
				!Workers.isWorker({ Type: row.resourceType })
			) {
				continue
			}
			const { names, hosted } = hostedBy(row)
			const updater = updaterOf(fqn)
			const bindings = updater === undefined ? undefined : stack.bindings[updater.FQN]
			const kept = new Set([
				...migratedByProvider(bindings),
				...durableObjectBindings(bindings)
					.filter((binding) => binding.scriptName === undefined || names.has(binding.scriptName))
					.flatMap(({ className, renamedFrom }) =>
						renamedFrom !== undefined && !hosted.has(className)
							? [className, renamedFrom]
							: [className],
					),
			])
			for (const className of hosted) {
				const id = `${fqn}/${className}`
				if (!kept.has(className) && !(id in retired)) {
					deleted.push(id)
				}
			}
		}
		if (deleted.length > 0) {
			const registry =
				options?.retiredRegistry ?? "RETIRED_DURABLE_OBJECTS in apps/api/src/Protection.ts"
			return yield* Effect.die(
				new DurableObjectDeletionRefused({
					deleted,
					message:
						`Deploy refused: it would delete these Durable Object classes and every object in them:\n${deleted
							.map((id) => `  - ${id}`)
							.join("\n")}\n` +
						"Keep each class: rename it with `renamedFrom`, or move it with `transferredFrom` on the new Worker and a binding to it here. " +
						`To delete it on purpose, list it in ${registry} with the reason.`,
				}),
			)
		}
	}).pipe(Effect.orDie)
