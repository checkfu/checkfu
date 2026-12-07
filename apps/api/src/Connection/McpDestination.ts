import { AlchemyContext } from "alchemy/AlchemyContext"
import { Stage } from "alchemy/Stage"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import {
	WEBHOOK_LOCAL_RUNTIME_ENV,
	WEBHOOK_LOCAL_RUNTIME_VALUE,
} from "../Webhooks/WebhookEgressConfig.ts"

export const MCP_ADDRESS_REQUIRED = "The MCP server needs a public HTTPS address."

export const allowLoopbackMcp = Effect.gen(function* () {
	const local = yield* Config.option(Config.String(WEBHOOK_LOCAL_RUNTIME_ENV))
	const stage = yield* Config.option(Config.String("ALCHEMY_STAGE"))
	return (
		Option.getOrUndefined(local) === WEBHOOK_LOCAL_RUNTIME_VALUE &&
		Option.getOrUndefined(stage) !== "production"
	)
}).pipe(Effect.orDie)

export const mcpLocalRuntimeEnv = Effect.gen(function* () {
	const runtime = yield* Effect.serviceOption(AlchemyContext)
	const stage = yield* Effect.serviceOption(Stage)
	return Option.getOrUndefined(runtime)?.dev === true &&
		Option.getOrUndefined(stage) !== "production"
		? { [WEBHOOK_LOCAL_RUNTIME_ENV]: WEBHOOK_LOCAL_RUNTIME_VALUE }
		: {}
})

export const mcpAddressAllowed = (value: string, allowLoopback: boolean): boolean => {
	if (parsePublicHttpsWebhookUrl(value) !== null) {
		return true
	}
	if (!allowLoopback || value.includes("#")) {
		return false
	}
	const parsed = URL.canParse(value) ? new URL(value) : null
	return (
		parsed !== null &&
		parsed.protocol === "http:" &&
		parsed.username === "" &&
		parsed.password === "" &&
		["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
	)
}

export const makeMcpNetwork =
	(network: typeof fetch, allowLoopback: boolean): typeof fetch =>
	async (input, init) => {
		const url = typeof input === "object" && "url" in input ? input.url : String(input)
		if (!mcpAddressAllowed(url, allowLoopback)) {
			throw new Error(MCP_ADDRESS_REQUIRED)
		}
		const response = await network(input, { ...init, redirect: "manual" })
		if (response.redirected || (response.status >= 300 && response.status < 400)) {
			void response.body?.cancel().catch(() => undefined)
			throw new Error("The MCP server redirected the request.")
		}
		return response
	}
