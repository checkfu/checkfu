import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const IdJson = Schema.Struct({ id: Schema.String })
const ListIdsJson = Schema.Struct({
	data: Schema.Array(Schema.Struct({ id: Schema.String })),
})
const decodeId = Schema.decodeUnknownSync(IdJson)
const decodeListIds = Schema.decodeUnknownSync(ListIdsJson)

const runWorld = async <A, E>(
	body: (api: {
		readonly call: (
			method: string,
			path: string,
			payload?: unknown,
			headers?: Readonly<Record<string, string>>,
		) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
		readonly raw: (
			method: string,
			path: string,
			body?: BodyInit,
			headers?: Readonly<Record<string, string>>,
		) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
	}) => Effect.Effect<A, E>,
): Promise<A> => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "acknowledged", 1, 1),
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				return yield* body({
					call: (method, path, payload, headers = AUTH_HEADERS) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								...(payload === undefined ? {} : { body: payload }),
								headers: { ...headers },
							})
							return {
								status: res.status,
								body: res.status === 204 ? null : yield* Effect.promise(() => res.json()),
							}
						}),
					raw: (method, path, rawBody, headers = AUTH_HEADERS) =>
						Effect.gen(function* () {
							const requestHeaders = {
								...headers,
								...(typeof rawBody === "string" && headers["content-length"] === undefined
									? { "content-length": String(new TextEncoder().encode(rawBody).byteLength) }
									: {}),
							}
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								...(typeof rawBody === "string" ? { rawBody } : {}),
								headers: requestHeaders,
							})
							const text = yield* Effect.promise(() => res.text())
							return {
								status: res.status,
								body: text.length === 0 ? null : JSON.parse(text),
							}
						}),
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

describe("Cross-workspace isolation (Agents, Environments, Files, Artifacts, Memories, Sessions, Automations)", () => {
	it("isolates all Checkfu core resources, mounts, references, and listings across workspaces", async () => {
		await runWorld(({ call, raw }) =>
			Effect.gen(function* () {
				const wsARes = yield* call("POST", "/v1/workspaces", { name: "Alpha" })
				expect(wsARes.status).toBe(201)
				const wsA = decodeId(wsARes.body).id

				const wsBRes = yield* call("POST", "/v1/workspaces", { name: "Beta" })
				expect(wsBRes.status).toBe(201)
				const wsB = decodeId(wsBRes.body).id

				const headersA = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsA }
				const headersB = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsB }

				// 1. Agents & Environments (including shared Idempotency-Key across workspaces)
				const agentARes = yield* call(
					"POST",
					"/v1/agents",
					{ name: "Alpha Agent", model: "gpt-4o-mini", system: "Alpha." },
					{ ...headersA, "idempotency-key": "same-agent-key" },
				)
				expect(agentARes.status).toBe(201)
				const agentA = decodeId(agentARes.body).id

				const agentBRes = yield* call(
					"POST",
					"/v1/agents",
					{ name: "Beta Agent", model: "gpt-4o-mini", system: "Beta." },
					{ ...headersB, "idempotency-key": "same-agent-key" },
				)
				expect(agentBRes.status).toBe(201)
				const agentB = decodeId(agentBRes.body).id
				expect(agentA).not.toBe(agentB)

				expect(
					decodeListIds((yield* call("GET", "/v1/agents", undefined, headersA)).body).data.map(
						(item) => item.id,
					),
				).toEqual([agentA])
				expect(
					decodeListIds((yield* call("GET", "/v1/agents", undefined, headersB)).body).data.map(
						(item) => item.id,
					),
				).toEqual([agentB])
				expect(
					decodeListIds((yield* call("GET", "/v1/agents", undefined, AUTH_HEADERS)).body).data,
				).toEqual([])
				expect((yield* call("GET", `/v1/agents/${agentA}`, undefined, headersB)).status).toBe(404)
				expect(
					(yield* call("POST", `/v1/agents/${agentA}`, { version: 1, name: "Hijack" }, headersB))
						.status,
				).toBe(404)
				expect(
					(yield* call("POST", `/v1/agents/${agentA}/archive`, undefined, headersB)).status,
				).toBe(404)

				const envARes = yield* call(
					"POST",
					"/v1/environments",
					{ name: "Alpha Env", config: { type: "cloud" } },
					{ ...headersA, "idempotency-key": "same-env-key" },
				)
				expect(envARes.status).toBe(201)
				const envA = decodeId(envARes.body).id

				const envBRes = yield* call(
					"POST",
					"/v1/environments",
					{ name: "Beta Env", config: { type: "cloud" } },
					{ ...headersB, "idempotency-key": "same-env-key" },
				)
				expect(envBRes.status).toBe(201)
				const envB = decodeId(envBRes.body).id
				expect(envA).not.toBe(envB)

				expect(
					decodeListIds(
						(yield* call("GET", "/v1/environments", undefined, headersA)).body,
					).data.map((item) => item.id),
				).toEqual([envA])
				expect((yield* call("GET", `/v1/environments/${envA}`, undefined, headersB)).status).toBe(
					404,
				)
				expect(
					(yield* call("POST", `/v1/environments/${envA}/archive`, undefined, headersB)).status,
				).toBe(404)

				// 2. Files
				const fileARes = yield* raw("POST", "/v1/files?filename=alpha.txt", "hello alpha", {
					...headersA,
					"content-type": "text/plain",
				})
				expect(fileARes.status).toBe(201)
				const fileA = decodeId(fileARes.body).id

				expect((yield* call("GET", `/v1/files/${fileA}`, undefined, headersA)).status).toBe(200)
				expect((yield* call("GET", `/v1/files/${fileA}`, undefined, headersB)).status).toBe(404)
				expect((yield* call("GET", `/v1/files/${fileA}`, undefined, AUTH_HEADERS)).status).toBe(404)
				expect(
					decodeListIds((yield* call("GET", "/v1/files", undefined, headersA)).body).data.map(
						(item) => item.id,
					),
				).toEqual([fileA])
				expect(
					decodeListIds((yield* call("GET", "/v1/files", undefined, headersB)).body).data,
				).toEqual([])
				expect((yield* call("DELETE", `/v1/files/${fileA}`, undefined, headersB)).status).toBe(404)

				// 3. Artifacts (including cross-workspace file_id & made_from refusal)
				const artARes = yield* call(
					"POST",
					"/v1/artifacts",
					{
						name: "alpha-art",
						files: [{ path: "notes.txt", content: "alpha artifact" }],
					},
					headersA,
				)
				expect(artARes.status).toBe(201)
				const artA = decodeId(artARes.body).id

				expect((yield* call("GET", `/v1/artifacts/${artA}`, undefined, headersA)).status).toBe(200)
				expect((yield* call("GET", `/v1/artifacts/${artA}`, undefined, headersB)).status).toBe(404)
				expect(
					decodeListIds((yield* call("GET", "/v1/artifacts", undefined, headersA)).body).data.map(
						(item) => item.id,
					),
				).toEqual([artA])
				expect(
					decodeListIds((yield* call("GET", "/v1/artifacts", undefined, headersB)).body).data,
				).toEqual([])
				expect((yield* call("DELETE", `/v1/artifacts/${artA}`, undefined, headersB)).status).toBe(
					404,
				)
				// Workspace B cannot build an artifact from Workspace A's file or artifact
				expect(
					(yield* call(
						"POST",
						"/v1/artifacts",
						{ name: "steal-file", files: [{ path: "x.txt", file_id: fileA }] },
						headersB,
					)).status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						"/v1/artifacts",
						{
							name: "steal-art",
							made_from: { artifact_id: artA, version: 1 },
							files: [{ path: "y.txt", content: "hi" }],
						},
						headersB,
					)).status,
				).toBe(404)

				// 4. Memory Stores & Memories
				const memStoreARes = yield* call(
					"POST",
					"/v1/memory_stores",
					{ name: "Alpha Memory" },
					headersA,
				)
				expect(memStoreARes.status).toBe(201)
				const memStoreA = decodeId(memStoreARes.body).id

				const writeMemA = yield* call(
					"POST",
					`/v1/memory_stores/${memStoreA}/memories`,
					{ path: "/notes.md", content: "secret alpha note" },
					headersA,
				)
				expect([200, 201]).toContain(writeMemA.status)

				expect(
					(yield* call("GET", `/v1/memory_stores/${memStoreA}`, undefined, headersA)).status,
				).toBe(200)
				expect(
					(yield* call("GET", `/v1/memory_stores/${memStoreA}`, undefined, headersB)).status,
				).toBe(404)
				expect(
					decodeListIds(
						(yield* call("GET", "/v1/memory_stores", undefined, headersA)).body,
					).data.map((item) => item.id),
				).toEqual([memStoreA])
				expect(
					decodeListIds((yield* call("GET", "/v1/memory_stores", undefined, headersB)).body).data,
				).toEqual([])
				expect(
					(yield* call("GET", `/v1/memory_stores/${memStoreA}/memories`, undefined, headersB))
						.status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						`/v1/memory_stores/${memStoreA}/memories`,
						{ path: "/inject.md", content: "hijack" },
						headersB,
					)).status,
				).toBe(404)

				// 5. Sessions (cross-workspace agent, env, file, artifact, memory_store refusal + access isolation)
				expect(
					(yield* call("POST", "/v1/sessions", { agent: agentA, environment_id: envB }, headersB))
						.status,
				).toBe(404)
				expect(
					(yield* call("POST", "/v1/sessions", { agent: agentB, environment_id: envA }, headersB))
						.status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						"/v1/sessions",
						{
							agent: agentB,
							environment_id: envB,
							resources: [{ type: "file", file_id: fileA }],
						},
						headersB,
					)).status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						"/v1/sessions",
						{
							agent: agentB,
							environment_id: envB,
							resources: [{ type: "artifact", artifact_id: artA }],
						},
						headersB,
					)).status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						"/v1/sessions",
						{
							agent: agentB,
							environment_id: envB,
							resources: [{ type: "memory_store", memory_store_id: memStoreA }],
						},
						headersB,
					)).status,
				).toBe(404)

				const sessARes = yield* call(
					"POST",
					"/v1/sessions",
					{
						agent: agentA,
						environment_id: envA,
						title: "Alpha Session",
						resources: [
							{ type: "file", file_id: fileA },
							{ type: "artifact", artifact_id: artA },
							{ type: "memory_store", memory_store_id: memStoreA },
						],
					},
					headersA,
				)
				expect(sessARes.status).toBe(201)
				const sessA = decodeId(sessARes.body).id

				expect(
					decodeListIds((yield* call("GET", "/v1/sessions", undefined, headersA)).body).data.map(
						(item) => item.id,
					),
				).toEqual([sessA])
				expect(
					decodeListIds((yield* call("GET", "/v1/sessions", undefined, headersB)).body).data,
				).toEqual([])
				expect((yield* call("GET", `/v1/sessions/${sessA}`, undefined, headersB)).status).toBe(404)
				expect(
					(yield* call("POST", `/v1/sessions/${sessA}`, { title: "Hijack" }, headersB)).status,
				).toBe(404)
				expect(
					(yield* call(
						"POST",
						`/v1/sessions/${sessA}/events`,
						{ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] },
						headersB,
					)).status,
				).toBe(404)
				expect(
					(yield* call("GET", `/v1/sessions/${sessA}/events`, undefined, headersB)).status,
				).toBe(404)
				expect(
					(yield* call("POST", `/v1/sessions/${sessA}/archive`, undefined, headersB)).status,
				).toBe(404)
				expect((yield* call("DELETE", `/v1/sessions/${sessA}`, undefined, headersB)).status).toBe(
					404,
				)

				// 6. Automations & Automation Runs (cross-workspace agent/env refusal + access isolation)
				expect(
					(yield* call(
						"POST",
						"/v1/automations",
						{
							name: "Bad Auto",
							agent: agentA,
							environment_id: envB,
							initial_events: [{ type: "user.message", content: [{ type: "text", text: "Run." }] }],
						},
						headersB,
					)).status,
				).toBe(404)

				const autoARes = yield* call(
					"POST",
					"/v1/automations",
					{
						name: "Alpha Auto",
						agent: agentA,
						environment_id: envA,
						initial_events: [
							{ type: "user.message", content: [{ type: "text", text: "Run alpha." }] },
						],
					},
					headersA,
				)
				expect(autoARes.status).toBe(201)
				const autoA = decodeId(autoARes.body).id

				expect(
					decodeListIds((yield* call("GET", "/v1/automations", undefined, headersA)).body).data.map(
						(item) => item.id,
					),
				).toEqual([autoA])
				expect(
					decodeListIds((yield* call("GET", "/v1/automations", undefined, headersB)).body).data,
				).toEqual([])
				expect((yield* call("GET", `/v1/automations/${autoA}`, undefined, headersB)).status).toBe(
					404,
				)
				expect(
					(yield* call("POST", `/v1/automations/${autoA}/pause`, undefined, headersB)).status,
				).toBe(404)
				expect(
					(yield* call("POST", `/v1/automations/${autoA}/run`, undefined, headersB)).status,
				).toBe(404)
				expect(
					(yield* call("POST", `/v1/automations/${autoA}/archive`, undefined, headersB)).status,
				).toBe(404)
				expect(
					(yield* call("GET", `/v1/automations/${autoA}/runs`, undefined, headersB)).status,
				).toBe(404)
			}),
		)
	}, 30_000)
})
