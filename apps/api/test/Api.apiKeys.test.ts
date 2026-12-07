import { ApiKey } from "@checkfu/domain/ApiKeys/ApiKey.aggregate"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as HttpApi from "effect/http-api/HttpApi"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { CheckfuApi } from "../src/Http/Api.ts"
import { AuthenticationLive } from "../src/Http/ApiKeyAuth.ts"
import { ProjectHandlersLive, makeApiHandler, makeApiHandlerFor } from "../src/Http/Router.ts"
import { WorkspaceContext, WorkspaceScopeLive } from "../src/Http/WorkspaceContext.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const ApiKeyJson = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("api_key"),
	name: Schema.String,
	hint: Schema.String,
	status: Schema.Literals(["active", "archived"]),
	created_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
	secret: Schema.optionalKey(Schema.String),
})

const ListApiKeysJson = Schema.Struct({
	data: Schema.Array(ApiKeyJson),
	next_page: Schema.NullOr(Schema.String),
})

const ErrorJson = Schema.Struct({
	error: Schema.Struct({ type: Schema.String, message: Schema.String }),
})

const decodeKey = Schema.decodeUnknownSync(ApiKeyJson)
const decodeList = Schema.decodeUnknownSync(ListApiKeysJson)
const decodeError = Schema.decodeUnknownSync(ErrorJson)

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` })

const run = async <A, E>(
	body: (
		call: (
			method: string,
			path: string,
			payload?: unknown,
			headers?: Readonly<Record<string, string>>,
		) => Effect.Effect<{ readonly status: number; readonly body: unknown }>,
	) => Effect.Effect<A, E>,
): Promise<A> => {
	const base = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				return yield* body((method, path, payload, headers = AUTH_HEADERS) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(apiFetch, {
							method,
							path,
							...(payload === undefined ? {} : { body: payload }),
							headers: { ...headers },
						})
						return { status: res.status, body: yield* Effect.promise(() => res.json()) }
					}),
				)
			}).pipe(Effect.scoped, Effect.provide(base.layer)),
		)
	} finally {
		await base.closeAll()
	}
}

describe("Named API keys", () => {
	it("returns the secret once, authenticates until archived, and keeps key management to the root key", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const created = yield* call("POST", "/v1/api_keys", { name: " ci deploys " })
				expect(created.status).toBe(201)
				const key = decodeKey(created.body)
				expect(key.name).toBe("ci deploys")
				expect(key.status).toBe("active")
				expect(key.archived_at).toBeNull()
				const secret = key.secret ?? ""
				expect(secret).toMatch(/^cfk_[A-Za-z0-9_-]{43}$/)
				expect(secret.startsWith(key.hint)).toBe(true)
				expect(key.hint.length).toBeLessThan(10)

				const fetched = yield* call("GET", `/v1/api_keys/${key.id}`)
				expect(fetched.status).toBe(200)
				expect(fetched.body).not.toHaveProperty("secret")
				expect(JSON.stringify(fetched.body)).not.toContain(secret.slice(8))

				const listed = decodeList((yield* call("GET", "/v1/api_keys")).body)
				expect(listed.data.map((k) => k.id)).toEqual([key.id])
				expect(listed.data[0]).not.toHaveProperty("secret")

				expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(secret))).status).toBe(200)
				expect((yield* call("GET", "/v1/agents", undefined, { "x-api-key": secret })).status).toBe(
					200,
				)

				for (const [method, path] of [
					["GET", "/v1/api_keys"],
					["POST", "/v1/api_keys"],
					["GET", `/v1/api_keys/${key.id}`],
					["POST", `/v1/api_keys/${key.id}/archive`],
				] as const) {
					const refused = yield* call(
						method,
						path,
						method === "POST" ? { name: "x" } : undefined,
						bearer(secret),
					)
					expect(refused.status).toBe(403)
					expect(decodeError(refused.body).error.type).toBe("permission_error")
				}

				const archived = yield* call("POST", `/v1/api_keys/${key.id}/archive`)
				expect(archived.status).toBe(200)
				expect(decodeKey(archived.body).status).toBe("archived")
				expect(decodeKey(archived.body).archived_at).not.toBeNull()
				expect((yield* call("POST", `/v1/api_keys/${key.id}/archive`)).status).toBe(200)

				expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(secret))).status).toBe(401)
				expect((yield* call("GET", "/v1/api_keys", undefined, bearer(secret))).status).toBe(401)

				expect(decodeList((yield* call("GET", "/v1/api_keys")).body).data).toEqual([])
				const withArchived = decodeList(
					(yield* call("GET", "/v1/api_keys?include_archived=true")).body,
				)
				expect(withArchived.data.map((k) => k.id)).toEqual([key.id])
			}),
		)
	})

	it("refuses unknown keys, blank names and missing ids", async () => {
		await run((call) =>
			Effect.gen(function* () {
				const forged = `cfk_${"A".repeat(43)}`
				expect((yield* call("GET", "/v1/auth/verify", undefined, bearer(forged))).status).toBe(401)
				expect((yield* call("POST", "/v1/api_keys", { name: "   " })).status).toBe(400)
				expect((yield* call("GET", "/v1/api_keys/key_missing")).status).toBe(404)
				expect((yield* call("POST", "/v1/api_keys/key_missing/archive")).status).toBe(404)

				const first = decodeKey((yield* call("POST", "/v1/api_keys", { name: "one" })).body)
				const second = decodeKey((yield* call("POST", "/v1/api_keys", { name: "two" })).body)
				expect(first.secret).not.toBe(second.secret)
				expect(first.id).not.toBe(second.id)
				yield* call("POST", `/v1/api_keys/${first.id}/archive`)
				expect(
					(yield* call("GET", "/v1/auth/verify", undefined, bearer(second.secret ?? ""))).status,
				).toBe(200)
			}),
		)
	})

	it("serves project routes with the root key when API-key storage is omitted", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		const { health, ...projectGroups } = Struct.omit(CheckfuApi.groups, [
			"workspaces",
			"api_keys",
			"budgets",
			"usage",
			"audit",
			"erasure_jobs",
		])
		const projectApi = HttpApi.make(CheckfuApi.identifier)
			.add(health, ...Object.values(projectGroups))
			.annotateMerge(CheckfuApi.annotations)
		const makeProjectHandler = makeApiHandlerFor(
			HttpApiBuilder.layer(projectApi).pipe(
				Layer.provide(ProjectHandlersLive),
				Layer.provide([
					WorkspaceScopeLive,
					AuthenticationLive.pipe(Layer.provide([Mac.layerWebCrypto, Digest.layerWebCrypto])),
				]),
			),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* Effect.updateContext(
						makeProjectHandler,
						(context: Context.Context<Effect.Services<typeof makeProjectHandler>>) =>
							Context.omit(ApiKey)(context),
					)
					const accepted = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/auth/verify",
						headers: AUTH_HEADERS,
					})
					expect(accepted.status).toBe(200)

					const rejected = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/auth/verify",
						headers: bearer(`cfk_${"A".repeat(43)}`),
					})
					expect(rejected.status).toBe(401)
					const omitted = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/api_keys",
						headers: AUTH_HEADERS,
					})
					expect(omitted.status).toBe(404)
				}).pipe(
					Effect.provideService(WorkspaceContext, { workspaceId: DEFAULT_WORKSPACE_ID }),
					Effect.scoped,
					Effect.provide(base.layer),
				),
			)
		} finally {
			await base.closeAll()
		}
	})
})
