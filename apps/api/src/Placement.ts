import type * as Cloudflare from "@alchemy.run/cloudflare"
import { callOnce } from "alchemy/Workers/ObjectHost"
import type { InstanceServices, Namespace } from "alchemy/Workers/ObjectHost"
import * as Effect from "effect/Effect"
import * as Config from "effect/Config"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export const JURISDICTION_ENV = "CHECKFU_JURISDICTION"
export const LOCATION_HINT_ENV = "CHECKFU_LOCATION_HINT"

const UNSET = Schema.Literal("")

export const Jurisdiction = Schema.Literals(["eu", "fedramp", "fedramp-high", "us"])

export const LocationHint = Schema.Literals([
	"wnam",
	"enam",
	"sam",
	"weur",
	"eeur",
	"apac",
	"apac-ne",
	"apac-se",
	"oc",
	"afr",
	"me",
])

export interface Placement {
	readonly jurisdiction?: typeof Jurisdiction.Type
	readonly locationHint?: typeof LocationHint.Type
}

const setOrNone = <A extends string>(value: Option.Option<A | "">): Option.Option<A> =>
	Option.flatMap(value, (set) => (set === "" ? Option.none() : Option.some(set)))

export const placement: Config.Config<Placement> = Config.all({
	jurisdiction: Config.option(Config.schema(Schema.Union([UNSET, Jurisdiction]), JURISDICTION_ENV)),
	locationHint: Config.option(
		Config.schema(Schema.Union([UNSET, LocationHint]), LOCATION_HINT_ENV),
	),
}).pipe(
	Config.map(({ jurisdiction, locationHint }) => ({
		...Option.match(setOrNone(jurisdiction), {
			onNone: () => ({}),
			onSome: (set) => ({ jurisdiction: set }),
		}),
		...Option.match(setOrNone(locationHint), {
			onNone: () => ({}),
			onSome: (set) => ({ locationHint: set }),
		}),
	})),
)

export const DEFAULT_STORAGE_SCOPE = "default"

export const storageScopeOf = ({ jurisdiction }: Placement): string =>
	jurisdiction ?? DEFAULT_STORAGE_SCOPE

export const storageScope: Config.Config<string> = Config.map(placement, storageScopeOf)

export const placedStub =
	<Shape>(namespace: Cloudflare.DurableObject<Shape>, { jurisdiction, locationHint }: Placement) =>
	(name: string): Cloudflare.DurableObjectStub<Shape> => {
		const inside = jurisdiction === undefined ? namespace : namespace.jurisdiction(jurisdiction)
		return locationHint === undefined
			? inside.getByName(name)
			: inside.getByName(name, { locationHint })
	}

/**
 * The object called still runs the release before, which lacks the method: for a while after a
 * deploy an object's code lags its caller's. Answered as a retryable 503.
 */
export class ObjectUpdating extends Schema.TaggedError<
	ObjectUpdating,
	{ readonly brand: unique symbol }
>()("ObjectUpdating", { method: Schema.String }) {}

export const isObjectUpdating = Schema.is(ObjectUpdating)

/** The platform lost a call to an object, by its own mark: the call may have run. */
export const isRetryableRpcFailure = Schema.is(
	Schema.TaggedStruct("RpcCallError", {
		cause: Schema.Struct({ retryable: Schema.Literal(true) }),
	}),
)

/** The platform refused a call because the object has too much to do. It may be marked retryable too. */
export const isOverloadedRpcFailure = Schema.is(
	Schema.TaggedStruct("RpcCallError", {
		cause: Schema.Struct({ overloaded: Schema.Literal(true) }),
	}),
)

const isRpcFailure = Schema.is(
	Schema.TaggedStruct("RpcCallError", { cause: Schema.Record(Schema.String, Schema.Unknown) }),
)

/** The platform's marks on a failed call to an object, as names for a log. */
export const rpcFailureMarks = (error: unknown): string | undefined => {
	if (!isRpcFailure(error)) {
		return undefined
	}
	const { cause } = error
	const marks = ["retryable", "overloaded", "remote", "durableObjectReset"]
	return marks.filter((mark) => cause[mark] === true).join(", ") || "none"
}

/**
 * What a call to a method the object's code lacks fails with: the platform's words for an object
 * whose methods are its class's, and alchemy's bridge's for one that dispatches by name.
 */
const RECEIVER_LACKS_METHOD = [
	/^The RPC receiver does not implement the method "(?<method>[^"]*)"\.$/u,
	/^Method "(?<method>[^"]*)" not found on Durable Object$/u,
]

const lackedMethod = (defect: unknown): string | undefined => {
	for (let current = defect; current instanceof Error; current = current.cause) {
		const { message } = current
		const method = RECEIVER_LACKS_METHOD.map(
			(pattern) => pattern.exec(message)?.groups?.method,
		).find((found) => found !== undefined)
		if (method !== undefined) {
			return method
		}
	}
	return undefined
}

/** Ends a call to an object as a defect, an `ObjectUpdating` one when the object lacks the method. */
export const orDieObjectUpdating = <A, E, R>(
	call: Effect.Effect<A, E, R>,
): Effect.Effect<A, never, R> =>
	call.pipe(
		Effect.orDie,
		Effect.catchDefect((defect) => {
			const method = lackedMethod(defect)
			return Effect.die(method === undefined ? defect : new ObjectUpdating({ method }))
		}),
	)

export const callPlacedObject = <A>(
	objects: Namespace,
	name: string,
	method: string,
	...args: ReadonlyArray<unknown>
): Effect.Effect<A> =>
	orDieObjectUpdating(
		callOnce<A>(
			Effect.suspend(() => {
				const call = objects.getByName(name)[method]
				return call === undefined ? Effect.die(new ObjectUpdating({ method })) : call(...args)
			}),
		),
	)

/** Calls the methods of a declared object by name, with the arguments and the answers its code has. */
export const placedObjectCalls =
	<
		Methods extends Readonly<
			Record<
				string,
				(...args: ReadonlyArray<never>) => Effect.Effect<unknown, never, InstanceServices>
			>
		>,
	>(
		objects: Namespace,
	) =>
	<Method extends keyof Methods & string>(
		name: string,
		method: Method,
		...args: Parameters<Methods[Method]>
	): Effect.Effect<Effect.Success<ReturnType<Methods[Method]>>> =>
		callPlacedObject(objects, name, method, ...args)
