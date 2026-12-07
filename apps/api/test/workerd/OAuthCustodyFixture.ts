import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import type { CustodySql } from "../../src/Connection/SecretCustody.ts"
import { placedStub } from "../../src/Placement.ts"
import {
	initialTokens,
	openOAuthCustodyFixture,
	profile,
	rotation,
	target,
} from "../helpers/OAuthCustodyFixture.ts"

class OAuthCustodyProbe extends Cloudflare.DurableObject<OAuthCustodyProbe>()(
	"OAuthCustodyProbe",
	Effect.map(Cloudflare.DurableObjectState, ({ raw }) =>
		Effect.sync(() => {
			const { storage } = raw
			const sql: CustodySql = {
				exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
				transaction: (run) => storage.transactionSync(run),
			}
			const dispatched = Promise.withResolvers<void>()
			const eraseDispatched = Promise.withResolvers<void>()
			const eraseReply = Promise.withResolvers<Response>()
			const calls = () => storage.kv.get<number>("provider-calls") ?? 0
			const owner = openOAuthCustodyFixture(sql, {
				retain: (promise) => raw.waitUntil(promise),
				fetch: async (input, init) => {
					const request = new Request(input, init)
					const body = new URLSearchParams(await request.text())
					if (
						request.url !== profile.token_endpoint ||
						body.get("grant_type") !== "refresh_token" ||
						body.get("resource") !== target ||
						body.get("client_id") !== profile.client_id
					) {
						throw new Error("Fixture dispatch did not match its grant.")
					}
					storage.kv.put("provider-calls", calls() + 1)
					switch (body.get("refresh_token")) {
						case "fixture-refresh-lost":
							if (storage.kv.get<boolean>("lost-sent") === true) {
								// The provider rotated this token when it was first sent.
								return Response.json({ error: "invalid_grant" }, { status: 400 })
							}
							storage.kv.put("lost-sent", true)
							dispatched.resolve()
							// The driver kills this Worker before a token reply is delivered.
							return new Promise<Response>(() => {})
						case "fixture-refresh-erased":
							eraseDispatched.resolve()
							return eraseReply.promise
						case initialTokens.refresh_token:
							return Response.json(rotation)
						default:
							throw new Error("The fixture received an unexpected refresh token.")
					}
				},
			})
			const phase = (id: string) => {
				const current = owner.grants.read(id)
				return current.type === "held" ? current.grant.lifecycle.phase : current.type
			}
			const pair = (id: string, access: string | null, refresh: string | null) => {
				const current = owner.grants.read(id)
				return (
					current.type === "held" &&
					current.grant.access_token === access &&
					current.grant.refresh_token === refresh
				)
			}
			return {
				interruptRefresh: () =>
					Effect.promise(async () => {
						const active = owner.authorize("active")
						const rotated = await Promise.all([
							owner.credentials.resolve("active", target),
							owner.credentials.resolve("active", target),
						])
						const authorized = owner.authorize("lost", {
							...initialTokens,
							refresh_token: "fixture-refresh-lost",
						})
						const pending = owner.credentials.resolve("lost", target)
						raw.waitUntil(pending.then(() => undefined))
						await dispatched.promise
						return {
							active,
							rotated: rotated.every(
								(result) => "held" in result && result.held.token === rotation.access_token,
							),
							authorized,
							pending: phase("lost"),
							calls: calls(),
						}
					}),
				recover: () =>
					Effect.promise(async () => {
						const before = phase("lost")
						const outcome = await owner.credentials.resolve("lost", target)
						const retry = await owner.credentials.resolve("lost", target)
						const active = await owner.credentials.resolve("active", target)
						return {
							before,
							refused: "refused" in outcome && "refused" in retry,
							recovered: phase("lost"),
							calls: calls(),
							clearedLostTokens: pair("lost", null, null),
							rotatedGrant: "held" in active && active.held.token === rotation.access_token,
							persistedRotation: pair("active", rotation.access_token, rotation.refresh_token),
							deniedElsewhere:
								"refused" in
								(await owner.credentials.resolve("active", "https://elsewhere.example.test/mcp")),
						}
					}),
				eraseDuringRefresh: () =>
					Effect.promise(async () => {
						const authorized = owner.authorize("erased", {
							...initialTokens,
							refresh_token: "fixture-refresh-erased",
						})
						const pending = owner.credentials.resolve("erased", target)
						await eraseDispatched.promise
						owner.custody.erase("erased")
						eraseReply.resolve(Response.json(rotation))
						const outcome = await pending
						const retry = await owner.credentials.resolve("erased", target)
						const serialized = JSON.stringify(
							Array.from(sql.exec("SELECT * FROM oauth_grants WHERE credential_id = ?", "erased")),
						)
						return {
							authorized,
							refused: "refused" in outcome && "refused" in retry,
							erased: phase("erased"),
							calls: calls(),
							clearedErasedTokens:
								!serialized.includes("fixture-access-") && !serialized.includes("fixture-refresh-"),
						}
					}),
			}
		}),
	),
) {}

export class OAuthCustodyTestWorker extends Cloudflare.Worker<
	OAuthCustodyTestWorker,
	Record<never, never>
>()("OAuthCustodyTestWorker") {}
export default OAuthCustodyTestWorker.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE, flags: ["nodejs_compat"] },
		dev: { port: 17_502 },
	},
	Effect.gen(function* () {
		const probe = placedStub(yield* OAuthCustodyProbe, {})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				if (path === "/health") {
					return HttpServerResponse.empty({ status: 200 })
				}
				if (request.method !== "POST") {
					return HttpServerResponse.empty({ status: 405 })
				}
				const actor = probe("fixture")
				switch (path) {
					case "/interrupt":
						return HttpServerResponse.jsonUnsafe(yield* actor.interruptRefresh())
					case "/recover":
						return HttpServerResponse.jsonUnsafe(yield* actor.recover())
					case "/erase":
						return HttpServerResponse.jsonUnsafe(yield* actor.eraseDuringRefresh())
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}),
		}
	}),
)
