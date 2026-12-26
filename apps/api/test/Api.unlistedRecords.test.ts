import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const Id = Schema.Struct({ id: Schema.String })
const Page = Schema.Struct({ data: Schema.Array(Id) })

const FORM = "multipart/form-data; boundary=b"
const file =
	'--b\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--b--\r\n'

const resources: ReadonlyArray<
	readonly [path: string, input: { readonly body?: unknown; readonly rawBody?: string }]
> = [
	["/v1/files", { rawBody: file }],
	["/v1/artifacts", { body: { name: "Q3", files: [{ path: "a.txt", content: "x" }] } }],
	["/v1/agents", { body: { name: "Agent", model: "gpt-4o-mini" } }],
	["/v1/environments", { body: { name: "Env" } }],
	["/v1/memory_stores", { body: { name: "Notes" } }],
]

describe("Resources that are listed from their own records", () => {
	it.each(resources)(
		"creates, lists and deletes at %s without the session index",
		async (path, input) => {
			const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
				makeAssistantReply(model, null, "unused", 1, 1),
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch } = yield* makeApiHandler.pipe(
							Effect.updateService(TenantClient, (tenants) => ({
								...tenants,
								forTenant: (id) => ({
									...tenants.forTenant(id),
									recordListingRows: () => Effect.die(new Error("The session index is down.")),
								}),
							})),
						)
						const send = (method: string, to: string, more: typeof input = {}) =>
							sendRequest(fetch, {
								method,
								path: to,
								...more,
								headers: {
									...AUTH_HEADERS,
									...(more.rawBody === undefined ? {} : { "content-type": FORM }),
								},
							})
						const listed = Effect.gen(function* () {
							const res = yield* send("GET", path)
							const page = yield* Schema.decodeUnknownEffect(Page)(
								yield* Effect.promise(() => res.json()),
							)
							return page.data.map(({ id }) => id)
						})
						const created = yield* send("POST", path, input)
						expect(created.status).toBe(201)
						const { id } = yield* Schema.decodeUnknownEffect(Id)(
							yield* Effect.promise(() => created.json()),
						)
						expect(yield* listed).toEqual([id])
						const removed =
							path === "/v1/agents"
								? yield* send("POST", `${path}/${id}/archive`)
								: yield* send("DELETE", `${path}/${id}`)
						expect(removed.status).toBe(200)
						expect(yield* listed).toEqual([])
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
	)
})
