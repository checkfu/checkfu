import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { REQUEST_ID_HEADER } from "./Api.ts"

const ALLOWED_HEADERS = [
	"authorization",
	"x-api-key",
	"content-type",
	"accept",
	"idempotency-key",
	"last-event-id",
	WORKSPACE_HEADER,
].join(", ")
const EXPOSED_HEADERS = [REQUEST_ID_HEADER, "retry-after", "x-should-retry"].join(", ")
const PREFLIGHT_MAX_AGE_SECONDS = 600

/**
 * A session token is a bearer a page holds, never a cookie, so any origin may send it: the answer allows
 * every origin and no credentials. Only the routes a session token can call answer a browser this way.
 */
export const sessionTokenPreflight = (methods: ReadonlyArray<string>) =>
	HttpServerResponse.empty({
		status: 204,
		headers: {
			"access-control-allow-origin": "*",
			"access-control-allow-methods": methods.join(", "),
			"access-control-allow-headers": ALLOWED_HEADERS,
			"access-control-max-age": String(PREFLIGHT_MAX_AGE_SECONDS),
		},
	})

export const withSessionTokenCors = (response: HttpServerResponse.HttpServerResponse) =>
	HttpServerResponse.setHeaders(response, {
		"access-control-allow-origin": "*",
		"access-control-expose-headers": EXPOSED_HEADERS,
	})
