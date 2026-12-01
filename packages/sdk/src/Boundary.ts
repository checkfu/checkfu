import type * as Brand from "effect/Brand"
import type * as DateTime from "effect/DateTime"
import type * as Effect from "effect/Effect"
import type * as HttpApiClient from "effect/http-api/HttpApiClient"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import type * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import type * as Stream from "effect/Stream"
import type { CheckfuApi, CheckfuHttpApiClient, SessionStreamEvent } from "./Api.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import type { ApiSseError, UnknownSessionEvent } from "./Sse.ts"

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

export type RelaxOptionalBody<T> = T extends Brand.Brand<infer _Keys> | OpaqueBodyValue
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

export type ApiGroupName = keyof (typeof CheckfuApi)["groups"]
export type ApiEndpointName<G extends ApiGroupName> =
	keyof (typeof CheckfuApi)["groups"][G]["endpoints"]
export type ApiEndpoint<
	G extends ApiGroupName,
	E extends ApiEndpointName<G>,
> = (typeof CheckfuApi)["groups"][G]["endpoints"][E]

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

export const parseJsonAs = <T>(text: string): T => JSON.parse(text) as T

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
