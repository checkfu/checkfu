import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import { ApiWorker } from "../../src/Api.ts"
import { apiWorkerImplementation, apiWorkerProps } from "../../src/ApiWorker.ts"
import {
	compileMcpEventProfileYaml,
	makeMcpEventProfileLookup,
	McpEventProfiles,
} from "../../src/Incoming/McpEventProfile.ts"
import {
	ChannelNetwork,
	DiscordNetwork,
	INBOUND_REGISTRATION_ORIGIN_ENV,
} from "../../src/Incoming/Inbound.ts"

const inboundFixtureOrigin = "https://inbound-registration.example.com"

const fixtureMcpEventProfiles = makeMcpEventProfileLookup([
	compileMcpEventProfileYaml(`
format: 1
id: fixture-mcp-events
name: Fixture MCP Events
reference:
  domain: mcp.example.com
  categories:
    - email
  sources:
    mcp:
      read: "2026-12-11"
      from:
        - https://docs.mcp.example.com/events
  credentials:
    token:
      type: secret
      label: Token
      fields:
        - id: token
          label: Token
          secret: true
  surfaces:
    mcp:
      url: https://mcp.example.com/mcp
      accepts:
        - credential: token
          send:
            header: Authorization
            value: "Bearer {token}"
      events:
        delivery: webhook
        capability_advertisement: true
        signing: standard_webhooks
        challenge: signed_body
        subscription_header: x-mcp-subscription-id
        replay: unsupported
        lease:
          renewable: true
          default_ttl_seconds: 3600
          max_ttl_seconds: 86400
        reconciliation:
          matching_tuple_resubscribe: true
          source: https://docs.mcp.example.com/events#idempotency
        arguments:
          max_bytes: 4096
          max_depth: 4
          max_nodes: 64
          editor_hints:
            - name: first.changed
              arguments:
                inbox:
                  type: string
            - name: second.changed
`),
	compileMcpEventProfileYaml(`
format: 1
id: fixture-mcp-events-uncertain
name: Fixture MCP Events (Uncertain Only)
reference:
  domain: mcp.example.com
  categories:
    - email
  sources:
    mcp:
      read: "2026-12-11"
      from:
        - https://docs.mcp.example.com/events
  credentials:
    token:
      type: secret
      label: Token
      fields:
        - id: token
          label: Token
          secret: true
  surfaces:
    mcp:
      url: https://mcp.example.com/mcp-uncertain
      accepts:
        - credential: token
          send:
            header: Authorization
            value: "Bearer {token}"
      events:
        delivery: webhook
        capability_advertisement: true
        signing: standard_webhooks
        challenge: signed_body
        subscription_header: x-mcp-subscription-id
        replay: unsupported
        lease:
          renewable: true
        reconciliation:
          matching_tuple_resubscribe: false
`),
])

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
		const channelNetwork: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const headers = new Headers(request.headers)
			headers.set("x-fixture-provider-url", request.url)
			const response = await fetch(discord, {
				method: request.method,
				headers,
				...(request.body === null ? {} : { body: await request.arrayBuffer() }),
				redirect: request.redirect,
				signal: request.signal,
			})
			return new Response(response.body, response)
		}
		const implementation = yield* apiWorkerImplementation.pipe(
			Effect.provideService(DiscordNetwork, network),
			Effect.provideService(ChannelNetwork, channelNetwork),
			Effect.provideService(McpEventProfiles, fixtureMcpEventProfiles),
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
