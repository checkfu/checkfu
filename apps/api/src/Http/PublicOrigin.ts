import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Option from "effect/Option"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "../Incoming/Inbound.ts"

/**
 * Where people and other services reach this deployment: its configured domain, else the origin the
 * request came in under. A Worker that calls over a binding can use any origin, so a link built
 * from the request alone may lead nowhere.
 */
export const publicOrigin = Effect.gen(function* () {
	const configured = Option.getOrUndefined(
		yield* Config.option(Config.String(INBOUND_REGISTRATION_ORIGIN_ENV)).pipe(Effect.orDie),
	)
	const domain = configured === undefined ? null : parsePublicHttpsWebhookUrl(configured)
	if (domain !== null) {
		return new URL(domain).origin
	}
	const request = yield* HttpServerRequest.HttpServerRequest
	return (URL.parse(request.originalUrl) ?? Option.getOrNull(HttpServerRequest.toURL(request)))
		?.origin
})
