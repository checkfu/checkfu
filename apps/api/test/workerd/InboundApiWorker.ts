import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import { ApiWorker } from "../../src/Api.ts"
import { apiWorkerImplementation, apiWorkerProps } from "../../src/ApiWorker.ts"
import { McpEventManagedAddress } from "../../src/Incoming/McpEventIngress.ts"
import { DiscordNetwork, INBOUND_REGISTRATION_ORIGIN_ENV } from "../../src/Incoming/Inbound.ts"

const inboundFixtureOrigin = "https://inbound-registration.example.com"

export default ApiWorker.make(
	Effect.gen(function* () {
		const props = yield* apiWorkerProps
		const discord = yield* Config.String("OAUTH_PROVIDER_URL")
		return {
			...props,
			main: import.meta.url,
			env: {
				...props.env,
				OAUTH_PROVIDER_URL: discord,
				[INBOUND_REGISTRATION_ORIGIN_ENV]: inboundFixtureOrigin,
			},
		}
	}),
	Effect.gen(function* () {
		const discord = yield* Config.String("OAUTH_PROVIDER_URL")
		const network: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const upstream = new URL(request.url)
			if (upstream.origin !== "https://discord.com") {
				throw new Error("Unexpected Discord origin")
			}
			return fetch(new URL(upstream.pathname, discord), {
				method: request.method,
				headers: request.headers,
				body: await request.arrayBuffer(),
				redirect: request.redirect,
				signal: request.signal,
			})
		}
		const implementation = yield* apiWorkerImplementation.pipe(
			Effect.provideService(DiscordNetwork, network),
			Effect.provideService(
				McpEventManagedAddress,
				(address) => address === "https://mcp.example.com/mcp",
			),
		)
		return ApiWorker.of({
			...implementation,
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const original = URL.parse(request.originalUrl)
				if (
					original === null ||
					!/^\/v1\/incoming\/inc_[a-f0-9]{24}\/(?:delivery|lifecycle)\//u.test(original.pathname)
				) {
					return yield* implementation.fetch
				}
				// Local Workerd uses loopback HTTP. Emulate the TLS ingress that produced the configured callback URL.
				const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie)
				const publicUrl = new URL(original.pathname + original.search, inboundFixtureOrigin)
				return yield* implementation.fetch.pipe(
					Effect.provideService(
						HttpServerRequest.HttpServerRequest,
						HttpServerRequest.fromWeb(new Request(publicUrl, web)),
					),
				)
			}),
		})
	}),
)
