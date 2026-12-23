import type { AutomationResourceNode } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type MemoryWrite = Pick<
	Extract<AutomationResourceNode, { type: "memory"; action: "write" }>,
	"action" | "content" | "precondition"
>
type MemoryAction =
	| MemoryWrite
	| Pick<
			Extract<AutomationResourceNode, { type: "memory"; action: "delete" }>,
			"action" | "expected_content_sha256"
	  >

interface Run {
	readonly id: string
	readonly status: string
	readonly steps: ReadonlyArray<{ readonly exit: string; readonly output: { sha256: string } }>
}

interface Page<A> {
	readonly data: ReadonlyArray<A>
}

it("saves a version of every memory a workflow writes, so each can be read back and redacted", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "", 0, 0),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				let keys = 0
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path: `/v1${path}`,
							headers: { ...AUTH_HEADERS, "idempotency-key": `memory-history-${++keys}` },
							...(body === undefined ? {} : { body }),
						})
						const answer: unknown = yield* Effect.promise(() => response.json())
						expect(response.status, JSON.stringify(answer)).toBeLessThan(300)
						return answer as A
					})
				const store = yield* call<{ readonly id: string }>("POST", "/memory_stores", {
					name: "Notes",
				})
				const memories = `/memory_stores/${store.id}/memories`
				const step = (action: MemoryAction) =>
					Effect.gen(function* () {
						const automation = yield* call<{ readonly id: string }>("POST", "/automations", {
							name: `Memory step ${keys}`,
							start: "step",
							nodes: {
								step: {
									type: "memory",
									memory_store_id: store.id,
									path: "/notes.md",
									...action,
									then: { out: null, conflict: null, error: null },
								},
							},
						})
						const queued = yield* call<Run>("POST", `/automations/${automation.id}/run`)
						const run = yield* call<Run>("GET", `/automation_runs/${queued.id}`).pipe(
							Effect.repeat({
								while: ({ status }) => status === "queued" || status === "running",
								schedule: Schedule.spaced("5 millis"),
							}),
						)
						return { id: run.id, exit: run.steps[0]?.exit, output: run.steps[0]?.output }
					})
				const write = (content: string, precondition: MemoryWrite["precondition"]) =>
					step({ action: "write", content, precondition })
				const history = (id: string) =>
					Effect.map(
						call<Page<{ readonly id: string; readonly author: string }>>(
							"GET",
							`${memories}/${id}/versions`,
						),
						({ data }) => data,
					)

				const first = yield* write("one", { type: "absent" })
				const sha256 = first.output?.sha256 ?? ""
				const saved = { type: "content_sha256", content_sha256: sha256 } as const
				const second = yield* write("two", saved)
				expect([first.exit, second.exit]).toEqual(["out", "out"])

				const [memory] = (yield* call<Page<{ readonly id: string }>>("GET", memories)).data
				if (memory === undefined) {
					throw new Error("The workflow wrote no memory.")
				}
				const versions = yield* history(memory.id)
				expect(versions.map(({ author }) => author)).toEqual([
					`automation_run:${second.id}`,
					`automation_run:${first.id}`,
				])
				expect(
					yield* call("GET", `${memories}/${memory.id}/versions/${versions[1]?.id}`),
				).toMatchObject({ content: "one" })

				expect((yield* write("two", { type: "absent" })).exit).toBe("conflict")
				expect((yield* write("two", saved)).exit).toBe("conflict")
				expect(yield* history(memory.id)).toHaveLength(2)

				yield* call("POST", `${memories}/${memory.id}/redact`, { reason: "secret" })
				expect(yield* call("GET", `${memories}/${memory.id}`)).toMatchObject({
					content: "[redacted: secret]",
				})

				expect((yield* step({ action: "delete", expected_content_sha256: sha256 })).exit).toBe(
					"conflict",
				)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})
