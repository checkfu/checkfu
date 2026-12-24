import * as Effect from "effect/Effect"
import * as Option from "effect/Option"

/** The caller's trace id as a log field, when the call has one. */
export const traceField = Effect.map(Effect.option(Effect.currentParentSpan), (span) =>
	Option.match(span, { onNone: () => ({}), onSome: ({ traceId }) => ({ trace_id: traceId }) }),
)

type Answer = Effect.Effect<void> | Promise<void>
// SAFETY: the bridge that runs a method checks its answer; here one only passes through.
const isMethod = (value: unknown): value is (...args: ReadonlyArray<never>) => Answer =>
	typeof value === "function"

/**
 * Puts `fields` on every line an object logs: around its construction, whose context its alarms and
 * background work run with, and around each of its methods, which also log the caller's trace id.
 * `fields` is read when the object is built: while a deploy is planned, the object has no id yet.
 */
export const withObjectLogs =
	(fields: () => Readonly<Record<string, string | undefined>>) =>
	<Shape extends object, E, R>(instance: Effect.Effect<Shape, E, R>): Effect.Effect<Shape, E, R> =>
		Effect.suspend(() => {
			const ids = fields()
			return instance.pipe(
				Effect.map(
					(shape) =>
						new Proxy(shape, {
							get: (target, name: Extract<keyof Shape, string>) => {
								const member = target[name]
								if (!isMethod(member)) {
									return member
								}
								return (...args: ReadonlyArray<never>) => {
									const result = member(...args)
									return Effect.isEffect(result)
										? Effect.flatMap(traceField, (trace) =>
												Effect.annotateLogs(result, { ...ids, ...trace }),
											)
										: result
								}
							},
						}),
				),
				Effect.annotateLogs(ids),
			)
		})
