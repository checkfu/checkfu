import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	CLOUDFLARE_ACCOUNT_ID_ENV,
	CLOUDFLARE_AI_API_KEY_ENV,
	CLOUDFLARE_GATEWAY_ID_ENV,
} from "@checkfu/harnesses/providers"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Schema from "effect/Schema"
import type { SystemOneInput } from "./SystemOne.ts"
import { optionalSecret } from "../Secrets.ts"

export const CLOUDFLARE_DECISION_MESSAGE =
	"Configure a Cloudflare AI Gateway for this deployment to use its decision models."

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

export const cloudflareDecisionEnv = Effect.map(settings, ({ gateway, account, key }) => ({
	...(gateway === null ? {} : { [CLOUDFLARE_GATEWAY_ID_ENV]: gateway }),
	...(account === null || key === null ? {} : { [CLOUDFLARE_ACCOUNT_ID_ENV]: account }),
	...(key === null ? {} : { [CLOUDFLARE_AI_API_KEY_ENV]: key }),
}))

interface CloudflareDecisionBinding {
	run(
		model: string,
		input: SystemOneInput,
		options: { readonly gateway: { readonly id: string } },
	): Promise<Schema.Json>
}

const isDecisionBinding = (value: unknown): value is CloudflareDecisionBinding =>
	typeof value === "object" && value !== null && "run" in value && typeof value.run === "function"

const decisionBinding = (env: unknown): CloudflareDecisionBinding | null =>
	typeof env === "object" && env !== null && "AI" in env && isDecisionBinding(env.AI)
		? env.AI
		: null

export const cloudflareDecisionTransport = Effect.gen(function* () {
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
