import { Environment } from "@checkfu/domain/Environment/Environment.aggregate"
import type { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Base64Url from "effect/encoding/Base64Url"

const RUNNER_KEY_PREFIX = "ckr_"

const utf8 = new TextEncoder()

export const newRunnerKey = (random: SecureRandom.SecureRandom["Service"]) =>
	Effect.map(random.randomBytes(32), (bytes) => `${RUNNER_KEY_PREFIX}${Base64Url.encode(bytes)}`)

export const runnerKeyDigest = (digest: Digest.Digest["Service"], key: string) =>
	digest.digestHex(Digest.sha256, utf8.encode(key))

export const RunnerKeyVerifier = Effect.gen(function* () {
	const environments = yield* Environment
	const digest = yield* Digest.Digest
	return (environmentId: EnvironmentId, presented: string): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			if (!presented.startsWith(RUNNER_KEY_PREFIX)) {
				return false
			}
			const state = yield* Effect.orDie(environments.get(environmentId))
			if (
				state.runner_key_digest === "" ||
				state.config?.type !== "self_hosted" ||
				(state.status !== "active" && state.status !== "archived")
			) {
				return false
			}
			const held = utf8.encode(state.runner_key_digest)
			const offered = utf8.encode(yield* runnerKeyDigest(digest, presented))
			return Mac.timingSafeEqual(held, offered)
		})
})
