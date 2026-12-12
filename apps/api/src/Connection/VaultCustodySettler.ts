import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import { forkBackground } from "../CloudflareWaitUntil.ts"
import type { TenantStub } from "../Tenant/TenantClient.ts"
import { ConnectionExecutor } from "./CredentialCustody.ts"

export interface VaultCustodySettlerService {
	/**
	 * Attempts to erase one credential's secret in ConnectionDO immediately; on transient
	 * unavailability, schedules background retries until erasure is confirmed.
	 */
	readonly settleErase: (
		tenant: TenantStub,
		vaultId: string,
		credentialId: string,
	) => Effect.Effect<boolean>
	/**
	 * Attempts to seal an ended vault's ConnectionDO immediately; on transient unavailability,
	 * schedules background retries until the seal is confirmed.
	 */
	readonly settleSeal: (tenant: TenantStub, vaultId: string) => Effect.Effect<boolean>
}

export class VaultCustodySettler extends Context.Service<
	VaultCustodySettler,
	VaultCustodySettlerService
>()("@checkfu/api/Connection/VaultCustodySettler") {}

const DEFAULT_RETRY_SCHEDULE = Schedule.spaced("15 millis")

export const makeVaultCustodySettler = (options?: {
	readonly stalled?: boolean
	readonly retry?: Schedule.Schedule<unknown, unknown>
}) =>
	Effect.gen(function* () {
		const connections = yield* ConnectionExecutor
		const scope = yield* Effect.scope
		const active = new Map<string, Fiber.Fiber<void, never>>()
		const retrySchedule = options?.retry ?? DEFAULT_RETRY_SCHEDULE

		const runOnceErase = (tenant: TenantStub, vaultId: string, credentialId: string) =>
			Effect.gen(function* () {
				const current = yield* tenant.getCredential(credentialId)
				if (current === null || current.custody === "erased") {
					return true
				}
				const erased = yield* connections.erase(vaultId, credentialId).pipe(
					Effect.as(true),
					Effect.catchTag("ConnectionCallFailed", (error) =>
						Effect.as(
							Effect.logError("Credential secret not erased", credentialId, error.cause),
							false,
						),
					),
					Effect.catchDefect((defect) =>
						Effect.as(
							Effect.logWarning("Credential secret erasure failed", credentialId, defect),
							false,
						),
					),
				)
				if (!erased) {
					return false
				}
				yield* Effect.logInfo("Credential secret erased", credentialId)
				yield* tenant.confirmCredentialErased({ vault_id: vaultId, credential_id: credentialId })
				return true
			})

		const runOnceSeal = (tenant: TenantStub, vaultId: string) =>
			Effect.gen(function* () {
				const current = yield* tenant.getVault(vaultId)
				if (current === null || current.sealed) {
					return true
				}
				const sealed = yield* connections.seal(vaultId).pipe(
					Effect.as(true),
					Effect.catchTag("ConnectionCallFailed", (error) =>
						Effect.as(Effect.logError("Vault secrets not erased", vaultId, error.cause), false),
					),
					Effect.catchDefect((defect) =>
						Effect.as(Effect.logWarning("Vault seal failed", vaultId, defect), false),
					),
				)
				if (!sealed) {
					return false
				}
				yield* Effect.logInfo("Vault secrets erased", vaultId)
				yield* tenant.confirmVaultSealed(vaultId)
				return true
			})

		const scheduleBackground = (key: string, attempt: Effect.Effect<boolean>) =>
			Effect.gen(function* () {
				if (options?.stalled === true || active.has(key)) {
					return
				}
				const loop = attempt.pipe(
					Effect.repeat({
						schedule: retrySchedule,
						until: (done) => done,
					}),
					Effect.asVoid,
					Effect.ensuring(
						Effect.sync(() => {
							active.delete(key)
						}),
					),
				)
				const fiber = yield* forkBackground(loop, scope)
				active.set(key, fiber)
			})

		return {
			settleErase: (tenant, vaultId, credentialId) =>
				Effect.gen(function* () {
					const done = yield* runOnceErase(tenant, vaultId, credentialId)
					if (!done) {
						yield* scheduleBackground(
							`erase:${vaultId}:${credentialId}`,
							runOnceErase(tenant, vaultId, credentialId),
						)
					}
					return done
				}),
			settleSeal: (tenant, vaultId) =>
				Effect.gen(function* () {
					const done = yield* runOnceSeal(tenant, vaultId)
					if (!done) {
						yield* scheduleBackground(`seal:${vaultId}`, runOnceSeal(tenant, vaultId))
					}
					return done
				}),
		} satisfies VaultCustodySettlerService
	})

export const VaultCustodySettlerLive = Layer.effect(
	VaultCustodySettler,
	makeVaultCustodySettler({
		retry: Schedule.max([Schedule.exponential("200 millis"), Schedule.recurs(12)]),
	}),
)
