import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { RewindRefused } from "./Rewindable.ts"
import type { Rewindable } from "./Rewindable.ts"

/**
 * What the deployer's tool asks of the deployment's objects (KIR-287), a list at a time: read where
 * each stands and the bookmark of the moment, or set each back to a bookmark. The tool, not this
 * call, keeps the order: it writes every bookmark outside the objects before any is set back.
 */
const Target = Schema.Struct({
	class: Schema.String,
	id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
	/** the name the object is addressed by, for a class that reads it from its id: Cloudflare lists only the hex id */
	name: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
})

export const RewindRequest = Schema.Union([
	/** The ids of named objects of one class, for the names given: matched against Cloudflare's listing. */
	Schema.Struct({
		phase: Schema.Literal("resolve"),
		class: Schema.String,
		names: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
			Schema.isMaxLength(200),
		),
	}),
	Schema.Struct({
		phase: Schema.Literal("marks"),
		at: Schema.Int,
		targets: Schema.Array(Target).check(Schema.isMaxLength(200)),
	}),
	Schema.Struct({
		phase: Schema.Literal("to"),
		/** ended after its answer, to start again at the bookmark: not when older code is to be deployed next */
		restart: Schema.optional(Schema.Boolean),
		targets: Schema.Array(
			Schema.Struct({ ...Target.fields, to: Schema.String.check(Schema.isMinLength(1)) }),
		).check(Schema.isMaxLength(200)),
	}),
])

export type RewindAnswer = {
	readonly class: string
	readonly id: string
	readonly ok: boolean
	readonly before?: string
	readonly to?: string
	readonly undo?: string
	readonly message?: string
	readonly name?: string | undefined
}

type Target = { readonly id: string; readonly name?: string | undefined }
type Stubs = Readonly<Record<string, (target: Target) => Rewindable>>
/** The id of a named object of a class, as Cloudflare lists it. */
type Named = Readonly<Record<string, (name: string) => string>>

const unknownClass = (target: { readonly class: string; readonly id: string }): RewindAnswer => ({
	class: target.class,
	id: target.id,
	ok: false,
	message: `No rewind for ${target.class}.`,
})

export const answerRewind =
	(stubs: Stubs, named: Named = {}) =>
	(request: typeof RewindRequest.Type): Effect.Effect<ReadonlyArray<RewindAnswer>> => {
		if (request.phase === "resolve") {
			const idOf = Object.hasOwn(named, request.class) ? named[request.class] : undefined
			return Effect.succeed(
				request.names.map((name): RewindAnswer =>
					idOf === undefined
						? {
								class: request.class,
								id: "",
								name,
								ok: false,
								message: `${request.class} is not named.`,
							}
						: { class: request.class, id: idOf(name), name, ok: true },
				),
			)
		}
		return Effect.forEach(
			request.targets,
			(target): Effect.Effect<RewindAnswer> => {
				const stub = Object.hasOwn(stubs, target.class) ? stubs[target.class] : undefined
				if (stub === undefined) {
					return Effect.succeed(unknownClass(target))
				}
				const fail = (refused: RewindRefused): RewindAnswer => ({
					class: target.class,
					id: target.id,
					ok: false,
					message: refused.message,
				})
				const object = stub({ id: target.id, name: target.name })
				return request.phase === "marks"
					? object.rewindMarks(request.at).pipe(
							Effect.map((marks): RewindAnswer => ({
								class: target.class,
								id: target.id,
								ok: true,
								...marks,
							})),
							Effect.catch((refused: RewindRefused) => Effect.succeed(fail(refused))),
						)
					: object.rewindTo((target as { readonly to: string }).to, request.restart ?? false).pipe(
							Effect.map(({ undo }): RewindAnswer => ({
								class: target.class,
								id: target.id,
								ok: true,
								undo,
							})),
							Effect.catch((refused: RewindRefused) => Effect.succeed(fail(refused))),
						)
			},
			{ concurrency: 8 },
		)
	}
