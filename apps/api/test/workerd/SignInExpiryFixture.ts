import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { TURN_WORKER_PROPS } from "../../src/Compatibility.ts"
import { Connection, ConnectionLive } from "../../src/Connection/Connection.do.ts"
import { CustodyCipherLive } from "../../src/Connection/CustodyCipherLive.ts"
import { placedStub } from "../../src/Placement.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

// A sign-in stays open for five minutes. The clock runs behind only while one is opened, so that it
// ends sooner; the object's alarm and everything that reads the time afterwards use the real time.
const SIGN_IN_LIFETIME_MS = 300_000
const realNow = Date.now
let behindMs = 0
Date.now = () => realNow() - behindMs

/** The production Connection object, without the harness around it. */
export class SignInExpiryWorker extends Cloudflare.Worker<SignInExpiryWorker, WorkerFixture>()(
	"SignInExpiryWorker",
) {}

export default SignInExpiryWorker.make(
	{ ...TURN_WORKER_PROPS, main: import.meta.url },
	Effect.gen(function* () {
		const connection = placedStub(yield* Connection, {})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const { pathname, searchParams } = new URL(request.url, "http://fixture.test")
				if (pathname === "/health") {
					return HttpServerResponse.empty({ status: 200 })
				}
				const vault = connection("vlt_sign_in_expiry")
				const credential = searchParams.get("credential") ?? ""
				if (request.method === "GET") {
					// Reads the grant alone: `mcpAuthorizationStatus` would end a due sign-in itself.
					return HttpServerResponse.jsonUnsafe(yield* vault.oauthSummary(credential))
				}
				behindMs = SIGN_IN_LIFETIME_MS - Number(searchParams.get("seconds")) * 1000
				const started = yield* vault
					.startMcpAuthorization({
						attempt: `attempt_${credential}`,
						nonce: "nonce",
						state: "state",
						browser: "browser",
						origin: "https://app.example.com",
						scope: "",
						client: { id: "client", secret: null },
						credential,
						auth: {
							type: "static_secret",
							scope: { match: "prefix", targets: ["https://api.example.com/v1"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
						api: {
							authorization_endpoint: "https://login.example.com/authorize",
							token_endpoint: "https://login.example.com/token",
							client_auth: "none",
							scope: "read",
							params: {},
						},
					})
					.pipe(
						Effect.ensuring(
							Effect.sync(() => {
								behindMs = 0
							}),
						),
					)
				return HttpServerResponse.jsonUnsafe(started)
			}).pipe(Effect.orDie),
		}
	}).pipe(Effect.provide(ConnectionLive.pipe(Layer.provide(CustodyCipherLive)))),
)
