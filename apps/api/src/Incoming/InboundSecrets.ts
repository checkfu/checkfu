import * as Cloudflare from "@alchemy.run/cloudflare"
import { Random } from "alchemy/Random"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"

const InboundEncryptionSecret = Random("InboundIntegrationEncryptionSecret")
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })
const scope = (id: string) => encoder.encode(`checkfu.inbound.v1:${id}`)

export class InboundSecrets extends Context.Service<
	InboundSecrets,
	{
		readonly seal: (id: string, value: string) => Effect.Effect<string>
		readonly open: (id: string, sealed: string) => Effect.Effect<string>
	}
>()("@checkfu/api/Incoming/InboundSecrets") {}

export const InboundSecretsLive = Layer.effect(
	InboundSecrets,
	Effect.gen(function* () {
		const secret = yield* (yield* InboundEncryptionSecret).text
		const runtime = yield* Cloudflare.Worker
		const key = yield* Effect.cached(
			Effect.gen(function* () {
				const root = yield* secret
				return yield* Effect.promise(async () => {
					const hash = await crypto.subtle.digest("SHA-256", encoder.encode(Redacted.value(root)))
					return crypto.subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"])
				})
			}).pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie),
		)
		return {
			seal: (id, value) =>
				Effect.flatMap(key, (encryptionKey) =>
					Effect.promise(async () => {
						const iv = crypto.getRandomValues(new Uint8Array(12))
						const result = await crypto.subtle.encrypt(
							{ name: "AES-GCM", iv, additionalData: scope(id) },
							encryptionKey,
							encoder.encode(value),
						)
						return Base64.encode(iv) + "." + Base64.encode(new Uint8Array(result))
					}),
				),
			open: (id, sealed) =>
				Effect.flatMap(key, (encryptionKey) =>
					Effect.promise(async () => {
						const [encodedIv = "", encodedData = ""] = sealed.split(".")
						const iv = Base64.decode(encodedIv)
						const data = Base64.decode(encodedData)
						if (Result.isFailure(iv) || Result.isFailure(data) || iv.success.byteLength !== 12) {
							throw new Error("Invalid incoming credential ciphertext.")
						}
						const result = await crypto.subtle.decrypt(
							{ name: "AES-GCM", iv: new Uint8Array(iv.success), additionalData: scope(id) },
							encryptionKey,
							new Uint8Array(data.success),
						)
						return decoder.decode(result)
					}),
				),
		}
	}),
)
