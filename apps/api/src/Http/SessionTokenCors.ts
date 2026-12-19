import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as HttpApi from "effect/http-api/HttpApi"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { CheckfuApi, REQUEST_ID_HEADER, SessionTokenAccess } from "./Api.ts"

interface TokenRoute {
	readonly method: string
	readonly segments: ReadonlyArray<string>
}

const matches = (segments: ReadonlyArray<string>, path: string) => {
	const parts = path.split("/")
	return (
		parts.length === segments.length &&
		segments.every((segment, at) =>
			segment.startsWith(":") ? parts[at] !== "" : parts[at] === segment,
		)
	)
}

/** The routes a session token may call, read from the API's own SessionTokenAccess annotations. */
const tokenRoutes: ReadonlyArray<TokenRoute> = (() => {
	const routes: Array<TokenRoute> = []
	HttpApi.reflect(CheckfuApi, {
		onGroup: () => undefined,
		onEndpoint: ({ endpoint }) => {
			if (Context.getOption(endpoint.annotations, SessionTokenAccess)._tag === "Some") {
				routes.push({ method: endpoint.method, segments: endpoint.path.split("/") })
			}
		},
	})
	return routes
})()

/** The methods a session token may call at a path; none outside the session token routes. */
export const sessionTokenMethods = (path: string): ReadonlyArray<string> => [
	...new Set(
		tokenRoutes.flatMap(({ method, segments }) => (matches(segments, path) ? [method] : [])),
	),
]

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
