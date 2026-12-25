import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { answerProcessCall } from "../src/Workspace/ProcessCalls.ts"
import { runProcessTool } from "../src/Workspace/ProcessTools.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeLocalMachine } from "./helpers/LocalMachine.ts"

interface Output {
	readonly status: string
	readonly text: string
	readonly next: number
	readonly exit_code: number | null
}

describe("A session's processes from the API", () => {
	it("starts, reads and stops a process the agent sees too, and stops one at its time limit", async () => {
		const machine = makeLocalMachine()
		const signal = new AbortController().signal
		let started = 0
		const options = {
			workingDirectory: machine.workspace,
			newId: () => `p${String((started += 1)).padStart(12, "0")}`,
		}
		const { layer, closeAll } = makePiDurableTestLayer(
			(model) => Promise.resolve(makeAssistantReply(model, null, "ok", 1, 1)),
			{ processes: (call) => answerProcessCall(call, machine.run, options, signal) },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const base = `/v1/sessions/${session.id}/processes`
					const call = (method: string, path: string, body?: unknown, headers = AUTH_HEADERS) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(fetch, {
								method,
								path,
								headers,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: res.status,
								body: (yield* Effect.promise(() => res.json())) as unknown,
							}
						})
					const settled = (id: string, after: number) =>
						call("GET", `${base}/${id}/output?after=${after}`).pipe(
							Effect.map(({ body }) => body as Output),
							Effect.repeat({ until: (output) => output.status !== "running", times: 200 }),
						)

					const first = yield* call("POST", base, {
						command: String.raw`printf 'one\ntwo\n'; exit 3`,
					})
					expect(first).toEqual({
						status: 201,
						body: { type: "session_process_started", id: "p000000000001" },
					})
					const done = yield* settled("p000000000001", 0)
					expect(done).toMatchObject({
						status: "exited",
						exit_code: 3,
						text: "one\ntwo\n",
						next: 8,
						size: 8,
					})
					expect(yield* settled("p000000000001", 4)).toMatchObject({ text: "two\n", next: 8 })

					yield* call("POST", base, { command: "sleep 60\n# the server" })
					expect((yield* call("GET", base)).body).toEqual({
						data: [
							{
								type: "session_process",
								id: "p000000000001",
								command: String.raw`printf 'one\ntwo\n'; exit 3`,
								started_by: "api",
								status: "exited",
								exit_code: 3,
							},
							{
								type: "session_process",
								id: "p000000000002",
								command: "sleep 60 # the server",
								started_by: "api",
								status: "running",
								exit_code: null,
							},
						],
					})
					const listed = yield* Effect.promise(() =>
						runProcessTool(
							"process_list",
							{},
							machine.run,
							{ ...options, sleep: async () => {}, wake: async () => "held", sawEnd: () => {} },
							signal,
						),
					)
					expect(JSON.stringify(listed.content)).toContain(
						"p000000000002 | running | started by the user | sleep 60 # the server",
					)

					expect(yield* call("POST", `${base}/p000000000002/stop`)).toEqual({
						status: 200,
						body: { type: "session_process_stopped", id: "p000000000002" },
					})
					expect((yield* call("GET", `${base}/p000000000002/output`)).status).toBe(404)

					yield* call("POST", base, { command: "sleep 60", max_seconds: 1 })
					yield* Effect.sleep("1500 millis")
					expect(yield* settled("p000000000003", 0)).toMatchObject({
						status: "exited",
						exit_code: 124,
					})

					yield* call("POST", base, { command: "TOKEN=sk-one /bin/echo sk-two; echo sk-three" })
					yield* call("POST", base, { command: "TOKEN='a sk-four' echo sk-five" })
					const audit = (yield* call("GET", `/v1/audit?resource_id=${session.id}`)).body as {
						readonly data: ReadonlyArray<{
							readonly action: string
							readonly actor_id: string
							readonly detail: unknown
						}>
					}
					expect(JSON.stringify(audit)).not.toContain("sk-")
					expect(
						audit.data
							.filter(({ action }) => action === "session.process_started")
							.map(({ actor_id, detail }) => ({ actor_id, detail }))
							.toReversed(),
					).toEqual([
						{ actor_id: "root", detail: { process_id: "p000000000001", program: "printf" } },
						{ actor_id: "root", detail: { process_id: "p000000000002", program: "sleep" } },
						{ actor_id: "root", detail: { process_id: "p000000000003", program: "sleep" } },
						{ actor_id: "root", detail: { process_id: "p000000000004", program: "/bin/echo" } },
						{ actor_id: "root", detail: { process_id: "p000000000005", program: null } },
					])

					const token = (scopes: ReadonlyArray<string>) =>
						Effect.map(
							call("POST", `/v1/sessions/${session.id}/token`, { scopes }),
							({ body }) => ({
								authorization: `Bearer ${(body as { readonly token: string }).token}`,
							}),
						)
					expect(
						(yield* call("GET", base, undefined, yield* token(["processes:write"]))).status,
					).toBe(200)
					expect((yield* call("GET", base, undefined, yield* token(["events:read"]))).status).toBe(
						403,
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			machine.remove()
			await closeAll()
		}
	}, 20_000)
})
