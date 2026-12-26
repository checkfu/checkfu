import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"

export const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
	Option.getOrUndefined(AsyncResult.value(result))

export const errorOf = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
	Option.getOrUndefined(AsyncResult.error(result))

/** A list's answer. An empty one is unknown once a later read failed, so that error stands alone. */
export const listOf = <A, E>(
	result: AsyncResult.AsyncResult<A, E>,
	rows: (value: A) => ReadonlyArray<unknown>,
) => {
	const value = valueOf(result)
	return value !== undefined && errorOf(result) !== undefined && rows(value).length === 0
		? undefined
		: value
}
