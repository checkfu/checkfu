import type * as Brand from "effect/Brand"
import type * as DateTime from "effect/DateTime"
import type * as Effect from "effect/Effect"
import type * as HttpApiClient from "effect/http-api/HttpApiClient"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import * as SchemaAST from "effect/SchemaAST"
import type * as Stream from "effect/Stream"
import type { CheckfuApi, CheckfuHttpApiClient, SessionStreamEvent } from "./Api.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import type { ApiSseError, UnknownSessionEvent } from "./Sse.ts"
import { revealSecret } from "./SecretValue.ts"
import type { Secret } from "./SecretValue.ts"

export type IsoDateTimes<T> = T extends DateTime.Utc
	? string
	: T extends Brand.Brand<infer _K>
		? T extends string
			? string
			: T extends number
				? number
				: T
		: T extends string | number | boolean | null | undefined | symbol | bigint
			? T
			: T extends Uint8Array
				? Uint8Array
				: T extends ReadonlyArray<infer U>
					? ReadonlyArray<IsoDateTimes<U>>
					: T extends object
						? { readonly [K in keyof T]: IsoDateTimes<T[K]> }
						: T

type RequiredKeysOf<T> = {
	[K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K
}[keyof T]

type OptionalKeysOf<T> = {
	[K in keyof T]-?: Record<never, never> extends Pick<T, K> ? K : never
}[keyof T]

export type RelaxOptionalProps<T> = [T] extends [never]
	? never
	: T extends object
		? { readonly [K in RequiredKeysOf<T>]: T[K] } & {
				readonly [K in OptionalKeysOf<T>]?: T[K] | undefined
			}
		: T

type OpaqueBodyValue =
	| DateTime.DateTime
	| Redacted.Redacted<unknown>
	| ArrayBufferView
	| ArrayBuffer
	| Date
	| URL

export type RelaxOptionalBody<T> =
	T extends Redacted.Redacted<infer Value>
		? Value extends string
			? string | Secret | T
			: T
		: T extends Brand.Brand<infer _Keys>
			? T extends string
				? string
				: T extends number
					? number
					: T
			: T extends OpaqueBodyValue
				? T
				: Schema.Json extends T
					? T
					: T extends ReadonlyArray<unknown>
						? { [K in keyof T]: RelaxOptionalBody<T[K]> }
						: T extends object
							? string extends keyof T
								? T
								: number extends keyof T
									? T
									: { readonly [K in RequiredKeysOf<T>]: RelaxOptionalBody<T[K]> } & {
											readonly [K in OptionalKeysOf<T>]?: RelaxOptionalBody<T[K]> | undefined
										}
							: T

/**
 * A request body as plain JSON values: timestamps as ISO 8601 strings, IDs as strings, and secret
 * fields as a string or a `secret()`.
 */
export type WireInput<T> =
	T extends Redacted.Redacted<infer Value>
		? Value extends string
			? string | Secret
			: T
		: T extends DateTime.DateTime
			? string
			: T extends Brand.Brand<infer _Keys>
				? T extends string
					? string
					: T extends number
						? number
						: T
				: T extends string | number | boolean | null | undefined | bigint
					? T
					: T extends ArrayBufferView | ArrayBuffer | Date | URL
						? T
						: Schema.Json extends T
							? T
							: T extends ReadonlyArray<unknown>
								? { [K in keyof T]: WireInput<T[K]> }
								: T extends object
									? string extends keyof T
										? { readonly [K in keyof T]: WireInput<T[K]> }
										: number extends keyof T
											? { readonly [K in keyof T]: WireInput<T[K]> }
											: { readonly [K in RequiredKeysOf<T>]: WireInput<T[K]> } & {
													readonly [K in OptionalKeysOf<T>]?: WireInput<T[K]> | undefined
												}
									: T

const isPlainObject = <T extends object>(value: T): boolean => {
	const proto = Reflect.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

const withoutUndefinedKeys = <T>(value: T): T => {
	if (typeof value !== "object" || value === null) {
		return value
	}
	if (Array.isArray(value)) {
		return value.map((item: T) => withoutUndefinedKeys(item)) as T
	}
	if (!isPlainObject(value)) {
		return value
	}
	const entries: ReadonlyArray<readonly [string, T]> = Object.entries(value as Record<string, T>)
	return Object.fromEntries(
		entries.flatMap(([key, field]) =>
			field === undefined ? [] : [[key, withoutUndefinedKeys(field)] as const],
		),
	) as T
}

export const dropUndefinedKeys = <T>(body: RelaxOptionalBody<T>): T =>
	withoutUndefinedKeys(body) as T

const isRedactedAst = (ast: SchemaAST.AST): boolean => {
	if (!SchemaAST.isDeclaration(ast)) {
		return false
	}
	const representation = ast.annotations?.["representation"]
	return (
		typeof representation === "object" &&
		representation !== null &&
		"id" in representation &&
		representation.id === "effect/schema/Redacted"
	)
}

const holdsSecret = (ast: SchemaAST.AST, seen: Set<SchemaAST.AST> = new Set()): boolean => {
	if (seen.has(ast)) {
		return false
	}
	seen.add(ast)
	switch (ast._tag) {
		case "Declaration":
			return isRedactedAst(ast)
		case "Suspend":
			return holdsSecret(ast.thunk(), seen)
		case "Union":
			return ast.types.some((member) => holdsSecret(member, seen))
		case "Objects":
			return (
				ast.propertySignatures.some((property) => holdsSecret(property.type, seen)) ||
				ast.indexSignatures.some((index) => holdsSecret(index.type, seen))
			)
		case "Arrays":
			return [...ast.elements, ...ast.rest].some((element) => holdsSecret(element, seen))
		default:
			return false
	}
}

const literalsOf = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.LiteralValue> | undefined => {
	if (SchemaAST.isLiteral(ast)) {
		return [ast.literal]
	}
	if (SchemaAST.isUnion(ast) && ast.types.every(SchemaAST.isLiteral)) {
		return ast.types.map((member) => member.literal)
	}
	return undefined
}

const fieldsOf = <T>(value: T): ReadonlyArray<readonly [string, T]> =>
	Object.entries(value as Record<string, T>)

const fits = <T>(ast: SchemaAST.AST, value: T): boolean => {
	switch (ast._tag) {
		case "Declaration":
			return (
				isRedactedAst(ast) &&
				(typeof value === "string" ||
					Redacted.isRedacted(value) ||
					revealSecret(value) !== undefined)
			)
		case "Suspend":
			return fits(ast.thunk(), value)
		case "Objects": {
			if (typeof value !== "object" || value === null || !isPlainObject(value)) {
				return false
			}
			const fields = new Map(fieldsOf(value))
			return ast.propertySignatures.every((property) => {
				const literals = literalsOf(property.type)
				if (literals === undefined || typeof property.name !== "string") {
					return true
				}
				const field = fields.get(property.name)
				return literals.some((literal) => Object.is(literal, field))
			})
		}
		case "Arrays":
			return Array.isArray(value)
		default:
			return false
	}
}

const unreadable = (value: Redacted.Redacted<unknown>): boolean => {
	try {
		Redacted.value(value)
		return false
	} catch {
		return true
	}
}

const FOREIGN_SECRET = Object.freeze({})

const withSecrets = <T>(ast: SchemaAST.AST, value: T): T => {
	switch (ast._tag) {
		case "Declaration": {
			if (!isRedactedAst(ast)) {
				return value
			}
			if (typeof value === "string") {
				return Redacted.make(value) as T
			}
			const revealed = revealSecret(value)
			if (revealed !== undefined) {
				return Redacted.make(revealed) as T
			}
			return Redacted.isRedacted(value) && unreadable(value) ? (FOREIGN_SECRET as T) : value
		}
		case "Suspend":
			return withSecrets(ast.thunk(), value)
		case "Union": {
			const member = ast.types.find((candidate) => fits(candidate, value))
			return member === undefined ? value : withSecrets(member, value)
		}
		case "Objects": {
			if (typeof value !== "object" || value === null || !isPlainObject(value)) {
				return value
			}
			const properties = new Map(
				ast.propertySignatures.map((property) => [property.name, property.type] as const),
			)
			return Object.fromEntries(
				fieldsOf(value).map(([key, field]) => {
					const property = properties.get(key)
					return [key, property === undefined ? field : withSecrets(property, field)] as const
				}),
			) as T
		}
		case "Arrays": {
			if (!Array.isArray(value)) {
				return value
			}
			const rest = ast.rest[0]
			return value.map((item: T, index) => {
				const element = ast.elements[index] ?? rest
				return element === undefined ? item : withSecrets(element, item)
			}) as T
		}
		default:
			return value
	}
}

const secretFields = new WeakMap<SchemaAST.AST, boolean>()

export const prepareSecretInput = <T>(ast: SchemaAST.AST, body: T): T => {
	let holds = secretFields.get(ast)
	if (holds === undefined) {
		holds = holdsSecret(ast)
		secretFields.set(ast, holds)
	}
	return holds ? withSecrets(ast, body) : body
}

type ApiGroups = (typeof CheckfuApi)["groups"]
// Reading each endpoint through its group again makes a check of the published declarations twice as slow.
type ApiEndpoints = { readonly [G in keyof ApiGroups]: ApiGroups[G]["endpoints"] }

export type ApiGroupName = keyof ApiGroups
export type ApiEndpointName<G extends ApiGroupName> = keyof ApiEndpoints[G]
export type ApiEndpoint<G extends ApiGroupName, E extends ApiEndpointName<G>> = ApiEndpoints[G][E]

export type EndpointProp<Ep, K extends string> = Ep extends { readonly [P in K]: infer V }
	? V
	: never

export type SchemaTypeOrNever<S> = S extends Schema.Top ? S["Type"] : never

type UnwrapStreamElement<T> =
	T extends Stream.Stream<infer Event, infer _E, infer _R> ? Event : never

export type EndpointDecodedParams<
	G extends ApiGroupName,
	E extends ApiEndpointName<G>,
> = SchemaTypeOrNever<EndpointProp<ApiEndpoint<G, E>, "~Params">>

export type EndpointSuccess<
	G extends ApiGroupName,
	E extends ApiEndpointName<G>,
> = HttpApiClient.SuccessType<EndpointProp<ApiEndpoint<G, E>, "~Success">>

export type EndpointSseEvent<G extends ApiGroupName, E extends ApiEndpointName<G>> =
	| UnwrapStreamElement<EndpointSuccess<G, E>>
	| (G extends "sessions" ? (E extends "streamEvents" ? UnknownSessionEvent : never) : never)

export type RawSseMethod = (request: {
	readonly params?: unknown
	readonly query?: unknown
	readonly responseMode: "response-only"
}) => Effect.Effect<HttpClientResponse.HttpClientResponse, ApiSseError>

export const asIsoDateTimes = <T>(json: Schema.Json | undefined): IsoDateTimes<T> =>
	json as IsoDateTimes<T>

/** Bytes are already wire-shaped: `IsoDateTimes<Uint8Array>` is `Uint8Array`. */
export const bytesAsIsoDateTimes = <T>(bytes: ArrayBufferView): IsoDateTimes<T> =>
	bytes as IsoDateTimes<T>

export { parseJsonAs } from "./JsonParse.ts"

export const endpointParamsCodec = <G extends ApiGroupName, E extends ApiEndpointName<G>>(
	schema: Schema.Top,
): Schema.Codec<EndpointDecodedParams<G, E>, unknown, never, never> =>
	schema as Schema.Codec<EndpointDecodedParams<G, E>, unknown, never, never>

export const lookupRawSseMethod = (
	raw: CheckfuHttpApiClient,
	group: string,
	endpoint: string,
): RawSseMethod | undefined => {
	for (const [groupName, groupClient] of Object.entries(raw)) {
		if (groupName !== group || typeof groupClient !== "object" || groupClient === null) {
			continue
		}
		for (const [endpointName, fn] of Object.entries(groupClient)) {
			if (endpointName === endpoint && typeof fn === "function") {
				return fn as RawSseMethod
			}
		}
	}
	return undefined
}

export const asEndpointSseStream = <G extends ApiGroupName, E extends ApiEndpointName<G>>(
	stream: Stream.Stream<SessionStreamEvent | UnknownSessionEvent, CheckfuSdkError>,
): Stream.Stream<EndpointSseEvent<G, E>, CheckfuSdkError> =>
	stream as Stream.Stream<EndpointSseEvent<G, E>, CheckfuSdkError>

export const asEndpointSseEvent = <G extends ApiGroupName, E extends ApiEndpointName<G>>(
	parsed: Schema.Json,
): EndpointSseEvent<G, E> => parsed as EndpointSseEvent<G, E>
