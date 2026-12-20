import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { WorkspaceRelay } from "../src/SelfHosted/WorkspaceRelay.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const idOf = (body: string) =>
	Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(body).id
const keyOf = (body: string) =>
	Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ key: Schema.String })))(body).key

interface Relayed {
	readonly sessionId: string
	readonly method: string
	readonly url: string
	readonly headers: Readonly<Record<string, string>>
	readonly body: string
}

describe("Runner relay endpoint", () => {
	it("sends a self-hosted machine's request out through its own session's workspace, and nothing else", async () => {
		const relayed: Array<Relayed> = []
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(WorkspaceRelay, {
							relay: (sessionId, request) =>
								Effect.promise(async () => {
									relayed.push({
										sessionId,
										method: request.method,
										url: request.url,
										headers: Object.fromEntries(request.headers),
										body: await request.text(),
									})
									return new Response("001e# service=git-upload-pack\n", {
										status: 200,
										headers: { "content-type": "application/x-git-upload-pack-advertisement" },
									})
								}),
						}),
					)
					const call = (
						method: string,
						path: string,
						headers: Record<string, string>,
						body?: unknown,
						rawBody?: string,
					) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers,
								...(body === undefined ? {} : { body }),
								...(rawBody === undefined ? {} : { rawBody }),
							})
							return {
								status: response.status,
								type: response.headers.get("content-type"),
								text: yield* Effect.promise(() => response.text()),
							}
						})
					const json = (path: string, body?: unknown) =>
						Effect.map(call("POST", path, AUTH_HEADERS, body), ({ text }) => text)
					const environment = idOf(
						yield* json("/v1/environments", { name: "Here", config: { type: "self_hosted" } }),
					)
					const other = idOf(
						yield* json("/v1/environments", { name: "There", config: { type: "self_hosted" } }),
					)
					const key = keyOf(yield* json(`/v1/environments/${environment}/runner_key`))
					const otherKey = keyOf(yield* json(`/v1/environments/${other}/runner_key`))
					const agent = idOf(yield* json("/v1/agents", { name: "A", model: "gpt-4o-mini" }))
					const session = idOf(yield* json("/v1/sessions", { agent, environment_id: environment }))
					const elsewhere = idOf(yield* json("/v1/sessions", { agent, environment_id: other }))

					const relay = (
						environmentId: string,
						sessionId: string,
						runnerKey: string,
						method: string,
						url: string,
						extra: Record<string, string> = {},
						rawBody?: string,
					) =>
						call(
							"POST",
							`/v1/environments/${environmentId}/sessions/${sessionId}/egress`,
							{
								authorization: `Bearer ${runnerKey}`,
								"x-checkfu-relay-method": method,
								"x-checkfu-relay-url": url,
								...extra,
							},
							undefined,
							rawBody,
						)
					const refs = "https://github.com/acme/private.git/info/refs?service=git-upload-pack"

					expect((yield* relay(environment, session, otherKey, "GET", refs)).status).toBe(401)
					expect((yield* relay(environment, elsewhere, key, "GET", refs)).status).toBe(404)
					expect(
						(yield* relay(environment, session, key, "GET", "http://github.com/acme")).status,
					).toBe(400)
					expect((yield* relay(environment, session, key, "TRACE", refs)).status).toBe(400)
					expect(relayed).toEqual([])

					const advertised = yield* relay(environment, session, key, "GET", refs, {
						"git-protocol": "version=2",
					})
					expect(advertised).toEqual({
						status: 200,
						type: "application/x-git-upload-pack-advertisement",
						text: "001e# service=git-upload-pack\n",
					})
					const pack = "0032want 0123456789012345678901234567890123456789\n00000009done\n"
					const fetched = yield* relay(
						environment,
						session,
						key,
						"POST",
						"https://github.com/acme/private.git/git-upload-pack",
						{ "content-type": "application/x-git-upload-pack-request" },
						pack,
					)
					expect(fetched.status).toBe(200)
					expect(relayed).toMatchObject([
						{ sessionId: session, method: "GET", url: refs, body: "" },
						{
							sessionId: session,
							method: "POST",
							url: "https://github.com/acme/private.git/git-upload-pack",
							body: pack,
						},
					])
					expect(relayed[0]?.headers["git-protocol"]).toBe("version=2")
					expect(relayed[1]?.headers["content-type"]).toBe("application/x-git-upload-pack-request")
					for (const { headers } of relayed) {
						expect(
							Object.keys(headers).filter((name) => /authorization|checkfu/u.test(name)),
						).toEqual([])
					}

					const tree = "http://checkfu-storage.internal/repo/tree?ref=refs%2Fheads%2Fmain"
					for (const refused of [
						"http://checkfu-storage.internal.example.com/repo/tree",
						"http://checkfu-storage.internal:8080/repo/tree",
						"https://checkfu-storage.internal/repo/tree",
					]) {
						expect([
							refused,
							(yield* relay(environment, session, key, "GET", refused)).status,
						]).toEqual([refused, refused.startsWith("https:") ? 200 : 400])
					}
					relayed.length = 0
					expect((yield* relay(environment, session, key, "GET", tree)).status).toBe(200)
					expect(relayed).toMatchObject([{ sessionId: session, method: "GET", url: tree }])
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})
})
