import { expect, test } from "vitest"
import { callChanges } from "./ObjectCalls.ts"

const release = (input: {
	readonly argument?: string
	readonly answer?: string
	readonly calls?: string
	readonly inferred?: string
	readonly provided?: string
}) =>
	new Map([
		[
			"apps/api/src/Memory.ts",
			`import * as Schema from "effect/Schema"
			export const Saved = Schema.Struct({ ${input.answer ?? "status: Schema.String, receipt: Schema.String"} })
			export const MemoryCalls = {
				memoryWrite: { args: Schema.Tuple([Schema.String]), result: Saved },
			}`,
		],
		[
			"apps/api/src/Api.ts",
			`import { MemoryCalls } from "./Memory.ts"
			export const Calls = { ...MemoryCalls ${input.calls ?? ""} } as const
			type Shape = { readonly [Method in keyof typeof Calls]: () => void }
			export class ApiWorker extends Cloudflare.Worker<ApiWorker, Shape>()("ApiWorker") {}`,
		],
		[
			"apps/api/src/Session.do.ts",
			`import type { Saved } from "./Memory.ts"
			interface SessionShape {
				readonly send: (input: { readonly ${input.argument ?? "text"}: string }) => Effect.Effect<typeof Saved.Type>
			}
			export class SessionDO extends Cloudflare.DurableObject<SessionDO, SessionShape>()("SessionDO") {}`,
		],
		[
			"apps/api/src/Channel.ts",
			`const channelObject = Effect.gen(function* () {
				const deliver = Effect.fnUntraced(function* (id: string) { return id })
				return { deliver ${input.inferred ?? ""} }
			})
			export const live = Effect.gen(function* () {
				yield* host.declare("Channels", yield* channelObject${input.provided ?? ""})
			})`,
		],
	])

const changesTo = (input: Parameters<typeof release>[0]) =>
	callChanges(release({}), release(input)).changes

test("reports nothing between a release and itself", () => {
	expect(changesTo({})).toEqual([])
})

test("reports an argument that was renamed", () => {
	expect(changesTo({ argument: "message" })).toEqual([
		"SessionDO.send argument 1.message is new",
		"SessionDO.send argument 1.text is gone",
	])
})

test("reports a field that an answer lost, through the names that lead to it", () => {
	expect(changesTo({ answer: "status: Schema.String" })).toEqual(["Saved.receipt is gone"])
})

test("reports a new method of a Worker and of an object without a written shape", () => {
	expect(
		changesTo({
			calls: ", wake: { args: Schema.Tuple([]), result: Schema.Void }",
			inferred: ", close: () => Effect.void",
		}),
	).toEqual(["ApiWorker.wake is new", "Channels.close is new"])
})

test("reads an object that is built with a service of its own", () => {
	const provided = ".pipe(Effect.provideService(Directory, directory))"
	expect(changesTo({ provided, inferred: ", close: () => Effect.void" })).toEqual([
		"Channels.close is new",
	])
})

test("names an answer it cannot read", () => {
	expect(callChanges(release({}), release({})).unread).toEqual(["Channels.deliver answer"])
})
