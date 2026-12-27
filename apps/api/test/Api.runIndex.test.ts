import { extractLastUserText } from "@checkfu/pi/testing/pi"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

interface RunItem {
	readonly id: string
	readonly session_id: string
	readonly agent_id: string
	readonly agent_version: number
	readonly turn: number
	readonly status: string
	readonly stop_reason: string | null
	readonly error_type: string | null
	readonly input_tokens: number
	readonly output_tokens: number
	readonly tool_calls: number
	readonly started_at: string | null
	readonly finished_at: string
}
interface RunGroup {
	readonly key: string | null
	readonly runs: number
	readonly completed: number
	readonly failed: number
}
interface RunList {
	readonly data: ReadonlyArray<RunItem>
	readonly next_page: string | null
	readonly groups?: ReadonlyArray<RunGroup>
}

it.live(
	"lists runs across sessions as their turns end, filtered by outcome and agent, grouped by error type, a page at a time",
	() => {
		// The test's engine has no usage recorder, which admits and settles each request of a real one.
		let recordRequest: Effect.Effect<unknown> = Effect.void
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			if (text.includes("break")) {
				throw new Error("The provider is down.")
			}
			await Effect.runPromise(recordRequest)
			return makeAssistantReply(model, null, `Done: ${text}`, 100_000, 20_000)
		})
		return Effect.gen(function* () {
			const { fetch: apiFetch } = yield* makeApiHandler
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
			const sessions = yield* SessionClient
			const turn = (agent: string, texts: ReadonlyArray<string>) =>
				Effect.gen(function* () {
					const session = yield* call<{ readonly id: string }>("POST", "/v1/sessions", {
						agent,
						environment_id: environment.body.id,
					})
					const stub = sessions.forSession(session.body.id)
					for (const [index, text] of texts.entries()) {
						const request_id = `req_${index}`
						recordRequest = Effect.andThen(
							stub.admitModelRequest({
								request_id,
								turn: index + 1,
								provider: "openai",
								model: "openai/gpt-4o-mini",
							}),
							stub.settleModelRequest({
								request_id,
								status: "settled",
								input_tokens: 100_000,
								output_tokens: 20_000,
								total_tokens: 120_000,
								cost_micro_usd: 27_000,
								priced: true,
							}),
						)
						const sent = yield* call("POST", `/v1/sessions/${session.body.id}/events`, {
							events: [{ type: "user.message", content: [{ type: "text", text }] }],
						})
						expect(sent.status).toBe(200)
						yield* waitForSession(
							apiFetch,
							session.body.id,
							(current) => current.status === "idle" && current.turn === index + 1,
							`turn ${index + 1} of ${text} did not settle`,
						)
					}
					// The session object sends its settled runs to the workspace when its outbox drains.
					yield* stub.flushTenantOutbox()
					return session.body.id
				})

			const first = yield* turn(support, ["hello", "break it"])
			const second = yield* turn(support, ["again"])
			const third = yield* turn(billing, ["break the bill"])

			const all = yield* call<RunList>("GET", "/v1/runs")
			expect(all.status).toBe(200)
			expect(all.body.data.map((run) => [run.session_id, run.turn, run.status])).toEqual([
				[third, 1, "failed"],
				[second, 1, "completed"],
				[first, 2, "failed"],
				[first, 1, "completed"],
			])
			expect(all.body.data[3]).toMatchObject({
				id: `srun_${first}_1`,
				agent_id: support,
				agent_version: 1,
				stop_reason: "end_turn",
				error_type: null,
				input_tokens: 100_000,
				output_tokens: 20_000,
				cost_micro_usd: 27_000,
				tool_calls: 0,
			})
			expect(all.body.data[3]?.started_at).not.toBeNull()
			expect(all.body.data[2]).toMatchObject({ stop_reason: "retries_exhausted" })
			expect(all.body.data[2]?.error_type).toEqual(expect.any(String))

			const failedSupport = yield* call<RunList>(
				"GET",
				`/v1/runs?status=failed&agent_id=${support}`,
			)
			expect(failedSupport.body.data.map((run) => [run.session_id, run.turn])).toEqual([[first, 2]])

			const errorType = all.body.data[2]?.error_type ?? ""
			const byError = yield* call<RunList>("GET", "/v1/runs?group_by=error_type")
			expect(byError.body.groups).toEqual([
				expect.objectContaining({ key: null, runs: 2, completed: 2, failed: 0 }),
				expect.objectContaining({ key: errorType, runs: 2, completed: 0, failed: 2 }),
			])
			const byAgent = yield* call<RunList>("GET", "/v1/runs?group_by=agent&status=completed")
			expect(byAgent.body.groups).toEqual([
				expect.objectContaining({ key: support, runs: 2, completed: 2 }),
			])

			const earliest = yield* call<RunList>("GET", "/v1/runs?status=failed&order=asc&limit=1")
			expect(earliest.body.data.map((run) => run.id)).toEqual([`srun_${first}_2`])
			const continuation = `/v1/runs?status=failed&page=${earliest.body.next_page ?? ""}`
			const laterFailures = yield* call<RunList>("GET", continuation)
			expect(laterFailures.body.data.map((run) => run.id)).toEqual([`srun_${third}_1`])
			expect(laterFailures.body.next_page).toBeNull()
			expect((yield* call("GET", `${continuation}&order=desc`)).status).toBe(400)

			const pageOne = yield* call<RunList>("GET", "/v1/runs?limit=3")
			expect(pageOne.body.data).toHaveLength(3)
			// a token is URL-safe, so it is sent as it came, like every other list's
			expect(pageOne.body.next_page).toMatch(/^[A-Za-z0-9._~:-]+$/u)
			const pageTwo = yield* call<RunList>(
				"GET",
				`/v1/runs?limit=3&page=${pageOne.body.next_page ?? ""}`,
			)
			expect(pageTwo.body.data.map((run) => run.id)).toEqual([`srun_${first}_1`])
			expect(pageTwo.body.next_page).toBeNull()
			expect((yield* call("GET", "/v1/runs?page=nonsense")).status).toBe(400)
			expect(yield* call("GET", "/v1/runs?agent_version=1")).toMatchObject({
				status: 400,
				body: { error: { message: "Specify agent_id when filtering by agent_version." } },
			})
			expect(
				yield* call("GET", "/v1/runs?from=2026-12-20T00:00:00Z&to=2026-12-19T00:00:00Z"),
			).toMatchObject({ status: 400, body: { error: { message: "from must not be after to." } } })
			const later = yield* call<RunList>(
				"GET",
				`/v1/runs?from=${encodeURIComponent(all.body.data[0]?.finished_at ?? "")}`,
			)
			expect(later.body.data.map((run) => run.session_id)).toEqual([third])

			// A turn settles after the workspace has answered the page read, before HTTP responds.
			const fresh = yield* agentNamed("Fresh")
			const tenants = yield* TenantClient
			const concurrent = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					forTenant: (workspace) => {
						const tenant = tenants.forTenant(workspace)
						return {
							...tenant,
							listRunIndex: (...args) =>
								Effect.tap(tenant.listRunIndex(...args), () => turn(fresh, ["hello"])),
						}
					},
				}),
			)
			const path = `/v1/runs?group_by=status&agent_id=${fresh}`
			const empty = yield* sendRequest(concurrent.fetch, {
				method: "GET",
				path,
				headers: AUTH_HEADERS,
			})
			expect(yield* Effect.promise(() => empty.json())).toMatchObject({ data: [], groups: [] })
			expect((yield* call<RunList>("GET", path)).body).toMatchObject({
				data: [{ agent_id: fresh, status: "completed" }],
				groups: [{ key: "completed", runs: 1 }],
			})
		}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll)))
	},
	60_000,
)
