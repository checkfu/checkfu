import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	extractLastUserText,
	extractSystemText,
	makePiDurableTestLayer,
	makeAssistantReply,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

interface Reply<A> {
	readonly status: number
	readonly body: A
}

it("delegates one budgeted task on a stable branch and refuses conflicting retries", async () => {
	let prompt = ""
	const world = makePiDurableTestLayer(async (model, context) => {
		prompt = extractSystemText(context)
		return makeAssistantReply(model, null, "Done", 1, 1)
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown, key = "coding-one") =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers:
								path === "/v1/coding_tasks"
									? { ...AUTH_HEADERS, "idempotency-key": key }
									: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				type Task = { id: string; branch: string; status: string; mode: string }
				const agent = yield* call<{ id: string }>("POST", "/v1/agents", {
					name: "Coder",
					model: "gpt-4o-mini",
				})
				const request = {
					agent: agent.body.id,
					repository: "https://github.com/acme/api",
					checkout: { type: "pull_request", number: 12 },
					task: "Update tests",
					mode: "patch",
					budget_micro_usd: 50_000,
				}
				const path = "/v1/coding_tasks"
				const created = yield* call<Task>("POST", path, {
					...request,
					repository: `${request.repository}.git`,
				})
				expect(created.status, JSON.stringify(created.body)).toBe(201)
				const id = created.body.id
				expect(created.body).toMatchObject({ branch: "checkfu/" + id, mode: "patch" })
				const retry = yield* call<Task>("POST", path, request)
				expect(retry.body.id).toBe(id)
				expect((yield* call("POST", path, { ...request, source_task: id })).status).toBe(409)
				expect(
					(yield* call(
						"POST",
						path,
						{ ...request, source_task: id, repository: "https://github.com/acme/other" },
						"other-repo",
					)).status,
				).toBe(400)
				expect(
					(yield* call("POST", path, { ...request, source_task: id }, "missing-checkout")).status,
				).toBe(409)
				expect((yield* call("POST", path, { ...request, task: "Changed" })).status).toBe(409)
				expect((yield* call("POST", path, { ...request, mode: "pr" })).status).toBe(400)
				expect((yield* call("GET", path + "/" + id)).body).toMatchObject({
					id,
					branch: "checkfu/" + id,
				})
				expect((yield* call("GET", path + "/" + id + "/artifacts?kind=patch")).body).toEqual({
					data: [],
				})
				expect((yield* call("GET", "/v1/sessions/" + id)).body).toMatchObject({
					model_spend_limit_micro_usd: 50_000,
					resources: [{ access: "read_only", mount_path: "/workspace/repository" }],
				})
				yield* waitForSession(fetch, id, ({ status }) => status === "idle")
				expect(prompt).toContain(
					`based on pull request #12, task branch ${created.body.branch}, read-only: pushing is refused`,
				)
				expect(prompt).not.toContain("local branch pull/12")
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("reads a task from the first turn that ran when the turn before it was taken back", async () => {
	const busy = Promise.withResolvers<void>()
	const world = makePiDurableTestLayer(async (model, context) => {
		if (extractLastUserText(context) === "busy") {
			await busy.promise
		}
		return makeAssistantReply(model, null, "Tests: passed", 1, 1)
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					sendRequest(fetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					}).pipe(Effect.flatMap((response) => Effect.promise(() => response.text())))
				const send = (id: string, text: string, actor: string) =>
					call("POST", `/v1/sessions/${id}/events`, {
						events: [
							{
								type: "user.message",
								content: [{ type: "text", text }],
								actor,
								admission: "queue",
							},
						],
					})
				yield* call("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, {
					limits: { max_running_sessions: 1 },
				})
				const running = yield* createIdleSession(fetch)
				yield* send(running.id, "busy", "alice")
				const agent = JSON.parse(
					yield* call("POST", "/v1/agents", { name: "Coder", model: "gpt-4o-mini" }),
				) as { readonly id: string }
				const refused = yield* call("POST", "/v1/coding_tasks", {
					agent: agent.id,
					repository: "https://github.com/acme/api",
					task: "Update tests",
					mode: "patch",
					budget_micro_usd: 50_000,
				})
				const id = /sess_[a-z0-9]+/u.exec(refused)?.[0] ?? refused
				const store = world.sessionClient.storeFor(id)
				yield* send(id, "taken back", "alice")
				const [first] = store.listPendingInputs()
				yield* send(id, "kept", "bob")
				yield* send(id, "last", "alice")
				yield* call("DELETE", `/v1/sessions/${id}/inputs/${first?.inputId}`)
				const [base, head] = ["a".repeat(40), "b".repeat(40)]
				world
					.workspaceFiles(id)
					.set(`/mnt/session/outputs/coding-${base}-${head}.patch`, "Subject: change")
				busy.resolve()
				yield* waitForSession(fetch, running.id, ({ status }) => status === "idle")
				let at = yield* Clock.currentTimeMillis
				yield* Effect.promise(async () => {
					at += 10_000
					for (const session of [running.id, id]) {
						await world.sessionClient.controllerFor(session).fireAlarm(at)
					}
				}).pipe(
					Effect.repeat({
						until: () => store.getState().turn === 3 && store.getState().status === "idle",
						schedule: Schedule.spaced("50 millis"),
						times: 100,
					}),
				)
				expect(world.workspaceCalls.filter((entry) => entry.startsWith(`prepare ${id}`))).toEqual([
					`prepare ${id} 2 first`,
					`prepare ${id} 3`,
				])
				expect(JSON.parse(yield* call("GET", `/v1/coding_tasks/${id}`))).toMatchObject({
					status: "completed",
					artifacts: "available",
					tests_passed: true,
					base,
					head,
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		busy.resolve()
		await world.closeAll()
	}
}, 30_000)

it.each([
	{ limit: "budget", budget_micro_usd: 1, toolLimit: false },
	{ limit: "limit of tool calls", budget_micro_usd: 50_000, toolLimit: true },
])(
	"calls the change of a task that its $limit stopped pending until it is saved",
	async ({ budget_micro_usd, toolLimit }) => {
		const saving = Promise.withResolvers<void>()
		const world = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Done", 1, 1),
			{ metered: true, toolLimitReached: () => toolLimit },
		)
		const [base, head] = ["a".repeat(40), "b".repeat(40)]
		world.setBeforeOutputsList(async (session) => {
			await saving.promise
			world
				.workspaceFiles(session)
				.set(`/mnt/session/outputs/coding-${base}-${head}.diff`, "change")
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}).pipe(
							Effect.flatMap((response) =>
								Effect.promise(
									async () =>
										JSON.parse(await response.text()) as {
											readonly id: string
											readonly status: string
											readonly artifacts: string
										},
								),
							),
						)
					const agent = yield* call("POST", "/v1/agents", { name: "Coder", model: "gpt-4o-mini" })
					const { id } = yield* call("POST", "/v1/coding_tasks", {
						agent: agent.id,
						repository: "https://github.com/acme/api",
						task: "Update tests",
						mode: "patch",
						budget_micro_usd,
					})
					const task = (until: (task: { status: string; artifacts: string }) => boolean) =>
						call("GET", `/v1/coding_tasks/${id}`).pipe(
							Effect.repeat({ until, schedule: Schedule.spaced("20 millis"), times: 250 }),
						)
					expect(yield* task(({ status }) => status === "stopped")).toMatchObject({
						status: "stopped",
						artifacts: "pending",
					})
					const minutesLater = (minutes: number) =>
						Effect.clockWith((clock) => {
							const at = () => clock.currentTimeMillisUnsafe() + minutes * 60_000
							return Effect.provideService(call("GET", `/v1/coding_tasks/${id}`), Clock.Clock, {
								currentTimeMillisUnsafe: at,
								currentTimeMillis: Effect.sync(at),
								currentTimeNanosUnsafe: () => BigInt(at()) * 1_000_000n,
								currentTimeNanos: Effect.sync(() => BigInt(at()) * 1_000_000n),
								monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
								monotonicTimeNanos: clock.monotonicTimeNanos,
								sleep: (duration) => clock.sleep(duration),
							})
						})
					expect(yield* minutesLater(3)).toMatchObject({ artifacts: "pending" })
					expect(yield* minutesLater(5)).toMatchObject({ artifacts: "none" })
					saving.resolve()
					expect(yield* task(({ artifacts }) => artifacts !== "pending")).toMatchObject({
						status: "stopped",
						artifacts: "available",
						base,
						head,
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			saving.resolve()
			await world.closeAll()
		}
	},
	30_000,
)
