import { RequestId, statusOf } from "@checkfu/sdk/Api"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { AuditStore } from "../Audit/AuditStore.ts"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import { SessionVersionMover } from "../Session/SessionVersionMover.ts"
import type { SessionVersionMoveOutcome } from "../Session/SessionVersionMover.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { toApiError } from "./HttpHelpers.ts"
import { makeSessionConfiguration } from "./SessionConfiguration.ts"

/** The move `agent_version` makes on a session, with its refusals as values. */
export const SessionVersionMoverLive = Layer.effect(
	SessionVersionMover,
	Effect.gen(function* () {
		const auditStore = yield* AuditStore
		const tenants = yield* TenantClient
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const providerCredentials = yield* ProviderCredentialRegistry
		const { moveToVersion } = yield* makeSessionConfiguration
		return {
			move: (session, version) => {
				const requestId = `move_${session.id}_${version}`
				return moveToVersion(session, version, {}, { patch: {}, context: {} }).pipe(
					Effect.map(({ type }): SessionVersionMoveOutcome => ({ type })),
					Effect.catch((error) =>
						Effect.gen(function* () {
							const mapped = toApiError(error, RequestId.make(requestId))
							if (statusOf(mapped) < 500) {
								return { type: "refused" as const, message: mapped.error.message }
							}
							yield* Effect.logWarning("A session could not be moved now", error)
							return { type: "unavailable" as const }
						}),
					),
					Effect.provideService(AuditStore, auditStore),
					Effect.provideService(TenantClient, tenants),
					Effect.provideService(Digest.Digest, digest),
					Effect.provideService(SecureRandom.SecureRandom, random),
					Effect.provideService(ProviderCredentialRegistry, providerCredentials),
					Effect.annotateLogs("request_id", requestId),
				)
			},
		}
	}),
)
