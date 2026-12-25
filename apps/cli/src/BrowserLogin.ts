import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { readBoundedResponseText } from "@checkfu/sdk/Transport"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { configError } from "./Errors.ts"
import type { CliFailure } from "./Errors.ts"
import { COMMAND } from "./Invocation.ts"
import { writeStderrLine } from "./TerminalOutput.ts"

export const dashboardOrigin = (value: string) => {
	const url = URL.canParse(value) ? new URL(value) : undefined
	return url &&
		!url.username &&
		!url.password &&
		url.pathname === "/" &&
		!url.search &&
		!url.hash &&
		(url.protocol === "https:" || (url.protocol === "http:" && url.hostname.endsWith(".localhost")))
		? Effect.succeed(url.origin)
		: Effect.fail(configError("Supply the HTTPS dashboard origin without a path."))
}
const read = Schema.decodeOption(
	Schema.fromJsonString(
		Schema.Struct({
			access_token: Schema.String.check(Schema.isPattern(/^cfoa_[rw]_[A-Za-z0-9_-]{43}$/u)),
			refresh_token: Schema.String.check(Schema.isPattern(/^cfrefresh_a[rw]_[A-Za-z0-9_-]{43}$/u)),
			expires_in: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 })),
		}),
	),
)
/** The dashboard's answer, or none when it refused the request. */
const send = (issuer: string, path: string, values: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		const verified = yield* dashboardOrigin(issuer)
		const http = yield* HttpClient.HttpClient
		const response = yield* http.execute(
			HttpClientRequest.post(verified + "/v1/oauth/" + path).pipe(
				HttpClientRequest.bodyUrlParams({ client_id: "checkfu-cli", ...values }),
			),
		)
		const body = yield* readBoundedResponseText(response, 8192, 5000)
		return response.status === 200 ? Option.some(body) : Option.none<string>()
	}).pipe(
		Effect.scoped,
		Effect.timeout("15 seconds"),
		Effect.mapError(() =>
			configError(
				`Could not reach the dashboard at ${issuer}. Check the URL and your connection, then run the command again.`,
			),
		),
	)

export const exchange = (issuer: string, url: string, values: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		const answer = yield* send(issuer, "token", { resource: url, ...values })
		if (Option.isNone(answer)) {
			return yield* configError(
				`The dashboard at ${issuer} refused the browser credential. Sign in again: \`${COMMAND} --base-url ${url} login --browser ${issuer}\`.`,
			)
		}
		const result = Option.getOrUndefined(read(answer.value))
		if (!result) {
			return yield* configError("The dashboard did not return a valid OAuth response.")
		}
		return {
			url,
			api_key: result.access_token,
			oauth: { issuer, refresh: result.refresh_token, expires: now + result.expires_in * 1000 },
		}
	})
export const revokeBrowserLogin = (issuer: string, token: string) =>
	Effect.flatMap(send(issuer, "revoke", { token }), (answer) =>
		Option.isSome(answer)
			? Effect.void
			: Effect.fail(
					configError(
						`The dashboard at ${issuer} refused to revoke browser access, so the saved connection was kept. Sign out of the dashboard to end the grant.`,
					),
				),
	)

const listener = (issuer: string, state: string) =>
	Effect.callback<
		{ readonly code: Promise<string>; readonly redirect: string; readonly close: () => void },
		CliFailure
	>((resume) => {
		const received = Promise.withResolvers<string>()
		const server = createServer((request, response) => {
			const path = request.url ?? ""
			const url = URL.canParse(path, redirect) ? new URL(path, redirect) : undefined
			if (
				request.method !== "GET" ||
				!url ||
				url.origin !== new URL(redirect).origin ||
				url.pathname !== "/callback" ||
				request.headers.host !== url.host ||
				url.searchParams.get("state") !== state ||
				url.searchParams.get("iss") !== issuer
			) {
				response.writeHead(400).end()
				return
			}
			const code = url.searchParams.get("code") ?? ""
			response
				.writeHead(200, {
					"content-type": "text/plain",
					"cache-control": "no-store",
					"referrer-policy": "no-referrer",
				})
				.end(code ? "Return to the terminal to finish signing in." : "Sign-in cancelled.")
			received.resolve(code)
		})
		let redirect = ""
		const close = () => {
			server.close()
			server.closeAllConnections()
		}
		server.once("error", () =>
			resume(Effect.fail(configError("Could not open the local login callback."))),
		)
		server.listen(0, "127.0.0.1", () => {
			const address = server.address()
			if (!address || typeof address === "string") {
				close()
				resume(Effect.fail(configError("No local callback address.")))
				return
			}
			redirect = "http://127.0.0.1:" + address.port + "/callback"
			resume(Effect.succeed({ code: received.promise, redirect, close }))
		})
		return Effect.sync(close)
	})

export const browserLogin = (dashboard: string, url: string) =>
	Effect.gen(function* () {
		const issuer = yield* dashboardOrigin(dashboard)
		const state = randomBytes(32).toString("base64url")
		const verifier = randomBytes(32).toString("base64url")
		return yield* Effect.acquireUseRelease(
			listener(issuer, state),
			(callback) =>
				Effect.gen(function* () {
					const params = new URLSearchParams({
						client_id: "checkfu-cli",
						response_type: "code",
						resource: url,
						scope: "api:read api:write",
						redirect_uri: callback.redirect,
						state,
						code_challenge_method: "S256",
						code_challenge: createHash("sha256").update(verifier).digest("base64url"),
					})
					yield* writeStderrLine(
						"Open this URL in your browser to approve access:\n" +
							issuer +
							"/v1/oauth/authorize?" +
							params.toString(),
					)
					const code = yield* Effect.promise(() => callback.code).pipe(
						Effect.timeoutOrElse({
							duration: "3 minutes",
							orElse: () => Effect.fail(configError("Browser sign-in expired.")),
						}),
					)
					if (!code) {
						return yield* configError("Browser sign-in was denied.")
					}
					return yield* exchange(issuer, url, {
						grant_type: "authorization_code",
						code,
						redirect_uri: callback.redirect,
						code_verifier: verifier,
					})
				}),
			(callback) => Effect.sync(callback.close),
		)
	})
