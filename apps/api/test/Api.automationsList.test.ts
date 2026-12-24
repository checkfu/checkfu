import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import type { AutomationStub } from "../src/Workflow/AutomationClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const Automation = Schema.Struct({ id: Schema.String, run_count: Schema.Int })
const AutomationPage = Schema.Struct({ data: Schema.Array(Automation) })

it("lists Automations with one object call for each", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	const calls: Array<string> = []
	const counted = (id: string, stub: AutomationStub): AutomationStub =>
		new Proxy(stub, {
			get: (target, method: keyof AutomationStub) => {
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
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})
