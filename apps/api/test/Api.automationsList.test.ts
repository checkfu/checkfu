import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import type { AutomationRunStub, AutomationStub } from "../src/Workflow/AutomationClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const Automation = Schema.Struct({ id: Schema.String, run_count: Schema.Int })
const AutomationPage = Schema.Struct({ data: Schema.Array(Automation) })
const Queued = Schema.Struct({ id: Schema.String })
const Run = Schema.Struct({ id: Schema.String })
const RunPage = Schema.Struct({ data: Schema.Array(Run) })

it("lists Automations and their runs with one object call for each", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	const calls: Array<string> = []
	const counted = <Stub extends AutomationStub | AutomationRunStub>(id: string, stub: Stub): Stub =>
		new Proxy(stub, {
			get: (target, method: Extract<keyof Stub, string>) => {
				calls.push(id)
				return target[method]
			},
		})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* AutomationClient
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(AutomationClient, {
						...client,
						forAutomation: (id) => counted(id, client.forAutomation(id)),
						forRun: (id) => counted(id, client.forRun(id)),
					}),
				)
				const send = (method: string, path: string, body?: unknown) =>
					sendRequest(fetch, {
						method,
						path,
						headers: { ...AUTH_HEADERS, "idempotency-key": crypto.randomUUID() },
						...(body === undefined ? {} : { body }),
					}).pipe(Effect.flatMap((response) => Effect.promise(() => response.json())))
				const ids: Array<string> = []
				for (const name of ["First", "Second", "Third"]) {
					const created = yield* send("POST", "/v1/automations", {
						name,
						start: "done",
						nodes: { done: { type: "end", result: name } },
					})
					ids.push((yield* Schema.decodeUnknownEffect(Automation)(created)).id)
				}
				calls.length = 0
				const listed = yield* send("GET", "/v1/automations")
				const { data } = yield* Schema.decodeUnknownEffect(AutomationPage)(listed)
				expect(data.map(({ id }) => id).toSorted()).toEqual(ids.toSorted())
				expect(calls.toSorted()).toEqual(ids.toSorted())

				const runs: Array<string> = []
				for (const id of ids) {
					const started = yield* send("POST", `/v1/automations/${id}/run`)
					runs.push((yield* Schema.decodeUnknownEffect(Queued)(started)).id)
				}
				calls.length = 0
				const history = yield* send("GET", "/v1/automation_runs")
				const listedRuns = yield* Schema.decodeUnknownEffect(RunPage)(history)
				expect(listedRuns.data.map(({ id }) => id).toSorted()).toEqual(runs.toSorted())
				expect(calls.filter((id) => runs.includes(id)).toSorted()).toEqual(runs.toSorted())
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})
