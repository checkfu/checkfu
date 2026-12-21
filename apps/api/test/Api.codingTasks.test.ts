import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makePiDurableTestLayer,
	makeAssistantReply,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Reply<A> {
	readonly status: number
	readonly body: A
}

it("delegates one budgeted task on a stable branch and refuses conflicting retries", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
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
					task: "Update tests",
					mode: "patch",
					budget_micro_usd: 50_000,
				}
				const path = "/v1/coding_tasks"
				const created = yield* call<Task>("POST", path, request)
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
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})
