import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	openApiDocument,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Content {
	readonly content?: Record<string, { readonly schema?: { readonly type?: string } }>
}

interface Operation {
	readonly requestBody?: Content
	readonly responses: Record<string, Content>
}

const operations = Object.entries(
	openApiDocument<{ readonly paths: Record<string, Record<string, Operation>> }>().paths,
).flatMap(([path, methods]) =>
	Object.entries(methods).map(([method, operation]) => ({ path, method, operation })),
)

it("answers every route as the API description says when nothing it names exists", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "ok", 1, 1),
	)
	try {
		const undocumented = await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const answers = yield* Effect.forEach(
					operations,
					({ path, method, operation }) =>
						Effect.gen(function* () {
							const readsJson = operation.requestBody?.content?.["application/json"] !== undefined
							const res = yield* sendRequest(apiFetch, {
								method: method.toUpperCase(),
								path: path.replaceAll(/\{[^}]+\}/gu, "missing_00000000"),
								headers: AUTH_HEADERS,
								...(readsJson ? { body: {} } : {}),
							})
							const documented = operation.responses[String(res.status)]
							const mediaTypes = Object.keys(documented?.content ?? {})
							const mediaType = res.headers.get("content-type")?.split(";")[0] ?? ""
							yield* Effect.promise(async () => res.body?.cancel())
							return res.status !== 500 &&
								documented !== undefined &&
								(mediaTypes.length === 0 ||
									mediaTypes.includes(mediaType) ||
									mediaTypes.includes("*/*"))
								? []
								: [`${method} ${path}: ${res.status} ${mediaType}`]
						}),
					{ concurrency: 8 },
				)
				const last = yield* sendRequest(apiFetch, {
					method: "GET",
					path: "/v1/agents",
					headers: AUTH_HEADERS,
				})
				expect(last.status, "the key the requests used still works").toBe(200)
				return answers
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
		expect(undocumented.flat()).toEqual([])
		expect(operations.length).toBeGreaterThan(250)
	} finally {
		await closeAll()
	}
}, 60_000)
