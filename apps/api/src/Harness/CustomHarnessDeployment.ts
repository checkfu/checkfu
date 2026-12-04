import {
	isCustomHarnessToken,
	parseCustomHarnessEndpoint,
} from "@checkfu/cloudflare-harnesses/custom-harness/endpoint"
import { AlchemyContext } from "alchemy/AlchemyContext"
import { Stage } from "alchemy/Stage"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"

const URL_ENV = "CHECKFU_CUSTOM_HARNESS_URL"
const TOKEN_ENV = "CHECKFU_CUSTOM_HARNESS_TOKEN"
const ENABLED_ENV = "CHECKFU_CUSTOM_HARNESS_ENABLED"
const LOOPBACK_ENV = "CHECKFU_CUSTOM_HARNESS_LOCAL"

const string = (name: string) => Config.String(name).pipe(Config.withDefault(""))

const readRegistration = (allowLoopback: boolean) =>
	Effect.gen(function* () {
		const endpoint = (yield* string(URL_ENV)).trim()
		const token = yield* Config.Redacted(TOKEN_ENV).pipe(Config.withDefault(Redacted.make("")))
		const credential = Redacted.value(token)
		if (endpoint === "" && credential === "") {
			return null
		}
		if (!isCustomHarnessToken(credential)) {
			return yield* Effect.die(
				new Error(
					`${TOKEN_ENV} must contain 16 to 256 letters, digits, or URL-safe token characters.`,
				),
			)
		}
		const url = parseCustomHarnessEndpoint(endpoint, { allowLoopbackHttp: allowLoopback })
		if (url === null) {
			return yield* Effect.die(
				new Error(`${URL_ENV} must be an HTTPS endpoint without credentials, query, or fragment.`),
			)
		}
		return { endpoint: url, token }
	}).pipe(Effect.orDie)

const plannedRegistration = Effect.gen(function* () {
	const alchemy = yield* Effect.serviceOption(AlchemyContext)
	if (Option.isNone(alchemy)) {
		return null
	}
	const stage = yield* Effect.serviceOption(Stage)
	const allowLoopback = alchemy.value.dev && !Option.contains(stage, "production")
	const registration = yield* readRegistration(allowLoopback)
	return registration === null ? null : { ...registration, allowLoopback }
})

export const apiCustomHarnessEnv = Effect.map(plannedRegistration, (registration) =>
	registration === null ? {} : { [ENABLED_ENV]: "1" },
)

export const alternateCustomHarnessEnv = Effect.map(plannedRegistration, (registration) =>
	registration === null
		? {}
		: {
				[URL_ENV]: registration.endpoint,
				[TOKEN_ENV]: registration.token,
				...(registration.allowLoopback ? { [LOOPBACK_ENV]: "1" } : {}),
			},
)

export const customHarnessEnabled = Effect.map(string(ENABLED_ENV), (value) => value === "1").pipe(
	Effect.orDie,
)

export const customHarnessRegistration = Effect.gen(function* () {
	const stage = yield* string("ALCHEMY_STAGE")
	const local = yield* string(LOOPBACK_ENV)
	return yield* readRegistration(stage !== "production" && local === "1")
}).pipe(Effect.orDie)
