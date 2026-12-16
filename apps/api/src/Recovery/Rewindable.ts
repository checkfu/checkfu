import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

/**
 * Taking a Durable Object's database back to a moment, from the thirty days Cloudflare keeps.
 * The platform only allows it from inside the object, so each SQLite-backed class carries the
 * two calls below, and a deployer-only route (see RewindAll) drives them for every object. The
 * two are separate so the caller can write down where each object stood, to a place outside it,
 * before any of them is set back.
 */
export const REWIND_KEPT_FOR_MS = 30 * 24 * 60 * 60 * 1000

export class RewindRefused extends Schema.TaggedError<
	RewindRefused,
	{ readonly brand: unique symbol }
>()("RewindRefused", { message: Schema.String }) {}

/** What a Durable Object's storage offers: Cloudflare's point-in-time recovery calls. */
export interface RewindStorage {
	readonly getCurrentBookmark: () => Promise<string>
	readonly getBookmarkForTime: (time: number) => Promise<string>
	/** Goes back to this bookmark when the object next starts; answers the bookmark that undoes that. */
	readonly onNextSessionRestoreBookmark: (bookmark: string) => Promise<string>
}

/** The native object state, as far as a rewind uses it. */
export interface RewindState {
	readonly storage: RewindStorage
	readonly abort: (reason?: string) => void
	readonly waitUntil: (promise: Promise<unknown>) => void
}

/** Where an object stands, and the bookmark of the moment asked for. */
export interface RewindMarks {
	readonly before: string
	readonly to: string
}

/** What a class that carries its own rewind offers, to the route that drives it. */
export interface Rewindable {
	/** Reads only: where the object stands now, and the bookmark of `at`. */
	readonly rewindMarks: (at: number) => Effect.Effect<RewindMarks, RewindRefused>
	/**
	 * Sets the object back to `to` when it next starts, and answers the bookmark that undoes it. With
	 * `restart` it is ended after its answer so it starts again at once; without, it runs on until
	 * the next deploy ends it. The restore is made as the object starts, and code that opens it
	 * then migrates it: so to go back to older code, set each object back without a restart and
	 * deploy the older code at once, which ends them, and they start on it.
	 */
	readonly rewindTo: (
		to: string,
		restart?: boolean,
	) => Effect.Effect<{ readonly undo: string }, RewindRefused>
}

/** How long an object is given to answer before it is ended, so that it starts again at the bookmark. */
export const RESTART_AFTER = "1 second"

const refused = (what: string) => (cause: unknown) =>
	new RewindRefused({
		message: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
	})

export const rewindable = (state: RewindState): Rewindable => ({
	rewindMarks: (at) =>
		Effect.gen(function* () {
			const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
			if (!Number.isFinite(at) || at >= now || at < now - REWIND_KEPT_FOR_MS) {
				return yield* new RewindRefused({
					message: "Only a moment in the last thirty days can be gone back to",
				})
			}
			const before = yield* Effect.tryPromise({
				try: () => state.storage.getCurrentBookmark(),
				catch: refused("The database's place could not be read"),
			})
			const to = yield* Effect.tryPromise({
				try: () => state.storage.getBookmarkForTime(at),
				catch: refused("That moment has no bookmark"),
			})
			return { before, to }
		}),
	rewindTo: (to, restart = false) =>
		Effect.gen(function* () {
			const undo = yield* Effect.tryPromise({
				try: () => state.storage.onNextSessionRestoreBookmark(to),
				catch: refused("The database could not be set back"),
			})
			if (restart) {
				// ended once its answer has gone: ending it ends every request it holds
				const run = Effect.runPromiseWith(yield* Effect.context<never>())
				state.waitUntil(
					run(
						Effect.sleep(RESTART_AFTER).pipe(
							Effect.andThen(
								Effect.sync(() => state.abort("rewind: the object starts again at its bookmark")),
							),
						),
					),
				)
			}
			return { undo }
		}),
})

/**
 * Gives an object's implementation the two rewind calls, beside the ones it has. Its outer effect is
 * run once for the object (with its state to hand), the inner one for each start.
 */
export const withRewind = <S, E1, R1, E2, R2>(
	implementation: Effect.Effect<Effect.Effect<S, E2, R2>, E1, R1>,
): Effect.Effect<Effect.Effect<S & Rewindable, E2, R2>, E1, R1 | Cloudflare.DurableObjectState> =>
	Effect.map(Effect.all([Cloudflare.DurableObjectState, implementation]), ([state, inner]) =>
		Effect.map(inner, (shape) => ({ ...shape, ...rewindable(state.raw) })),
	)
