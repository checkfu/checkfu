import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	CLOUDFLARE_ACCOUNT_ID_ENV,
	CLOUDFLARE_AI_API_KEY_ENV,
	CLOUDFLARE_GATEWAY_ID_ENV,
} from "@checkfu/harnesses/providers"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import { SYSTEM_ONE_ATTEMPT_TIMEOUT_MS } from "../Connection/ProviderCredentialRegistry.ts"
import { optionalSecret } from "../Secrets.ts"
import type { CloudflareDecisionInput } from "./CloudflareDecisionGateway.ts"

const optionalString = (name: string) =>
	Config.option(Config.String(name)).pipe(
		Config.map(Option.filter((value) => value.trim().length > 0)),
		Config.map(Option.getOrNull),
	)

const settings = Effect.gen(function* () {
	const gateway = yield* optionalString(CLOUDFLARE_GATEWAY_ID_ENV)
	const account = yield* optionalString(CLOUDFLARE_ACCOUNT_ID_ENV)
	const key = yield* optionalSecret(CLOUDFLARE_AI_API_KEY_ENV)
	return { gateway, account, key }
}).pipe(Effect.orDie)

interface CloudflareDecisionBinding {
	run(
		model: string,
		input: CloudflareDecisionInput,
		options: { readonly gateway: { readonly id: string } },
	): Promise<Schema.Json>
}

const isDecisionBinding = (value: unknown): value is CloudflareDecisionBinding =>
	typeof value === "object" && value !== null && "run" in value && typeof value.run === "function"

const decisionBinding = (env: unknown): CloudflareDecisionBinding | null =>
	typeof env === "object" && env !== null && "AI" in env && isDecisionBinding(env.AI)
		? env.AI
		: null

const cloudflareDecisionTransport = Effect.gen(function* () {
	const { gateway, account, key } = yield* settings
	if (gateway === null) {
		return null
	}
	if (key !== null) {
		return account !== null && /^[a-f0-9]{32}$/iu.test(account)
			? {
					_tag: "Http" as const,
					key,
					gateway,
					url: `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run`,
				}
			: null
	}
	const env = yield* Effect.serviceOption(Cloudflare.Workers.WorkerEnvironment)
	const binding = decisionBinding(Option.getOrUndefined(env))
	return binding === null ? null : { _tag: "Binding" as const, binding, gateway }
})

export const makeCloudflareDecisionGateway = (network: typeof fetch) =>
	Effect.gen(function* () {
		const transport = yield* cloudflareDecisionTransport
		return {
			available: Effect.succeed(transport !== null),
			dispatch: (model: string, input: CloudflareDecisionInput) => {
				if (transport === null) {
					return Effect.succeed(null)
				}
				const selector = /^@cf\/cloudflare\/(clef(?:-flash|-omni)?)$/u.exec(model)?.[1]
				const payload = selector === undefined ? input : { ...input, model: selector }
				return Effect.tryPromise({
					try: async (signal) => {
						if (transport._tag === "Binding") {
							const result = await transport.binding.run(model, payload, {
								gateway: { id: transport.gateway },
							})
							return { status: 200, text: JSON.stringify(result) }
						}
						const response = await network(transport.url, {
							method: "POST",
							redirect: "manual",
							headers: {
								authorization: `Bearer ${Redacted.value(transport.key)}`,
								"content-type": "application/json",
								"cf-aig-gateway-id": transport.gateway,
							},
							body: JSON.stringify({ model, input: payload }),
							signal,
						})
						if (response.status !== 200) {
							await response.body?.cancel().catch(() => undefined)
							return { status: response.status, text: "" }
						}
						return { status: 200, text: await response.text() }
					},
					catch: () => "network" as const,
				}).pipe(
					Effect.timeout(`${SYSTEM_ONE_ATTEMPT_TIMEOUT_MS} millis`),
					Effect.orElseSucceed(() => ({ status: 503, text: "" })),
				)
			},
		}
	})
