import { AutomationId, McpEventRegistration } from "@checkfu/domain/Automation"
import type { McpEventSubscriptionConfiguration } from "@checkfu/domain/Automation"
import { CredentialId, VaultId } from "@checkfu/domain/Vault"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { forkBackground } from "../CloudflareWaitUntil.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantMcpEventConfiguration } from "../Tenant/TenantStore.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"

const RECONCILIATION_DELAY_MS = 30_000
const MAX_RENEWAL_LEAD_MS = 60 * 60 * 1000
const MAX_MCP_EVENT_RECONCILIATIONS = 3
// The durable recovery alarm trails the in-memory timer so a live isolate normally acts first.
const RECOVERY_GRACE_MS = 5000

const renewalDue = (refreshBefore: number, confirmedAt: number) =>
	refreshBefore -
	Math.max(1, Math.min(MAX_RENEWAL_LEAD_MS, Math.floor((refreshBefore - confirmedAt) / 4)))

const toDomainConfig = (cfg: TenantMcpEventConfiguration): McpEventSubscriptionConfiguration => ({
	workspace_id: WorkspaceId.make(cfg.workspace_id),
	automation_id: AutomationId.make(cfg.automation_id),
	vault_id: VaultId.make(cfg.vault_id),
	credential_id: CredentialId.make(cfg.credential_id),
	credential_revision: cfg.credential_revision,
	address: cfg.address,
	callback_url: cfg.callback_url,
	event: cfg.event,
	arguments_json: cfg.arguments_json,
	reconcile_by_subscribe: cfg.reconcile_by_subscribe,
})

export interface McpEventRunnerService {
	readonly onConfigured: (workspaceId: string, subscriptionId: string) => Effect.Effect<void>
	readonly onRevoked: (workspaceId: string, subscriptionId: string) => Effect.Effect<void>
	readonly recoverSubscription: (workspaceId: string, subscriptionId: string) => Effect.Effect<void>
	readonly cancelSubscription: (subscriptionId: string) => Effect.Effect<void>
}

interface FiberHolder {
	fiber: Fiber.Fiber<void, never> | undefined
}

export class McpEventRunner extends Context.Service<McpEventRunner, McpEventRunnerService>()(
	"@checkfu/api/Incoming/McpEventRunner",
) {}

export const makeMcpEventRunner = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const automations = yield* AutomationClient
	const remote = yield* Effect.serviceOption(McpEventRegistration)
	const runtime = yield* Effect.serviceOption(RuntimeContext)
	const inRuntime = <A, E>(
		effect: Effect.Effect<A, E, RuntimeContext>,
	): Effect.Effect<A, E, never> =>
		Option.match(runtime, {
			onNone: () => effect.pipe(Effect.provide(RuntimeContext.phantom)),
			onSome: (ctx) => effect.pipe(Effect.provideService(RuntimeContext, ctx)),
		})
	const scope = yield* Effect.scope
	const timers = new Map<string, Set<Fiber.Fiber<void, never>>>()

	const trackFiber = (subscriptionId: string, fiber: Fiber.Fiber<void, never>) => {
		let set = timers.get(subscriptionId)
		if (set === undefined) {
			set = new Set()
			timers.set(subscriptionId, set)
		}
		set.add(fiber)
	}

	const untrackFiber = (subscriptionId: string, fiber: Fiber.Fiber<void, never>) => {
		const set = timers.get(subscriptionId)
		if (set !== undefined) {
			set.delete(fiber)
			if (set.size === 0) {
				timers.delete(subscriptionId)
			}
		}
	}

	const cancelSubscription = (subscriptionId: string): Effect.Effect<void> =>
		Effect.gen(function* () {
			const set = timers.get(subscriptionId)
			if (set === undefined) {
				return
			}
			timers.delete(subscriptionId)
			for (const fiber of set) {
				yield* Fiber.interrupt(fiber).pipe(Effect.ignore)
			}
		})

	const scheduleDelayed = (
		subscriptionId: string,
		delayMs: number,
		task: Effect.Effect<void>,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const holder: FiberHolder = { fiber: undefined }
			const work = Effect.gen(function* () {
				if (delayMs > 0) {
					yield* Effect.sleep(`${delayMs} millis`)
				}
				yield* task
			}).pipe(
				Effect.catchDefect(() => Effect.void),
				Effect.ensuring(
					Effect.sync(() => {
						if (holder.fiber !== undefined) {
							untrackFiber(subscriptionId, holder.fiber)
						}
					}),
				),
			)
			const fiber = yield* forkBackground(work, scope)
			holder.fiber = fiber
			trackFiber(subscriptionId, fiber)
		})

	interface Target {
		readonly workspaceId: string
		readonly automationId: string
		readonly subscriptionId: string
	}

	const armRecovery = (target: Target, dueAtMs: number): Effect.Effect<void> =>
		automations.forAutomation(target.automationId).armMcpEventRecovery({
			workspaceId: target.workspaceId,
			subscriptionId: target.subscriptionId,
			dueAtMs: dueAtMs + RECOVERY_GRACE_MS,
		})

	// In-memory timers die with the isolate; the AutomationDO alarm resumes the work after a restart.
	const later = (target: Target, delayMs: number, task: Effect.Effect<void>): Effect.Effect<void> =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis
			yield* armRecovery(target, nowMs + Math.max(0, delayMs)).pipe(
				Effect.catchDefect((defect) =>
					Effect.logWarning("Could not arm the MCP event subscription recovery alarm.", defect),
				),
			)
			yield* scheduleDelayed(target.subscriptionId, delayMs, task)
		})

	const runCleanup = (workspaceId: string, subscriptionId: string): Effect.Effect<void> =>
		Effect.gen(function* () {
			const tenant = tenants.forTenant(workspaceId)
			const binding = yield* tenant.getMcpEventSubscription(subscriptionId)
			if (
				binding === null ||
				binding.status === "erased" ||
				binding.configuration === null ||
				binding.lease === null
			) {
				return
			}
			const configuration = binding.configuration
			const remoteId = binding.lease.remote_id
			const claimed = yield* tenant.claimMcpEventCleanup({
				id: subscriptionId,
				remote_id: remoteId,
			})
			if (!claimed.claimed) {
				return
			}
			yield* removeRemote(workspaceId, subscriptionId, configuration, remoteId)
		})

	const removeRemote = (
		workspaceId: string,
		subscriptionId: string,
		configuration: TenantMcpEventConfiguration,
		remoteId: string,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const { removed } = yield* Option.match(remote, {
				onNone: () => Effect.succeed({ removed: false }),
				onSome: (registration) =>
					inRuntime(
						registration.remove({
							subscription_id: subscriptionId,
							configuration: toDomainConfig(configuration),
							remote_id: remoteId,
						}),
					).pipe(Effect.orElseSucceed(() => ({ removed: false }))),
			})
			yield* tenants.forTenant(workspaceId).settleMcpEventCleanup({
				id: subscriptionId,
				remote_id: remoteId,
				removed,
			})
		})

	// A claim outlives the process that made it only until it expires; recovery then removes the lease again.
	const takeOverCleanup = (
		workspaceId: string,
		subscriptionId: string,
		configuration: TenantMcpEventConfiguration,
		remoteId: string,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const expired = yield* tenants
				.forTenant(workspaceId)
				.expireMcpEventCleanup({ id: subscriptionId, remote_id: remoteId })
			if (expired?.cleanup === "uncertain") {
				yield* removeRemote(workspaceId, subscriptionId, configuration, remoteId)
			}
		})

	const expireLease = (
		target: Target,
		attempt: number,
		reconcileDelayMs: number,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const { workspaceId, subscriptionId } = target
			const expired = yield* tenants
				.forTenant(workspaceId)
				.expireMcpEventLease({ id: subscriptionId, attempt })
			if (expired.outcome === "revoked_elapsed") {
				yield* runCleanup(workspaceId, subscriptionId)
			} else if (
				expired.outcome === "uncertain" &&
				expired.subscription?.configuration?.reconcile_by_subscribe === true &&
				expired.subscription.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS
			) {
				yield* later(
					target,
					reconcileDelayMs,
					runLeaseAttempt(workspaceId, subscriptionId, expired.subscription.attempt),
				)
			}
		})

	const runLeaseAttempt = (
		workspaceId: string,
		subscriptionId: string,
		expectedAttempt: number,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const tenant = tenants.forTenant(workspaceId)
			const binding = yield* tenant.getMcpEventSubscription(subscriptionId)
			if (binding === null || binding.status === "erased" || binding.configuration === null) {
				return
			}
			const claimed = yield* tenant.claimMcpEventLease({
				id: subscriptionId,
				expected_attempt: expectedAttempt,
			})
			if (!claimed.claimed || claimed.subscription === null) {
				return
			}
			const sub = claimed.subscription
			if (sub.status !== "requesting" || sub.configuration === null) {
				return
			}
			const subConfig = sub.configuration
			const attempt = sub.attempt
			const target = { workspaceId, automationId: subConfig.automation_id, subscriptionId }
			const nowMs = yield* Clock.currentTimeMillis
			if (sub.settle_by > nowMs) {
				yield* later(
					target,
					sub.settle_by - nowMs,
					expireLease(target, attempt, RECONCILIATION_DELAY_MS),
				)
			}
			const { lease } = yield* Option.match(remote, {
				onNone: () => Effect.succeed({ lease: null }),
				onSome: (registration) =>
					inRuntime(
						registration.lease({
							subscription_id: subscriptionId,
							configuration: toDomainConfig(subConfig),
							attempt,
							expected_remote_id: sub.lease?.remote_id ?? null,
						}),
					).pipe(Effect.orElseSucceed(() => ({ lease: null }))),
			})
			const settled = yield* tenant.settleMcpEventLease({
				id: subscriptionId,
				attempt,
				lease,
			})
			if (settled.subscription === null || settled.subscription.status === "erased") {
				return
			}
			const afterNow = yield* Clock.currentTimeMillis
			if (settled.outcome === "confirmed" && settled.subscription.lease !== null) {
				const due = Math.max(
					afterNow,
					renewalDue(settled.subscription.lease.refresh_before, afterNow),
				)
				const nextAttempt = settled.subscription.attempt
				yield* later(
					target,
					Math.max(0, due - afterNow),
					runLeaseAttempt(workspaceId, subscriptionId, nextAttempt),
				)
			} else if (
				settled.outcome === "uncertain" &&
				settled.subscription.configuration?.reconcile_by_subscribe === true &&
				settled.subscription.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS
			) {
				const nextAttempt = settled.subscription.attempt
				yield* later(
					target,
					RECONCILIATION_DELAY_MS,
					runLeaseAttempt(workspaceId, subscriptionId, nextAttempt),
				)
			} else if (settled.outcome === "revoked_located") {
				yield* runCleanup(workspaceId, subscriptionId)
			}
		})

	const targetOf = (workspaceId: string, subscriptionId: string) =>
		Effect.map(tenants.forTenant(workspaceId).getMcpEventSubscription(subscriptionId), (binding) =>
			binding === null || binding.status === "erased" || binding.configuration === null
				? null
				: {
						binding,
						configuration: binding.configuration,
						target: {
							workspaceId,
							automationId: binding.configuration.automation_id,
							subscriptionId,
						},
					},
		)

	const recoverSubscription = (workspaceId: string, subscriptionId: string): Effect.Effect<void> =>
		Effect.gen(function* () {
			const found = yield* targetOf(workspaceId, subscriptionId)
			if (found === null) {
				return
			}
			const { binding, configuration, target } = found
			const nowMs = yield* Clock.currentTimeMillis
			// The alarm that asks for this is done once it returns, so it fails unless the next one is armed.
			const resume = (task: Effect.Effect<void>) =>
				Effect.andThen(armRecovery(target, nowMs), scheduleDelayed(subscriptionId, 0, task))
			const existing = timers.get(subscriptionId)
			if (existing !== undefined && existing.size > 0) {
				// This isolate still holds the work; look again in case it is evicted before finishing.
				yield* armRecovery(target, nowMs + RECONCILIATION_DELAY_MS)
				return
			}
			if (binding.settle_by !== 0) {
				if (nowMs < binding.settle_by) {
					yield* armRecovery(target, binding.settle_by)
					return
				}
				yield* armRecovery(target, nowMs)
				yield* expireLease(target, binding.attempt, 0)
				return
			}
			if (binding.status === "ready") {
				yield* resume(runLeaseAttempt(workspaceId, subscriptionId, binding.attempt))
				return
			}
			if (binding.status === "active" && binding.lease !== null) {
				const due = renewalDue(binding.lease.refresh_before, binding.updated_at)
				if (nowMs < due) {
					yield* armRecovery(target, due)
					return
				}
				yield* resume(runLeaseAttempt(workspaceId, subscriptionId, binding.attempt))
				return
			}
			if (
				binding.status === "uncertain" &&
				configuration.reconcile_by_subscribe &&
				binding.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS
			) {
				yield* resume(runLeaseAttempt(workspaceId, subscriptionId, binding.attempt))
				return
			}
			if (
				binding.status === "revoked" &&
				binding.cleanup === "unclaimed" &&
				binding.lease !== null
			) {
				yield* resume(runCleanup(workspaceId, subscriptionId))
				return
			}
			if (binding.status === "revoked" && binding.cleanup === "claimed" && binding.lease !== null) {
				if (nowMs < binding.cleanup_settle_by) {
					yield* armRecovery(target, binding.cleanup_settle_by)
					return
				}
				yield* resume(
					takeOverCleanup(workspaceId, subscriptionId, configuration, binding.lease.remote_id),
				)
			}
		})

	const startNow = (
		workspaceId: string,
		subscriptionId: string,
		task: Effect.Effect<void>,
	): Effect.Effect<void> =>
		Effect.flatMap(targetOf(workspaceId, subscriptionId), (found) =>
			found === null ? Effect.void : later(found.target, 0, task),
		)

	return {
		onConfigured: (workspaceId, subscriptionId) =>
			startNow(workspaceId, subscriptionId, runLeaseAttempt(workspaceId, subscriptionId, 0)),
		onRevoked: (workspaceId, subscriptionId) =>
			startNow(workspaceId, subscriptionId, runCleanup(workspaceId, subscriptionId)),
		recoverSubscription,
		cancelSubscription,
	} satisfies McpEventRunnerService
})

export const McpEventRunnerLive = Layer.effect(McpEventRunner, makeMcpEventRunner)
