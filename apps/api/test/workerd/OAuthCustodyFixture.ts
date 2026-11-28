import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import type { CustodySql } from "../../src/Connection/SecretCustody.ts"
import { placedStub } from "../../src/Placement.ts"
import { openOAuthCustodyFixture } from "../helpers/OAuthCustodyFixture.ts"
import type { RefreshReply } from "../helpers/OAuthCustodyFixture.ts"

const target = "https://tools.example.test/mcp"
const initialAccess = "fixture-access-initial"
const initialRefresh = "fixture-refresh-initial"
const rotation = {
	type: "rotated",
	access: "fixture-access-rotated",
	refresh: "fixture-refresh-rotated",
} as const

class OAuthCustodyProbe extends Cloudflare.DurableObject<OAuthCustodyProbe>()(
	"OAuthCustodyProbe",
	Effect.map(Cloudflare.DurableObjectState, ({ raw }) =>
		Effect.sync(() => {
			const { storage } = raw
			const sql: CustodySql = {
				exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
				transaction: (run) => storage.transactionSync(run),
			}
			const calls = () => storage.kv.get<number>("provider-calls") ?? 0
			const open = (reply: () => Promise<RefreshReply>) =>
				openOAuthCustodyFixture(sql, (resource, token) => {
					if (resource !== target || token !== initialRefresh) {
						return Promise.reject(new Error("Fixture dispatch did not match its grant."))
					}
					storage.kv.put("provider-calls", calls() + 1)
					return reply()
				})
			const owner = open(() => Promise.resolve(rotation))
			const authorize = (id: string) => owner.authorize(id, target, initialAccess, initialRefresh)
			const visible = (id: string) => owner.overview(id)
			const hasTokens = (id: string, access: string | null, refresh: string | null) =>
				Array.from(
					sql.exec(
						"SELECT 1 FROM oauth_grants WHERE credential_id = ? AND access_token IS ? AND refresh_token IS ?",
						id,
						access,
						refresh,
					),
				).length === 1
			return {
				interruptRefresh: () =>
					Effect.promise(async () => {
						const active = authorize("active")
						const rotated = await Promise.all([owner.refresh("active"), owner.refresh("active")])
						const lostReply = new Error("Fixture response lost after dispatch.")
						const lost = open(() => Promise.reject(lostReply))
						const authorized = authorize("lost")
						const outcome = await lost.refresh("lost").catch((error: unknown) => {
							if (error !== lostReply) {
								throw error
							}
							return "reply_lost" as const
						})
						return {
							active,
							rotated,
							authorized,
							outcome,
							pending: visible("lost"),
							calls: calls(),
						}
					}),
				recover: () =>
					Effect.promise(async () => {
						const outcome = await owner.refresh("lost")
						return {
							outcome,
							recovered: visible("lost"),
							calls: calls(),
							noLostGrant: owner.tokenFor("lost", target) === null,
							clearedLostTokens: hasTokens("lost", null, null),
							rotatedGrant: owner.tokenFor("active", target) === rotation.access,
							persistedRotation: hasTokens("active", rotation.access, rotation.refresh),
							deniedElsewhere:
								owner.tokenFor("active", "https://elsewhere.example.test/mcp") === null,
						}
					}),
				eraseDuringRefresh: () =>
					Effect.promise(async () => {
						const dispatched = Promise.withResolvers<void>()
						const reply = Promise.withResolvers<RefreshReply>()
						const refreshing = open(() => {
							dispatched.resolve()
							return reply.promise
						})
						const authorized = authorize("erased")
						if (!authorized) {
							throw new Error("Fixture grant was not newly authorized.")
						}
						const pending = refreshing.refresh("erased")
						await dispatched.promise
						owner.erase("erased")
						reply.resolve(rotation)
						const outcome = await pending
						const retry = await owner.refresh("erased")
						return {
							authorized,
							outcome,
							retry,
							calls: calls(),
							erased: visible("erased"),
							noGrant: owner.tokenFor("erased", target) === null,
							clearedErasedTokens: hasTokens("erased", null, null),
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
