import type * as Cloudflare from "@alchemy.run/cloudflare"
import { ProviderCredentialProvider } from "@checkfu/sdk/Schemas"
import type { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import type { Connection } from "./Connection.do.ts"
import { MODEL_PROVIDER_HEADER } from "./ProviderCredentialRegistry.ts"

const isProvider = Schema.is(ProviderCredentialProvider)

export const makeProviderCredentialClient = (
	store: () => Cloudflare.DurableObjectStub<Connection>,
) => ({
	has: async (id: ProviderCredentialId, provider: string, signal?: AbortSignal) =>
		(
			await Effect.runPromise(
				Effect.orDie(store().getProviderCredential(id)),
				signal === undefined ? undefined : { signal },
			)
		)?.provider === provider,
	fetch:
		(
			id: ProviderCredentialId,
			provider: string,
			active: () => boolean = () => true,
		): typeof fetch =>
		async (input, init) => {
			const request = new Request(input, init)
			if (!isProvider(provider) || !active() || request.signal.aborted) {
				return new Response("This turn cannot use the selected provider credential.", {
					status: 403,
				})
			}
			const headers = new Headers(request.headers)
			headers.set(CREDENTIAL_HEADER, id)
			headers.set(MODEL_PROVIDER_HEADER, provider)
			return Effect.runPromise(
				store()
					.fetch(HttpServerRequest.fromWeb(new Request(request, { headers })))
					.pipe(Effect.map(HttpServerResponse.toWeb), Effect.orDie),
				{ signal: request.signal },
			)
		},
})
