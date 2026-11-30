import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import { CheckfuApi } from "./Api.ts"
import { reject } from "./HttpHelpers.ts"

const registry = Effect.gen(function* () {
	const service = yield* ProviderCredentialRegistry
	if (service === null) {
		return yield* reject(503, "The provider credential registry is unavailable.")
	}
	return service
})

export const ProviderCredentialsLive = HttpApiBuilder.group(
	CheckfuApi,
	"provider_credentials",
	(handlers) =>
		handlers
			.handle("list", () =>
				Effect.gen(function* () {
					const services = yield* registry
					return { data: yield* services.listProviderCredentials() }
				}),
			)
			.handle("create", ({ params, payload }) =>
				Effect.gen(function* () {
					const services = yield* registry
					const credential = yield* services.createProviderCredential(
						params.credential_id,
						payload.provider,
						payload.display_name,
						Redacted.value(payload.key),
					)
					if (credential === null) {
						return yield* reject(409, "This provider credential ID has already been used.")
					}
					return credential
				}),
			)
			.handle("revoke", ({ params }) =>
				Effect.gen(function* () {
					const services = yield* registry
					yield* services.revokeProviderCredential(params.credential_id)
				}),
			),
)
