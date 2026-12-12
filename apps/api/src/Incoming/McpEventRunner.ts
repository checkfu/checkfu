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

const RECONCILIATION_DELAY_MS = 30_000
const MAX_RENEWAL_LEAD_MS = 60 * 60 * 1000
const MAX_MCP_EVENT_RECONCILIATIONS = 3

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

export const McpEventRunner = Context.Reference<McpEventRunnerService>(
	"@checkfu/api/Incoming/McpEventRunner",
	{
		defaultValue: () => ({
			onConfigured: () => Effect.void,
			onRevoked: () => Effect.void,
			recoverSubscription: () => Effect.void,
			cancelSubscription: () => Effect.void,
		}),
	},
)

export const makeMcpEventRunner = Effect.gen(function* () {
	const tenants = yield* TenantClient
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
			yield* tenant.settleMcpEventCleanup({
				id: subscriptionId,
				remote_id: remoteId,
				removed,
			})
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
			const nowMs = yield* Clock.currentTimeMillis
			if (sub.settle_by > nowMs) {
				yield* scheduleDelayed(
					subscriptionId,
					sub.settle_by - nowMs,
					Effect.gen(function* () {
						const expired = yield* tenant.expireMcpEventLease({ id: subscriptionId, attempt })
						if (expired.outcome === "revoked_elapsed") {
							yield* runCleanup(workspaceId, subscriptionId)
						} else if (
							expired.outcome === "uncertain" &&
							expired.subscription?.configuration?.reconcile_by_subscribe === true &&
							expired.subscription.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS
						) {
							yield* scheduleDelayed(
								subscriptionId,
								RECONCILIATION_DELAY_MS,
								runLeaseAttempt(workspaceId, subscriptionId, expired.subscription.attempt),
							)
						}
					}),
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
				const expires = settled.subscription.lease.refresh_before
				const lead = Math.max(
					1,
					Math.min(MAX_RENEWAL_LEAD_MS, Math.floor((expires - afterNow) / 4)),
				)
				const due = Math.max(afterNow, expires - lead)
				const nextAttempt = settled.subscription.attempt
				yield* scheduleDelayed(
					subscriptionId,
					Math.max(0, due - afterNow),
					runLeaseAttempt(workspaceId, subscriptionId, nextAttempt),
				)
			} else if (
				settled.outcome === "uncertain" &&
				settled.subscription.configuration?.reconcile_by_subscribe === true &&
				settled.subscription.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS
			) {
				const nextAttempt = settled.subscription.attempt
				yield* scheduleDelayed(
					subscriptionId,
					RECONCILIATION_DELAY_MS,
					runLeaseAttempt(workspaceId, subscriptionId, nextAttempt),
				)
			} else if (settled.outcome === "revoked_located") {
				yield* runCleanup(workspaceId, subscriptionId)
			}
		})

	const recoverSubscription = (workspaceId: string, subscriptionId: string): Effect.Effect<void> =>
		Effect.gen(function* () {
			const existing = timers.get(subscriptionId)
			if (existing !== undefined && existing.size > 0) {
				return
			}
			const tenant = tenants.forTenant(workspaceId)
			const binding = yield* tenant.getMcpEventSubscription(subscriptionId)
			if (binding === null || binding.status === "erased" || binding.configuration === null) {
				return
			}
			const nowMs = yield* Clock.currentTimeMillis
			if (binding.status === "ready") {
				yield* scheduleDelayed(
					subscriptionId,
					0,
					runLeaseAttempt(workspaceId, subscriptionId, binding.attempt),
				)
				return
			}
			if (binding.status === "requesting" && nowMs >= binding.settle_by) {
				const expired = yield* tenant.expireMcpEventLease({
					id: subscriptionId,
					attempt: binding.attempt,
				})
				if (expired.outcome === "revoked_elapsed") {
					yield* runCleanup(workspaceId, subscriptionId)
				} else if (
					expired.outcome === "uncertain" &&
					expired.subscription?.configuration?.reconcile_by_subscribe === true &&
					expired.subscription.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS
				) {
					yield* scheduleDelayed(
						subscriptionId,
						0,
						runLeaseAttempt(workspaceId, subscriptionId, expired.subscription.attempt),
					)
				}
				return
			}
			if (
				binding.status === "uncertain" &&
				binding.configuration.reconcile_by_subscribe &&
				binding.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS
			) {
				yield* scheduleDelayed(
					subscriptionId,
					0,
					runLeaseAttempt(workspaceId, subscriptionId, binding.attempt),
				)
				return
			}
			if (
				binding.status === "revoked" &&
				binding.cleanup === "unclaimed" &&
				binding.lease !== null
			) {
				yield* scheduleDelayed(subscriptionId, 0, runCleanup(workspaceId, subscriptionId))
			}
		})

	return {
		onConfigured: (workspaceId, subscriptionId) =>
			scheduleDelayed(subscriptionId, 0, runLeaseAttempt(workspaceId, subscriptionId, 0)),
		onRevoked: (workspaceId, subscriptionId) =>
			scheduleDelayed(subscriptionId, 0, runCleanup(workspaceId, subscriptionId)),
		recoverSubscription,
		cancelSubscription,
	} satisfies McpEventRunnerService
})

export const McpEventRunnerLive = Layer.effect(McpEventRunner, makeMcpEventRunner)
