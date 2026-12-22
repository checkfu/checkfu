import { extractLastUserText } from "@checkfu/pi/testing/pi"
import { expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

interface Issue {
	readonly id: string
	readonly agent_id: string
	readonly agent_version: number
	readonly error_type: string
	readonly status: string
	readonly resolution_note: string | null
	readonly occurrences: number
	readonly first_seen_at: string
	readonly last_seen_at: string
	readonly example_runs: ReadonlyArray<{ readonly run_id: string; readonly session_id: string }>
}
interface IssueList {
	readonly data: ReadonlyArray<Issue>
	readonly next_page: string | null
}

it.live(
	"opens one issue per agent version and error type on the third failure in a day, reopens a resolved one, and leaves an ignored one",
	() => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			if (text.includes("break")) {
				throw new Error("The provider is down.")
			}
			return makeAssistantReply(model, null, `Done: ${text}`, 10, 2)
		})
		return Effect.gen(function* () {
			const tenants = yield* TenantClient
			const entered = yield* Deferred.make<void>()
			const resume = yield* Deferred.make<void>()
			const { fetch: apiFetch } = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					forTenant: (workspace) => {
						const tenant = tenants.forTenant(workspace)
						return {
							...tenant,
							updateFailureIssue: (workspaceId, id, change) =>
								Effect.gen(function* () {
									if (change.status === "ignored") {
										yield* Deferred.succeed(entered, undefined)
										yield* Deferred.await(resume)
									}
									return yield* tenant.updateFailureIssue(workspaceId, id, change)
								}),
						}
					},
				}),
			)
			const call = <A>(method: string, path: string, body?: unknown) =>
				Effect.gen(function* () {
					const response = yield* sendRequest(apiFetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					})
					return {
						status: response.status,
						body: (yield* Effect.promise(() => response.json())) as A,
					}
				})
			const environment = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
				name: "Env",
			})
			const agentNamed = (name: string) =>
				Effect.map(
					call<{ readonly id: string }>("POST", "/v1/agents", { name, model: "gpt-4o-mini" }),
					({ body }) => body.id,
				)
			const support = yield* agentNamed("Support")
			const billing = yield* agentNamed("Billing")
			const session = (agent: string) =>
				Effect.map(
					call<{ readonly id: string }>("POST", "/v1/sessions", {
						agent,
						environment_id: environment.body.id,
					}),
					({ body }) => body.id,
				)
			const turns = new Map<string, number>()
			const say = (sessionId: string, text: string) =>
				Effect.gen(function* () {
					const turn = (turns.get(sessionId) ?? 0) + 1
					turns.set(sessionId, turn)
					yield* call("POST", `/v1/sessions/${sessionId}/events`, {
						events: [{ type: "user.message", content: [{ type: "text", text }] }],
					})
					yield* waitForSession(
						apiFetch,
						sessionId,
						(current) => current.status === "idle" && current.turn === turn,
						`turn ${turn} of ${sessionId} did not settle`,
					)
					yield* (yield* SessionClient).forSession(sessionId).flushTenantOutbox()
				})
			const issues = (query = "") =>
				Effect.map(call<IssueList>("GET", `/v1/issues${query}`), ({ body }) => body.data)

			const desk = yield* session(support)
			yield* say(desk, "hello")
			yield* say(desk, "break one")
			yield* say(desk, "break two")
			const other = yield* session(billing)
			yield* say(other, "break the bill")
			expect(yield* issues()).toEqual([])

			yield* say(desk, "break three")
			// The same run delivered again counts once.
			yield* (yield* SessionClient).forSession(desk).flushTenantOutbox()
			const [opened, ...rest] = yield* issues()
			expect(rest).toEqual([])
			expect(opened).toMatchObject({
				agent_id: support,
				agent_version: 1,
				error_type: expect.any(String),
				status: "open",
				resolution_note: null,
				occurrences: 3,
			})
			expect(opened?.example_runs.map((run) => run.run_id)).toEqual([
				`srun_${desk}_4`,
				`srun_${desk}_3`,
				`srun_${desk}_2`,
			])
			const id = opened?.id ?? ""
			expect((yield* call<Issue>("GET", `/v1/issues/${id}`)).body).toEqual(opened)

			const resolved = yield* call<Issue>("POST", `/v1/issues/${id}`, {
				status: "resolved",
				resolution_note: "Raised the provider timeout.",
			})
			expect(resolved.body).toMatchObject({
				status: "resolved",
				resolution_note: "Raised the provider timeout.",
			})
			expect(yield* issues("?status=open")).toEqual([])
			yield* say(desk, "break four")
			expect((yield* call<Issue>("GET", `/v1/issues/${id}`)).body).toMatchObject({
				status: "open",
				resolution_note: "Raised the provider timeout.",
				occurrences: 4,
			})

			const ignoring = yield* Effect.forkChild(
				call<Issue>("POST", `/v1/issues/${id}`, { status: "ignored" }),
			)
			yield* Deferred.await(entered)
			yield* call("POST", `/v1/issues/${id}`, { status: "open", resolution_note: "Newer edit" })
			yield* Deferred.succeed(resume, undefined)
			expect((yield* Fiber.join(ignoring)).body.resolution_note).toBe("Newer edit")
			yield* say(desk, "break five")
			expect((yield* call<Issue>("GET", `/v1/issues/${id}`)).body).toMatchObject({
				status: "ignored",
				occurrences: 5,
			})

			expect((yield* issues(`?agent_id=${support}&agent_version=1`)).map((one) => one.id)).toEqual([
				id,
			])
			expect(yield* issues(`?agent_id=${support}&agent_version=2`)).toEqual([])
			const unscoped = yield* call<{ readonly error: { readonly message: string } }>(
				"GET",
				"/v1/issues?agent_version=1",
			)
			expect(unscoped.status).toBe(400)
			expect(unscoped.body.error.message).toBe("Specify agent_id when filtering by agent_version.")
			expect(yield* issues(`?agent_id=${billing}`)).toEqual([])
			expect((yield* call("GET", "/v1/issues/iss_000000000000000000000000")).status).toBe(404)
			expect(
				(yield* call("POST", "/v1/issues/iss_000000000000000000000000", { status: "open" })).status,
			).toBe(404)
			yield* say(other, "break the bill again")
			yield* say(other, "break the bill a third time")
			const first = yield* call<IssueList>("GET", "/v1/issues?limit=1")
			expect(first.body.next_page).toMatch(/^[A-Za-z0-9._~:-]+$/u)
			const second = yield* call<IssueList>(
				"GET",
				`/v1/issues?limit=1&page=${first.body.next_page ?? ""}`,
			)
			expect(
				[...first.body.data, ...second.body.data].map((one) => one.agent_id).toSorted(),
			).toEqual([billing, support].toSorted())
			expect((yield* call("GET", "/v1/issues?page=nonsense")).status).toBe(400)
		}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll)))
	},
	90_000,
)
