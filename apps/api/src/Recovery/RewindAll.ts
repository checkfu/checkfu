import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { RewindRefused } from "./Rewindable.ts"
import type { Rewindable } from "./Rewindable.ts"

/**
 * Takes every object of the deployment back to one moment (KIR-287). The deployer lists the objects
 * (Cloudflare lists each class's objects by id), and this drives them in three steps so that nothing
 * is set back until the way back is written outside every object:
 *
 *   1. every object says where it stands and where the moment was; one that cannot ends the call, and
 *      nothing has been touched;
 *   2. all of those are written to the bucket, under the run's own key;
 *   3. each object is set back, and the bookmarks that undo that are written beside the first.
 *
 * Objects that could not be set back are listed, with the rest done: running the call again for
 * just those, or taking the done ones back with the bookmarks, is the deployer's to choose.
 */
export const REWIND_NOTES = "rewind/"

export const RewindTarget = Schema.Struct({
	class: Schema.String,
	id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
})
export type RewindTarget = typeof RewindTarget.Type

export interface RewindPorts<E> {
	/** The object's rewind calls, or `undefined` for a class that has none. */
	readonly object: (target: RewindTarget) => Rewindable | undefined
	/** Writes to the bucket, as the deployment. */
	readonly note: (key: string, text: string) => Effect.Effect<void, E>
	/** How many objects are driven at once. */
	readonly concurrency?: number
}

export interface RewindReport {
	readonly run: string
	readonly done: number
	readonly failed: ReadonlyArray<{ readonly target: RewindTarget; readonly message: string }>
}

export class RewindNotDone extends Schema.TaggedError<
	RewindNotDone,
	{ readonly brand: unique symbol }
>()("RewindNotDone", { message: Schema.String }) {}

const key = (run: string, name: string) => `${REWIND_NOTES}${run}/${name}.json`

export const rewindAll = <E>(
	run: string,
	at: number,
	targets: ReadonlyArray<RewindTarget>,
	ports: RewindPorts<E>,
): Effect.Effect<RewindReport, RewindNotDone | E> =>
	Effect.gen(function* () {
		const concurrency = ports.concurrency ?? 8
		const found = targets.map((target) => ({ target, object: ports.object(target) }))
		const lacking = found.filter((one) => one.object === undefined)
		if (lacking.length > 0) {
			return yield* new RewindNotDone({
				message: `No rewind for: ${lacking.map((one) => one.target.class).join(", ")}. Nothing was changed.`,
			})
		}
		// 1. where each stands: reads only
		const marks = yield* Effect.forEach(
			found,
			({ target, object }) =>
				(object as Rewindable).rewindMarks(at).pipe(
					Effect.map((mark) => ({ target, object: object as Rewindable, ...mark })),
					Effect.mapError(
						(refused: RewindRefused) =>
							new RewindNotDone({
								message: `${target.class} ${target.id}: ${refused.message}. Nothing was changed.`,
							}),
					),
				),
			{ concurrency },
		)
		// 2. the way back, outside the objects, before any is touched
		yield* ports.note(
			key(run, "before"),
			JSON.stringify({
				at,
				objects: marks.map(({ target, before, to }) => ({ ...target, before, to })),
			}),
		)
		// 3. each one set back
		const settled = yield* Effect.forEach(
			marks,
			({ target, object, to }) =>
				object.rewindTo(to).pipe(
					Effect.map(({ undo }) => ({ target, undo, message: null })),
					Effect.catch((refused: RewindRefused) =>
						Effect.succeed({ target, undo: null, message: refused.message }),
					),
				),
			{ concurrency },
		)
		yield* ports.note(
			key(run, "undo"),
			JSON.stringify({
				objects: settled.flatMap(({ target, undo }) =>
					undo === null ? [] : [{ ...target, undo }],
				),
			}),
		)
		return {
			run,
			done: settled.filter((one) => one.undo !== null).length,
			failed: settled.flatMap(({ target, message }) =>
				message === null ? [] : [{ target, message }],
			),
		}
	})
