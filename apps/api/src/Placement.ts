import type * as Cloudflare from "@alchemy.run/cloudflare"
import { callOnce } from "alchemy/Workers/ObjectHost"
import type { Namespace } from "alchemy/Workers/ObjectHost"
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

/** An object named by the id Cloudflare lists it under, as the deployer's recovery calls reach it. */
export const placedStubById =
	<Shape>(namespace: Cloudflare.DurableObject<Shape>, { locationHint }: Placement) =>
	(id: string): Cloudflare.DurableObjectStub<Shape> =>
		locationHint === undefined
			? namespace.get(namespace.idFromString(id))
			: namespace.get(namespace.idFromString(id), { locationHint })

/** The object a recovery call names: by its name where one is given, else by the id Cloudflare lists. */
export const placedStubByIdOrName =
	<Shape>(namespace: Cloudflare.DurableObject<Shape>, where: Placement) =>
	(target: {
		readonly id: string
		readonly name?: string | undefined
	}): Cloudflare.DurableObjectStub<Shape> =>
		target.name === undefined
			? placedStubById(namespace, where)(target.id)
			: placedStub(namespace, where)(target.name)

/** The id Cloudflare lists an object of this name under. */
export const placedIdOfName =
	<Shape>(namespace: Cloudflare.DurableObject<Shape>, { jurisdiction }: Placement) =>
	(name: string): string =>
		(jurisdiction === undefined ? namespace : namespace.jurisdiction(jurisdiction))
			.idFromName(name)
			.toString()

export const callPlacedObject = <A>(
	objects: Namespace,
	name: string,
	method: string,
	...args: ReadonlyArray<unknown>
): Effect.Effect<A> =>
	callOnce<A>(
		Effect.suspend(() => {
			const call = objects.getByName(name)[method]
			return call === undefined
				? Effect.die(new Error(`The object ${name} has no method ${method}.`))
				: call(...args)
		}),
	)
