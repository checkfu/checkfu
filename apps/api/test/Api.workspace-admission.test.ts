import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { SessionId } from "@checkfu/domain/Session"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import { parseRunPosition } from "../src/Workflow/AutomationRunRecords.ts"
import { fireScheduleTick } from "../src/Workflow/AutomationScheduleFiring.ts"
import {
	firstWorkspaceDeletionStep,
	runWorkspaceDeletionStep,
} from "../src/Workspaces/WorkspaceDeletion.ts"
import type {
	WorkspaceDeletionServices,
	WorkspaceDeletionStep,
} from "../src/Workspaces/WorkspaceDeletion.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { forgottenReceipts } from "./helpers/ForgottenReceipts.ts"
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
) => Effect.Effect<{
	readonly status: number
	readonly body: unknown
	readonly repeat: string | null
}>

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
	body: (
		call: Call,
	) => Effect.Effect<void, never, AutomationClient | SessionClient | WorkspaceDeletionServices>,
	admission: "readable" | "unreadable" = "readable",
	beforeReply: () => Promise<void> = async () => {},
	options?: Parameters<typeof makePiDurableTestLayer>[1],
): Promise<void> => {
	const base = makePiDurableTestLayer(async (model) => {
		await beforeReply()
		return makeAssistantReply(model, null, "ok", 1, 1)
	}, options)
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
						return {
							status: res.status,
							body: yield* Effect.promise(() => res.json()),
							repeat: res.headers.get("x-should-retry"),
						}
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
					expect(yield* paused.post(path, payload), path).toMatchObject({
						status: 409,
						body: {
							error: {
								code: "workspace_paused",
								message: `Workspace ${alpha} is paused and is not starting new work. To resume it, send {"admission":{"new_work":"allowed"}} to POST /v1/workspaces/${alpha} with the root key.`,
							},
						},
					})
				}
				const session = `/v1/sessions/${paused.sessionId}`
				const decisions = [{ input: "Paid.", question: { type: "yes_no", ask: "Was it paid?" } }]
				for (const [path, payload] of [
					[`${session}/compact`, {}],
					["/v1/decisions", { decisions }],
				] as const) {
					expect(yield* paused.post(path, payload), path).toMatchObject(PAUSED)
					expect(
						(yield* open.post(path.replace(paused.sessionId, open.sessionId), payload)).body,
						path,
					).not.toMatchObject(PAUSED.body)
				}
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
	"stops a paused workspace's running turns and unsettled runs, for the root key only",
	{ timeout: 60_000 },
	async () => {
		let release = () => {}
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		try {
			await inWorld(
				(call) =>
					Effect.gen(function* () {
						const alpha = idOf((yield* call("POST", "/v1/workspaces", { name: "Alpha" })).body)
						const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: alpha }
						const post = (path: string, payload?: unknown) => call("POST", path, payload, headers)
						const statusOf = (path: string) =>
							Effect.map(
								call("GET", path, undefined, headers),
								(res) =>
									Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String }))(res.body)
										.status,
							)
						const until = (path: string, status: string) =>
							statusOf(path).pipe(
								Effect.filterOrFail((seen) => seen === status),
								Effect.retry({ times: 200, schedule: Schedule.spaced("20 millis") }),
								Effect.orDie,
							)
						const agent = idOf(
							(yield* post("/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
						)
						const environment_id = idOf((yield* post("/v1/environments", { name: "E" })).body)
						const automation = idOf(
							(yield* post("/v1/automations", {
								name: "W",
								start: "hold",
								nodes: {
									hold: { type: "wait", for: 600, then: { out: "done" } },
									done: { type: "end", result: "Done" },
								},
							})).body,
						)
						const run = `/v1/automation_runs/${idOf((yield* post(`/v1/automations/${automation}/run`)).body)}`
						const session = `/v1/sessions/${idOf((yield* post("/v1/sessions", { agent, environment_id })).body)}`
						yield* Effect.forkChild(post(`${session}/events`, { events: [message("Start")] }))
						yield* until(session, "running")
						// The session object's alarm, which this world does not fire, lists a running turn.
						yield* (yield* TenantClient).forTenant(alpha).recordListingRows(
							[
								{
									kind: "session",
									id: session.slice("/v1/sessions/".length),
									workspace_id: alpha,
									created_at: yield* Clock.currentTimeMillis,
									agent_id: null,
									status: 0,
									resource_created_at: null,
									resource_name_search: null,
									resource_name_version: null,
									session_agent_version: null,
									session_title_search: null,
									file_name_search: null,
									file_session_id: null,
									deployment_id: null,
									run_trigger: null,
									run_has_error: null,
									run_status: null,
									session_status: "running",
									session_status_seq: yield* Clock.currentTimeMillis,
									session_requires_action: 0,
								},
							],
							[],
						)
						const path = `/v1/workspaces/${alpha}`
						const stopBody = { admission: { new_work: "paused", stop_running_work: true } }
						expect(
							(yield* call("POST", path, {
								admission: { new_work: "allowed", stop_running_work: true },
							})).status,
						).toBe(400)
						expect((yield* pause(call, alpha, "incident")).status).toBe(200)
						expect(yield* statusOf(session)).toBe("running")
						const key = yield* call("POST", "/v1/api_keys", { name: "alpha", workspace_id: alpha })
						const named = { ...AUTH_HEADERS, authorization: `Bearer ${secretOf(key.body)}` }
						expect((yield* call("POST", path, stopBody, named)).status).toBe(403)

						const stopping = yield* Effect.forkChild(call("POST", path, stopBody))
						yield* Effect.sleep("6 seconds")
						release()
						const stopped = yield* Fiber.join(stopping)
						expect(stopped).toMatchObject({
							status: 200,
							body: {
								admission: { new_work: "paused", reason: null, stop: { status: "completed" } },
							},
						})
						yield* until(session, "idle")
						expect(
							JSON.stringify((yield* call("GET", `${session}/events`, undefined, headers)).body),
						).toContain('"user.interrupt"')
						yield* until(run, "cancelled")
						expect(
							(yield* call("GET", "/v1/audit?action=workspace.stop_requested", undefined, headers))
								.body,
						).toMatchObject({
							data: [{ actor_id: "root", resource_id: alpha }],
						})
						expect((yield* resume(call, alpha)).body).toMatchObject({
							admission: { new_work: "allowed", stop: null },
						})
					}),
				"readable",
				() => held,
			)
		} finally {
			release()
		}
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

const workspaceWith = (
	call: Call,
	graph: { readonly start: string; readonly nodes: Readonly<Record<string, Schema.JsonObject>> },
) =>
	Effect.gen(function* () {
		const workspace = WorkspaceId.make(
			idOf((yield* call("POST", "/v1/workspaces", { name: "Leaving" })).body),
		)
		const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
		const post = (path: string, payload?: unknown) => call("POST", path, payload, headers)
		const agent = idOf((yield* post("/v1/agents", { name: "A", model: "gpt-4o-mini" })).body)
		const environment_id = idOf((yield* post("/v1/environments", { name: "E" })).body)
		const created = yield* post("/v1/automations", { name: "W", agent, environment_id, ...graph })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		return { workspace, headers, post, agent, environment_id, automation: idOf(created.body) }
	})

interface OpenedHook {
	run: ((session: ReturnType<SessionClient["Service"]["forSession"]>) => Effect.Effect<void>) | null
}

/** Runs an effect once, when a session that was just opened is first read. */
const onceOpened = () => {
	const hook: OpenedHook = { run: null }
	const opened = new Set<string>()
	const wrapSessionClient = (client: SessionClient["Service"]): SessionClient["Service"] => ({
		forSession: (id) => {
			const session = client.forSession(id)
			return {
				...session,
				beginPublish: (input) =>
					Effect.tap(session.beginPublish(input), () => Effect.sync(() => opened.add(id))),
				getSnapshot: () =>
					Effect.suspend(() => {
						const run = opened.has(id) ? hook.run : null
						if (run === null) {
							return session.getSnapshot()
						}
						hook.run = null
						return Effect.andThen(run(session), session.getSnapshot())
					}),
			}
		},
	})
	return { hook, wrapSessionClient }
}

it("refuses a create whose workspace is paused before its first turn, and starts one turn when it is sent again", async () => {
	let replies = 0
	const { hook, wrapSessionClient } = onceOpened()
	await inWorld(
		(call) =>
			Effect.gen(function* () {
				const { workspace, headers, agent, environment_id } = yield* workspaceWith(call, {
					start: "done",
					nodes: { done: { type: "end", result: "Done" } },
				})
				const create = call(
					"POST",
					"/v1/sessions",
					{ agent, environment_id, initial_events: [message("Start")] },
					{ ...headers, "idempotency-key": "paused-create" },
				)
				hook.run = () => Effect.asVoid(pause(call, workspace))
				const refused = yield* create
				expect(refused).toMatchObject(PAUSED)
				expect(hook.run).toBeNull()
				const listed = yield* call("GET", "/v1/sessions", undefined, headers)
				const { data: opened } = yield* Schema.decodeUnknownEffect(
					Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
				)(listed.body).pipe(Effect.orDie)
				expect(opened).toHaveLength(1)
				expect(JSON.stringify(refused.body)).toContain(`Session ${opened[0]?.id} was created`)
				expect(yield* create).toMatchObject(PAUSED)
				expect(replies).toBe(0)

				expect((yield* resume(call, workspace)).status).toBe(200)
				const created = yield* create
				expect(created).toMatchObject({ status: 201, body: { status: "running", turn: 1 } })
				const session = SessionId.make(idOf(created.body))
				const runner = yield* SessionRunner
				expect(yield* runner.waitForTurnSettlement(session, 1, "10 seconds")).toMatchObject({
					settled: true,
				})
				expect(yield* create).toEqual(created)
				yield* pause(call, workspace)
				expect(yield* create).toEqual(created)
				expect(yield* runner.getSession(session, workspace)).toMatchObject({
					status: "idle",
					turn: 1,
				})
				expect(replies).toBe(1)
			}),
		"readable",
		async () => {
			replies += 1
		},
		{ wrapSessionClient },
	)
})

it.each([
	["its workspace is paused", "workspace_paused"],
	[
		"another message had the first turn and the session was archived",
		"The session was archived or deleted before it got the message.",
	],
] as const)("fails an agent step when %s before the step's first turn", async (reason, error) => {
	let replies = 0
	const { hook, wrapSessionClient } = onceOpened()
	await inWorld(
		(call) =>
			Effect.gen(function* () {
				const automations = yield* AutomationClient
				const { workspace, post, automation } = yield* workspaceWith(call, {
					start: "ask",
					nodes: {
						ask: {
							type: "agent",
							prompt: "Hi",
							then: { done: "answered", needs_action: "answered", error: "failed" },
						},
						answered: { type: "end", result: "Answered" },
						failed: { type: "end", result: "Failed" },
					},
				})
				hook.run =
					reason === "its workspace is paused"
						? () => Effect.asVoid(pause(call, workspace))
						: (session) =>
								Effect.gen(function* () {
									expect(
										yield* session.submitUserInput({
											runId: "run_of_another",
											expectedTenantId: workspace,
											inputId: "evt_of_another",
											text: "Another",
											images: [],
											maxPending: 1,
											eventPayload: message("Another"),
										}),
									).toMatchObject({ status: "started", turn: 1 })
									yield* session.archive()
								})
				const run = automations.forRun(
					idOf((yield* post(`/v1/automations/${automation}/run`)).body),
				)
				const ended = yield* run.getRun().pipe(
					Effect.repeat({
						until: (meta) => meta?.status !== "running" && meta?.status !== "waiting",
						times: 400,
						schedule: Schedule.spaced("5 millis"),
					}),
				)
				expect(hook.run).toBeNull()
				expect(ended?.status).toBe("completed")
				const { progress_json } = yield* run.getDetails()
				expect(progress_json).toContain(error)
				expect(progress_json).not.toContain("Answered")
				expect(replies).toBe(0)
			}),
		"readable",
		async () => {
			replies += 1
		},
		{ wrapSessionClient },
	)
})

it.each([
	["a create", "paused"],
	["a create", "full"],
	["a message to an agent", "paused"],
	["a message to an agent", "full"],
] as const)(
	"names the session that %s opened in a workspace that is %s, and says how to go on",
	async (request, state) => {
		const release = Promise.withResolvers<void>()
		const { hook, wrapSessionClient } = onceOpened()
		await inWorld(
			(call) =>
				Effect.gen(function* () {
					const { workspace, headers, post, agent, environment_id } = yield* workspaceWith(call, {
						start: "done",
						nodes: { done: { type: "end", result: "Done" } },
					})
					if (state === "full") {
						expect(
							(yield* call("POST", `/v1/workspaces/${workspace}`, {
								limits: { max_running_sessions: 1 },
							})).status,
						).toBe(200)
						const busy = yield* post("/v1/sessions", {
							agent,
							environment_id,
							initial_events: [message("Hold")],
						})
						expect(busy.status).toBe(201)
					}
					const known = yield* sessionIds(call, headers)
					const [path, body] =
						request === "a create"
							? ["/v1/sessions", { agent, environment_id, initial_events: [message("Start")] }]
							: [`/v1/agents/${agent}/message`, { input: "Start", wait: false }]
					const ask = (key: string | undefined) => {
						hook.run = state === "paused" ? () => Effect.asVoid(pause(call, workspace)) : null
						return call("POST", path, body, {
							...headers,
							...(key === undefined ? {} : { "idempotency-key": key }),
						})
					}
					for (const key of ["given", undefined]) {
						expect((yield* resume(call, workspace)).status).toBe(200)
						const before = yield* sessionIds(call, headers)
						const refused = yield* ask(key)
						expect(refused.status).toBe(state === "paused" ? 409 : 429)
						// A client repeats a 429 by itself. Without a key that opens another session.
						expect(refused.repeat).toBe(state === "full" && key === undefined ? "false" : null)
						const [opened, ...others] = (yield* sessionIds(call, headers)).filter(
							(id) => !before.includes(id),
						)
						expect(others).toEqual([])
						const text = JSON.stringify(refused.body)
						expect(text).toContain(`Session ${opened} was created`)
						expect(text).toContain(`POST /v1/sessions/${opened}/events`)
						expect(text.includes("with the same Idempotency-Key")).toBe(key !== undefined)
						expect(text).toContain("second session")
						if (key !== undefined) {
							const messageOf = ({ body }: typeof refused) =>
								Schema.decodeUnknownEffect(
									Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }),
								)(body).pipe(
									Effect.map(({ error }) => error.message),
									Effect.orDie,
								)
							const repeated = yield* ask(key)
							expect(repeated.status).toBe(refused.status)
							expect(yield* messageOf(repeated)).toBe(yield* messageOf(refused))
						}
					}
					expect(yield* sessionIds(call, headers)).toHaveLength(known.length + 2)
					release.resolve()
				}),
			"readable",
			() => (state === "full" ? release.promise : Promise.resolve()),
			{ wrapSessionClient },
		)
	},
)

const sessionIds = (call: Call, headers: Readonly<Record<string, string>>) =>
	call("GET", "/v1/sessions", undefined, headers).pipe(
		Effect.flatMap(({ body }) =>
			Schema.decodeUnknownEffect(
				Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
			)(body),
		),
		Effect.map(({ data }) => data.map(({ id }) => id)),
		Effect.orDie,
	)

it.each(["paused", "full"] as const)(
	"answers a repeated message with its turn in a workspace that is %s, though its receipt is gone",
	async (state) => {
		const release = Promise.withResolvers<void>()
		const { forget, wrapSessionClient } = forgottenReceipts()
		let replies = 0
		await inWorld(
			(call) =>
				Effect.gen(function* () {
					const { workspace, post, agent, environment_id } = yield* workspaceWith(call, {
						start: "done",
						nodes: { done: { type: "end", result: "Done" } },
					})
					const open = Effect.map(post("/v1/sessions", { agent, environment_id }), ({ body }) =>
						SessionId.make(idOf(body)),
					)
					const session = yield* open
					const say = (id: string, text: string) =>
						post(`/v1/sessions/${session}/events`, { events: [{ id, ...message(text) }] })
					const runner = yield* SessionRunner
					const first = yield* say("first", "First")
					expect(first.status).toBe(200)
					expect(yield* runner.waitForTurnSettlement(session, 1, "10 seconds")).toMatchObject({
						settled: true,
					})
					yield* (yield* SessionClient).forSession(session).flushTenantOutbox()
					if (state === "paused") {
						expect((yield* pause(call, workspace)).status).toBe(200)
					} else {
						expect(
							(yield* call("POST", `/v1/workspaces/${workspace}`, {
								limits: { max_running_sessions: 1 },
							})).status,
						).toBe(200)
						const busy = yield* post(`/v1/sessions/${yield* open}/events`, {
							events: [message("Hold")],
						})
						expect(busy.status).toBe(200)
					}
					forget()
					expect(yield* say("first", "First")).toMatchObject({
						status: 200,
						body: { data: [{ type: "user.message", turn: 1 }] },
					})
					expect((yield* say("second", "Second")).status).toBe(state === "paused" ? 409 : 429)
					expect(yield* runner.getSession(session, workspace)).toMatchObject({
						status: "idle",
						turn: 1,
					})
					// The other session's, when it holds the workspace's only place.
					expect(replies).toBeLessThanOrEqual(state === "full" ? 2 : 1)
				}).pipe(Effect.ensuring(Effect.sync(() => release.resolve()))),
			"readable",
			() => {
				replies += 1
				return replies > 1 ? release.promise : Promise.resolve()
			},
			{ wrapSessionClient },
		)
	},
)

it("keeps one copy of a waiting message that is repeated in a paused workspace, and does not bring back one that was taken back", async () => {
	const release = Promise.withResolvers<void>()
	const { forget, wrapSessionClient } = forgottenReceipts()
	await inWorld(
		(call) =>
			Effect.gen(function* () {
				const { workspace, headers, post, agent, environment_id } = yield* workspaceWith(call, {
					start: "done",
					nodes: { done: { type: "end", result: "Done" } },
				})
				const session = idOf((yield* post("/v1/sessions", { agent, environment_id })).body)
				const path = `/v1/sessions/${session}`
				const say = (id: string) =>
					post(`${path}/events`, { events: [{ id, ...message(id), while_running: "steer" }] })
				const waiting = Effect.gen(function* () {
					const { body } = yield* call("GET", `${path}/inputs`, undefined, headers)
					const { data } = yield* Schema.decodeUnknownEffect(
						Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
					)(body).pipe(Effect.orDie)
					return data.map(({ id }) => id)
				})
				expect((yield* post(`${path}/events`, { events: [message("Start")] })).status).toBe(200)
				expect((yield* say("withdrawn")).status).toBe(200)
				const [withdrawn] = yield* waiting
				expect(
					(yield* call("DELETE", `${path}/inputs/${withdrawn}`, undefined, headers)).status,
				).toBe(200)
				expect((yield* say("withdrawn")).status).toBe(200)
				expect(yield* waiting).toEqual([])

				expect((yield* say("behind")).status).toBe(200)
				const [input, ...others] = yield* waiting
				expect(others).toEqual([])
				forget()
				expect((yield* pause(call, workspace)).status).toBe(200)
				expect((yield* call("GET", `${path}/inputs`, undefined, headers)).body).toMatchObject({
					data: [{ id: input, can_steer: false }],
				})
				expect(yield* post(`${path}/inputs/${input}/steer`, {})).toMatchObject(PAUSED)
				expect(yield* say("behind")).toMatchObject({
					status: 200,
					body: { data: [{ queued: true, turn: 3 }] },
				})
				expect((yield* say("another")).status).toBe(409)
				expect(yield* waiting).toEqual([input])
			}).pipe(Effect.ensuring(Effect.sync(() => release.resolve()))),
		"readable",
		() => release.promise,
		{ wrapSessionClient },
	)
})

it.each(["archived", "terminated"] as const)(
	"refuses a repeated message that still waited when its session was %s, and answers one that ran",
	async (end) => {
		const release = Promise.withResolvers<void>()
		const { forget, wrapSessionClient } = forgottenReceipts()
		await inWorld(
			(call) =>
				Effect.gen(function* () {
					const { headers, post, agent, environment_id } = yield* workspaceWith(call, {
						start: "done",
						nodes: { done: { type: "end", result: "Done" } },
					})
					const session = SessionId.make(
						idOf((yield* post("/v1/sessions", { agent, environment_id })).body),
					)
					const say = (id: string, when = {}) =>
						post(`/v1/sessions/${session}/events`, { events: [{ id, ...message(id), ...when }] })
					const tomorrow = {
						scheduled_for: DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 1 })),
					}
					expect((yield* say("ran")).status).toBe(200)
					expect((yield* say("waited")).status).toBe(200)
					expect((yield* say("scheduled", tomorrow)).status).toBe(200)
					if (end === "archived") {
						expect(
							(yield* call("POST", `/v1/sessions/${session}/archive`, undefined, headers)).status,
						).toBe(200)
					} else {
						const stub = (yield* SessionClient).forSession(session)
						yield* stub.applyAction({ type: "archive" })
						expect(yield* stub.getSnapshot()).toMatchObject({
							state: { status: "terminated" },
							details: { archived: false },
						})
					}
					const refused = yield* say("never sent")
					expect(refused.status).toBeGreaterThanOrEqual(400)
					expect((yield* say("waited")).status).toBe(refused.status)
					expect((yield* say("scheduled", tomorrow)).status).toBe(refused.status)
					forget()
					expect((yield* say("waited")).status).toBe(refused.status)
					expect(yield* say("ran")).toMatchObject({
						status: 200,
						body: { data: [{ queued: false, turn: 1 }] },
					})
				}).pipe(Effect.ensuring(Effect.sync(() => release.resolve()))),
			"readable",
			() => release.promise,
			{ wrapSessionClient },
		)
	},
)

it.each(["message", "scheduled message", "system message"] as const)(
	"refuses a %s with the ID of an earlier event of another type, though its receipt is gone",
	async (kind) => {
		const { forget, wrapSessionClient } = forgottenReceipts()
		await inWorld(
			(call) =>
				Effect.gen(function* () {
					const { post, agent, environment_id } = yield* workspaceWith(call, {
						start: "done",
						nodes: { done: { type: "end", result: "Done" } },
					})
					const session = idOf((yield* post("/v1/sessions", { agent, environment_id })).body)
					const note = {
						type: "system.message",
						content: [{ type: "text", text: "Answer in French." }],
					}
					const hello = message("Hello")
					const scheduled = {
						...hello,
						scheduled_for: DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 1 })),
					}
					const send = (event: typeof note, id = "shared") =>
						post(`/v1/sessions/${session}/events`, { events: [{ id, ...event }] })
					const [earlier, later] =
						kind === "message"
							? [note, hello]
							: kind === "scheduled message"
								? [note, scheduled]
								: [hello, note]
					const reused = {
						status: 409,
						body: { error: { message: "Event id was already used for a different event." } },
					}
					expect((yield* send(hello, "first")).status).toBe(200)
					expect((yield* send(earlier)).status).toBe(200)
					expect((yield* send(later, "equal")).status).toBe(200)
					expect(yield* send(later)).toMatchObject(reused)
					forget()
					expect(yield* send(later)).toMatchObject(reused)
					expect((yield* send(earlier)).status).toBe(200)
					expect((yield* send(later, "equal")).status).toBe(200)
				}),
			"readable",
			undefined,
			{ wrapSessionClient },
		)
	},
)

const finishDeletion = (workspace: WorkspaceId) =>
	Effect.gen(function* () {
		let step: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(workspace)
		for (let pages = 0; step !== null && pages < 50; pages++) {
			step = yield* runWorkspaceDeletionStep(step)
		}
		expect((yield* (yield* TenantClient).directory.getWorkspace(workspace))?.status).toBe("erased")
	})

it("starts no scheduled run in a workspace that is being deleted, and does not try it again", async () => {
	await inWorld((call) =>
		Effect.gen(function* () {
			const { directory } = yield* TenantClient
			const { startRun } = yield* AutomationRunExecutor
			const { workspace, automation } = yield* workspaceWith(call, {
				start: "done",
				nodes: { done: { type: "end", result: "Done" } },
			})
			const at = yield* Clock.currentTimeMillis
			const tick = (scheduledAt: number) =>
				fireScheduleTick((input) =>
					Effect.tap(startRun(input), ({ status }) =>
						Effect.sync(() => {
							started.push(status)
						}),
					),
				)({
					automationId: automation,
					workspaceId: workspace,
					status: "active",
					scheduleJson: JSON.stringify({ type: "once", at: scheduledAt }),
					scheduledAt,
				})
			const started: Array<string> = []
			yield* tick(at - 1)
			yield* directory.beginWorkspaceErasure(workspace, false)
			expect(yield* tick(at)).toEqual({ type: "stop" })
			expect(started).toEqual(["started", "workspace_paused"])
			yield* finishDeletion(workspace)
		}),
	)
})

it("keeps a one-time run that comes due in a paused workspace and starts it once after the resume", async () => {
	await inWorld((call) =>
		Effect.gen(function* () {
			const { startRun } = yield* AutomationRunExecutor
			const { workspace, headers, automation } = yield* workspaceWith(call, {
				start: "done",
				nodes: { done: { type: "end", result: "Done" } },
			})
			const scheduledAt = yield* Clock.currentTimeMillis
			const tick = fireScheduleTick(startRun)({
				automationId: automation,
				workspaceId: workspace,
				status: "active",
				scheduleJson: JSON.stringify({ type: "once", at: scheduledAt }),
				scheduledAt,
			})
			const runs = Effect.map(
				call("GET", `/v1/automations/${automation}/runs`, undefined, headers),
				({ body }) =>
					Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Array(Schema.Unknown) }))(body).data
						.length,
			)
			expect((yield* pause(call, workspace)).status).toBe(200)
			expect(yield* tick).toMatchObject({ type: "arm", scheduledAt })
			expect(yield* runs).toBe(0)
			expect((yield* resume(call, workspace)).status).toBe(200)
			expect(yield* tick).toEqual({ type: "exhausted" })
			expect(yield* tick).toEqual({ type: "exhausted" })
			expect(yield* runs).toBe(1)
		}),
	)
})

it("ends the running turn of a workspace that is being deleted without starting its queued message", async () => {
	let release = () => {}
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	let replies = 0
	const published: Array<string> = []
	try {
		await inWorld(
			(call) =>
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const { workspace, post, agent, environment_id } = yield* workspaceWith(call, {
						start: "done",
						nodes: { done: { type: "end", result: "Done" } },
					})
					const session = SessionId.make(
						idOf((yield* post("/v1/sessions", { agent, environment_id })).body),
					)
					const runner = yield* SessionRunner
					const ids = { session_id: session, workspace_id: workspace }
					yield* runner.sendUserMessage({ ...ids, text: "One" })
					yield* Effect.suspend(() => Effect.succeed(replies)).pipe(
						Effect.repeat({ until: (seen) => seen === 1, schedule: Schedule.spaced("5 millis") }),
					)
					yield* runner.sendUserMessage({ ...ids, text: "Two" })
					const request = { ...ids, request_id: "req_1", model: "gpt-4o-mini" }
					expect(
						yield* runner.beginModelUsage({ ...request, turn: 1, provider: "openai" }),
					).toMatchObject({ allowed: true })
					yield* tenants.directory.beginWorkspaceErasure(workspace, false)
					yield* runner.settleModelUsage({
						...request,
						agent_id: agent,
						status: "settled",
						input_tokens: 1,
						output_tokens: 1,
						total_tokens: 2,
						cost_micro_usd: 10,
						priced: true,
					})
					release()
					expect(yield* runner.waitForTurnSettlement(session, 1, "10 seconds")).toMatchObject({
						settled: true,
						snapshot: { status: "idle", turn: 1, usage: { input_tokens: 1, output_tokens: 1 } },
					})
					yield* Effect.sleep("100 millis")
					yield* (yield* SessionClient).forSession(session).flushTenantOutbox()
					expect(replies).toBe(1)
					expect(yield* runner.getSession(session, workspace)).toMatchObject({ turn: 1 })
					expect(
						(yield* tenants.forTenant(workspace).listUsageLedgerRows({ workspace_id: workspace }))
							.totals.requests,
					).toBe(1)
					expect(published).toContain("session.status_idled")
					yield* finishDeletion(workspace)
				}),
			"readable",
			async () => {
				replies += 1
				await held
			},
			{ webhookPublicationCompleted: ({ event_type }) => published.push(event_type) },
		)
	} finally {
		release()
	}
})

it("opens no session for a run whose wait ends in a workspace that is being deleted", async () => {
	let replies = 0
	await inWorld(
		(call) =>
			Effect.gen(function* () {
				const { directory } = yield* TenantClient
				const automations = yield* AutomationClient
				const executor = yield* AutomationRunExecutor
				const { workspace, post, automation } = yield* workspaceWith(call, {
					start: "hold",
					nodes: {
						hold: { type: "wait", for: 600, then: { out: "ask" } },
						ask: {
							type: "agent",
							prompt: "Hi",
							then: { done: "done", needs_action: "done", error: "done" },
						},
						done: { type: "end", result: "Done" },
					},
				})
				const run = automations.forRun(
					idOf((yield* post(`/v1/automations/${automation}/run`)).body),
				)
				const waiting = yield* run.getDetails().pipe(
					Effect.map((details) => parseRunPosition(details.position_json).active_wait),
					Effect.repeat({
						until: (wait) => wait !== null && wait !== undefined,
						schedule: Schedule.spaced("5 millis"),
					}),
				)
				yield* directory.beginWorkspaceErasure(workspace, false)
				yield* executor.resumeAfterWait({
					runId: (yield* run.getRun())?.runId ?? "",
					waitId: waiting?.wait_id ?? "",
					resolution: "elapsed",
					timedOut: false,
				})
				const ended = yield* run.getRun().pipe(
					Effect.repeat({
						until: (meta) => meta?.status !== "running" && meta?.status !== "waiting",
						times: 400,
						schedule: Schedule.spaced("5 millis"),
					}),
				)
				expect(ended?.status).toBe("completed")
				expect((yield* run.getDetails()).progress_json).toContain("workspace_paused")
				expect(replies).toBe(0)
				yield* finishDeletion(workspace)
			}),
		"readable",
		async () => {
			replies += 1
		},
	)
})
