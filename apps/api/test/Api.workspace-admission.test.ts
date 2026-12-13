import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const Admission = Schema.Struct({
	new_work: Schema.Literals(["allowed", "paused"]),
	reason: Schema.NullOr(Schema.String),
	changed_at: Schema.NullOr(Schema.String),
})
const admissionOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ admission: Admission }))(body).admission
const idOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id
const secretOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ secret: Schema.String }))(body).secret
const PAUSED = { status: 409, body: { error: { code: "workspace_paused" } } }
const message = (text: string) => ({ type: "user.message", content: [{ type: "text", text }] })

type Call = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Readonly<Record<string, string>>,
) => Effect.Effect<{ readonly status: number; readonly body: unknown }>

const tenantsOf = (admission: "readable" | "unreadable") =>
	Layer.effect(
		TenantClient,
		Effect.gen(function* () {
			const tenants = yield* TenantClient
			return admission === "readable"
				? tenants
				: {
						...tenants,
						workspacePaused: () => Effect.die(new Error("Unreadable workspace.")),
						workspaceAdmission: () => Effect.die(new Error("Unreadable workspace.")),
					}
		}),
	)

const inWorld = async (
	body: (call: Call) => Effect.Effect<void>,
	admission: "readable" | "unreadable" = "readable",
): Promise<void> => {
	const base = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				yield* body((method, path, payload, headers = AUTH_HEADERS) =>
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
			}).pipe(Effect.provide(tenantsOf(admission)), Effect.scoped, Effect.provide(base.layer)),
		)
	} finally {
		await base.closeAll()
	}
}

const pause = (call: Call, workspace: string, reason?: string) =>
	call("POST", `/v1/workspaces/${workspace}`, {
		admission: { new_work: "paused", ...(reason === undefined ? {} : { reason }) },
	})
const resume = (call: Call, workspace: string) =>
	call("POST", `/v1/workspaces/${workspace}`, { admission: { new_work: "allowed" } })

it(
	"lets only the root key pause and resume a workspace, and records when and why",
	{ timeout: 30_000 },
	async () => {
		await inWorld((call) =>
			Effect.gen(function* () {
				const workspace = idOf((yield* call("POST", "/v1/workspaces", { name: "Alpha" })).body)
				const path = `/v1/workspaces/${workspace}`
				expect(admissionOf((yield* call("GET", path)).body)).toEqual({
					new_work: "allowed",
					reason: null,
					changed_at: null,
				})

				const key = yield* call("POST", "/v1/api_keys", { name: "alpha", workspace_id: workspace })
				const named = { ...AUTH_HEADERS, authorization: `Bearer ${secretOf(key.body)}` }
				expect((yield* pause(call, workspace)).status).toBe(200)
				expect((yield* resume(call, workspace)).status).toBe(200)
				const refused = yield* call("POST", path, { admission: { new_work: "paused" } }, named)
				expect(refused.status).toBe(403)
				expect((yield* call("POST", path, { name: "Renamed" }, named)).status).toBe(200)
				expect(admissionOf((yield* call("GET", path, undefined, named)).body).new_work).toBe(
					"allowed",
				)

				expect((yield* pause(call, workspace, "Not a code")).status).toBe(400)
				const pausedWorkspace = yield* pause(call, workspace, "maintenance")
				const paused = admissionOf(pausedWorkspace.body)
				expect(paused).toMatchObject({ new_work: "paused", reason: "maintenance" })
				expect(paused.changed_at).not.toBeNull()
				expect(admissionOf((yield* pause(call, workspace, "maintenance")).body)).toEqual(paused)
				const listed = yield* call("GET", "/v1/workspaces")
				expect(listed.body).toMatchObject({
					data: expect.arrayContaining([pausedWorkspace.body]),
				})
				expect(admissionOf((yield* resume(call, workspace)).body)).toMatchObject({
					new_work: "allowed",
					reason: null,
				})
			}),
		)
	},
)

it(
	"refuses every start of new work in a paused workspace only, and starts it again on resume",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call) =>
			Effect.gen(function* () {
				const prepare = (workspace: string) =>
					Effect.gen(function* () {
						const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
						const post = (path: string, payload?: unknown) => call("POST", path, payload, headers)
						const agent = idOf(
							(yield* post("/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
						)
						const environment_id = idOf((yield* post("/v1/environments", { name: "E" })).body)
						const session = { agent, environment_id }
						const graph = { start: "done", nodes: { done: { type: "end", result: "Done" } } }
						const automation = idOf((yield* post("/v1/automations", { name: "W", ...graph })).body)
						const ran = yield* post(`/v1/automations/${automation}/run`)
						expect(ran.status).toBe(201)
						const sessionId = idOf((yield* post("/v1/sessions", session)).body)
						const starts = (): ReadonlyArray<readonly [string, unknown?]> => [
							["/v1/sessions", { ...session, initial_events: [message("Start")] }],
							[`/v1/sessions/${sessionId}/events`, { events: [message("Go")] }],
							[`/v1/sessions/${sessionId}/runs`, { prompt: "Go" }],
							[`/v1/automations/${automation}/run`],
							[`/v1/automations/${automation}/run_with_input`, { input: { n: 1 } }],
							[`/v1/automation_runs/${idOf(ran.body)}/rerun`],
							["/v1/automations/test", { ...graph, trigger: { body: {} } }],
						]
						return { headers, post, session, sessionId, automation, starts }
					})
				const alpha = idOf((yield* call("POST", "/v1/workspaces", { name: "Alpha" })).body)
				const paused = yield* prepare(alpha)
				const open = yield* prepare(DEFAULT_WORKSPACE_ID)
				expect((yield* pause(call, alpha, "incident")).status).toBe(200)

				for (const [path, payload] of paused.starts()) {
					expect(yield* paused.post(path, payload), path).toMatchObject(PAUSED)
				}
				const session = `/v1/sessions/${paused.sessionId}`
				expect((yield* call("GET", session, undefined, paused.headers)).body).toMatchObject({
					status: "idle",
					turn: 0,
				})
				for (const [path, payload] of [
					["/v1/sessions", paused.session],
					[session, { title: "Kept" }],
					[`/v1/automations/${paused.automation}/pause`],
					[`/v1/automations/${paused.automation}/unpause`],
					[`${session}/archive`],
				] as const) {
					expect((yield* paused.post(path, payload)).status, path).toBeLessThan(300)
				}
				for (const [path, payload] of open.starts()) {
					expect((yield* open.post(path, payload)).status, path).toBeLessThan(300)
				}

				expect((yield* resume(call, alpha)).status).toBe(200)
				const again = yield* prepare(alpha)
				for (const [path, payload] of again.starts()) {
					expect((yield* again.post(path, payload)).status, path).toBeLessThan(300)
				}
				expect((yield* pause(call, DEFAULT_WORKSPACE_ID)).status).toBe(200)
				const [path, payload] = open.starts()[1] ?? [""]
				expect(yield* open.post(path, payload)).toMatchObject(PAUSED)
			}),
		)
	},
)

it(
	"starts nothing when the workspace's admission cannot be read",
	{ timeout: 30_000 },
	async () => {
		await inWorld(
			(call) =>
				Effect.gen(function* () {
					const agent = idOf(
						(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
					)
					const environment_id = idOf((yield* call("POST", "/v1/environments", { name: "E" })).body)
					const session = { agent, environment_id, initial_events: [message("Start")] }
					expect((yield* call("POST", "/v1/sessions", session)).status).toBe(500)
					expect((yield* call("GET", "/v1/sessions")).body).toMatchObject({ data: [] })
				}),
			"unreadable",
		)
	},
)
