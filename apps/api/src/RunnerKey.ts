import type { EnvironmentId } from "@checkfu/domain/Environment"
import { EnvironmentConfig } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { TenantClient } from "./Tenant/TenantClient.ts"
import type { TenantEnvironmentRecord } from "./Tenant/TenantResourceStore.ts"

const RUNNER_KEY_PREFIX = "ckr_"

const utf8 = new TextEncoder()
const decodeEnvironmentConfig = Schema.decodeUnknownOption(Schema.fromJsonString(EnvironmentConfig))

export const newRunnerKey = (random: SecureRandom.SecureRandom["Service"]) =>
	Effect.map(random.randomBytes(32), (bytes) => `${RUNNER_KEY_PREFIX}${Base64Url.encode(bytes)}`)

export const runnerKeyDigest = (digest: Digest.Digest["Service"], key: string) =>
	digest.digestHex(Digest.sha256, utf8.encode(key))

/** Whether a runner can connect to the environment, now or with a new key. An archived one gets no new key. */
export const takesRunner = (
	environment: Pick<TenantEnvironmentRecord, "status" | "runner_key_digest"> | null,
): boolean =>
	environment?.status === "active" ||
	(environment?.status === "archived" && environment.runner_key_digest !== "")

export const RunnerKeyVerifier = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const digest = yield* Digest.Digest
	return (environmentId: EnvironmentId, presented: string): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			if (!presented.startsWith(RUNNER_KEY_PREFIX)) {
				return false
			}
			const state = yield* tenants.getEnvironmentById(environmentId)
			if (
				state === null ||
				state.runner_key_digest === "" ||
				(state.status !== "active" && state.status !== "archived")
			) {
				return false
			}
			const config = Option.getOrNull(decodeEnvironmentConfig(state.config_json))
			if (config === null || config.type !== "self_hosted") {
				return false
			}
			const held = utf8.encode(state.runner_key_digest)
			const offered = utf8.encode(yield* runnerKeyDigest(digest, presented))
			return Mac.timingSafeEqual(held, offered)
		})
})
