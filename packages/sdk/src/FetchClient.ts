import { parseJsonAs } from "./JsonParse.ts"
import type { IsoDateTimes } from "./Boundary.ts"
import { ERROR_CODES } from "./ErrorCodes.ts"
import type { ErrorCode } from "./ErrorCodes.ts"
import { idempotencyHeaderError } from "./IdempotencyKey.ts"
import { MAX_EVENTS_BODY_BYTES } from "./Limits.ts"
import { SdkFetchFlags } from "./generated/FetchBindings.ts"
import type { SdkFetchBinding } from "./generated/FetchBindings.ts"
import type { SDK_OPERATION_BINDINGS } from "./generated/OperationBindings.ts"
import type { CheckfuOperations } from "./generated/Resources.ts"
import { isPathParameterValue, isSinglePathSegment, pathParameterMessage } from "./PathSegment.ts"
import type { JsonBodyOf, JsonResultOf, PathOf, QueryOf } from "./Runtime.ts"

type Binding = (typeof SDK_OPERATION_BINDINGS)[number]
type BindingOf<Op extends OperationId> = Extract<Binding, { readonly operationId: Op }>

export type OperationId = Binding["operationId"] & keyof CheckfuOperations
export type JsonOperationId = Extract<
	Binding,
	{ readonly kind: "unary" | "paginated" }
>["operationId"] &
	OperationId

type Shape<Op extends OperationId> = CheckfuOperations[Op]

type PathField<Op extends OperationId> = BindingOf<Op>["pathParams"] extends readonly []
	? { readonly path?: never }
	: { readonly path: PathOf<Shape<Op>> }

type WireQueries = { readonly [Op in OperationId]: IsoDateTimes<QueryOf<Shape<Op>>> }

type QueryField<Op extends OperationId> = BindingOf<Op>["queryParams"] extends readonly []
	? { readonly query?: never }
	: Record<never, never> extends WireQueries[Op]
		? { readonly query?: WireQueries[Op] }
		: { readonly query: WireQueries[Op] }

type BodyField<Op extends OperationId> = BindingOf<Op>["hasBody"] extends false
	? { readonly body?: never }
	: BindingOf<Op>["bodyRequired"] extends true
		? { readonly body: JsonBodyOf<Shape<Op>> }
		: { readonly body?: JsonBodyOf<Shape<Op>> }

type KeyField<Op extends OperationId> = BindingOf<Op>["requiresIdempotencyKey"] extends true
	? { readonly idempotencyKey: string }
	: BindingOf<Op>["supportsIdempotencyKey"] extends true
		? { readonly idempotencyKey?: string }
		: { readonly idempotencyKey?: never }

export type UrlInput<Op extends OperationId> = PathField<Op> &
	QueryField<Op> & {
		readonly body?: never
		readonly idempotencyKey?: never
		readonly signal?: never
	}

export type FetchInput<Op extends JsonOperationId> = PathField<Op> &
	QueryField<Op> &
	BodyField<Op> &
	KeyField<Op> & { readonly signal?: AbortSignal }

export type FetchResult<Op extends JsonOperationId> = JsonResultOf<Shape<Op>>

type OptionalWhenEmpty<Input> =
	Record<never, never> extends Input ? [input?: Input] : [input: Input]

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (
	value: infer I,
) => void
	? I
	: never

type IsUnion<T> = [T] extends [UnionToIntersection<T>] ? false : true

export type FetchInputArgs<Op extends JsonOperationId> =
	IsUnion<Op> extends true ? [input: never] : OptionalWhenEmpty<FetchInput<Op>>

export type UrlInputArgs<Op extends OperationId> =
	IsUnion<Op> extends true ? [input: never] : OptionalWhenEmpty<UrlInput<Op>>

/** Sends the JSON operations named by `Id`. */
export type FetchClientOf<Id extends string> = <Op extends JsonOperationId & Id>(
	operationId: Op,
	...input: FetchInputArgs<Op>
) => Promise<FetchResult<Op>>

export type FetchClient = FetchClientOf<string>

export interface CheckfuFetchErrorDetails {
	readonly code?: ErrorCode | undefined
	readonly automationId?: string | undefined
	readonly requestId?: string | undefined
	readonly accepted?: ReadonlyArray<unknown> | undefined
	readonly failedIndex?: number | undefined
	readonly unconfirmedIndex?: number | undefined
}

export class CheckfuFetchError extends Error {
	readonly status: number
	readonly type: string | null
	readonly code: ErrorCode | undefined
	readonly automationId: string | undefined
	readonly requestId: string | undefined
	readonly accepted: ReadonlyArray<unknown> | undefined
	readonly failedIndex: number | undefined
	readonly unconfirmedIndex: number | undefined

	constructor(
		status: number,
		type: string | null,
		message: string,
		details: CheckfuFetchErrorDetails = {},
	) {
		super(message)
		this.name = "CheckfuFetchError"
		this.status = status
		this.type = type
		this.code = details.code
		this.automationId = details.automationId
		this.requestId = details.requestId
		this.accepted = details.accepted
		this.failedIndex = details.failedIndex
		this.unconfirmedIndex = details.unconfirmedIndex
	}
}

export interface FetchClientOptions {
	readonly fetch?: typeof globalThis.fetch
	readonly headers?: HeadersInit
}

type QueryValue =
	| string
	| number
	| boolean
	| ReadonlyArray<string | number | boolean>
	| null
	| undefined

interface RawInput {
	readonly path?: Readonly<Record<string, string | number>>
	readonly query?: Readonly<Record<string, QueryValue>>
	readonly body?: unknown
	readonly idempotencyKey?: string
	readonly signal?: AbortSignal
}

interface ErrorEnvelope {
	readonly error?: {
		readonly type?: unknown
		readonly message?: unknown
		readonly code?: unknown
		readonly automation_id?: unknown
	}
	readonly request_id?: unknown
	readonly accepted?: unknown
	readonly failed_index?: unknown
	readonly unconfirmed_index?: unknown
}

const stringOr = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined

const indexOr = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined

const listOr = (value: unknown): ReadonlyArray<unknown> | undefined =>
	Array.isArray(value) ? value : undefined

const routeTable = (routes: ReadonlyArray<SdkFetchBinding>) =>
	new Map(
		routes.map(
			([operationId, httpMethod, path, flags, queryParams = [], requiredQueryParams = []]) =>
				[
					operationId,
					{
						operationId,
						httpMethod,
						path,
						stream: Boolean(flags & SdkFetchFlags.stream),
						supportsIdempotencyKey: Boolean(flags & SdkFetchFlags.supportsIdempotencyKey),
						requiresIdempotencyKey: Boolean(flags & SdkFetchFlags.requiresIdempotencyKey),
						hasBody: Boolean(flags & SdkFetchFlags.hasBody),
						bodyRequired: Boolean(flags & SdkFetchFlags.bodyRequired),
						pathParams: (path.match(/\{[^{}]+\}/gu) ?? []).map((field) => field.slice(1, -1)),
						queryParams,
						requiredQueryParams,
					},
				] as const,
		),
	)

type RouteTable = ReturnType<typeof routeTable>
type Route = RouteTable extends Map<string, infer Entry> ? Entry : never

const bindingOf = (bindings: RouteTable, operationId: string): Route => {
	const binding = bindings.get(operationId)
	if (binding === undefined) {
		throw new Error(`Unknown operation ${operationId}.`)
	}
	return binding
}

const undeclaredIn = <Value>(
	supplied: Readonly<Record<string, Value>> | undefined,
	declared: ReadonlyArray<string>,
): ReadonlyArray<string> => Object.keys(supplied ?? {}).filter((name) => !declared.includes(name))

const urlOf = (binding: Route, input: RawInput): string => {
	const extraPath = undeclaredIn(input.path, binding.pathParams)
	if (extraPath.length > 0) {
		throw new Error(`${binding.operationId} takes no path parameter ${extraPath.join(", ")}.`)
	}
	const extraQuery = undeclaredIn(input.query, binding.queryParams)
	if (extraQuery.length > 0) {
		throw new Error(`${binding.operationId} takes no query parameter ${extraQuery.join(", ")}.`)
	}
	const declaredQuery: ReadonlyArray<string> = binding.queryParams
	const requiredQuery: ReadonlyArray<string> = binding.requiredQueryParams
	const queryValues = declaredQuery.flatMap((name): ReadonlyArray<readonly [string, string]> => {
		const value: unknown = input.query?.[name]
		if (value === undefined || value === null) {
			if (requiredQuery.includes(name)) {
				throw new Error(`Missing ${name} for ${binding.operationId}.`)
			}
			return []
		}
		const values: ReadonlyArray<unknown> = Array.isArray(value) ? value : [value]
		return values.map((item) => {
			if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") {
				throw new Error(`Invalid ${name}: must be a string, number or boolean.`)
			}
			return [name, String(item)] as const
		})
	})
	const path = binding.pathParams.reduce<string>((url, name) => {
		const value: unknown = input.path?.[name]
		if (value === undefined || value === null) {
			throw new Error(`Missing ${name} for ${binding.operationId}.`)
		}
		if (typeof value !== "string" && typeof value !== "number") {
			throw new Error(`Invalid ${name}: must be a string or a number.`)
		}
		if (!isPathParameterValue(name, String(value))) {
			throw new Error(`Invalid ${name}: ${pathParameterMessage(name)}.`)
		}
		return url.replace(`{${name}}`, encodeURIComponent(String(value)))
	}, binding.path)
	const search = new URLSearchParams(queryValues.map(([name, value]) => [name, value])).toString()
	return search === "" ? path : `${path}?${search}`
}

const URL_OPTIONS: ReadonlyArray<string> = ["path", "query"]
const REQUEST_OPTIONS: ReadonlyArray<string> = [...URL_OPTIONS, "body", "idempotencyKey", "signal"]

const checkedOptions = (operationId: string, input: RawInput, allowed: ReadonlyArray<string>) => {
	const unknown = Object.keys(input).filter((name) => !allowed.includes(name))
	if (unknown.length > 0) {
		throw new Error(`${operationId} takes no option ${unknown.join(", ")}.`)
	}
	return input
}

const ERROR_BODY_TIMEOUT_MS = 2000
const MAX_ERROR_BODY_BYTES = 16 * 1024

// Partial batch receipts echo accepted input and add event and error metadata.
const MAX_BATCH_ERROR_BODY_BYTES = MAX_EVENTS_BODY_BYTES + 64 * 1024

const readErrorEnvelope = async (body: Response["body"], byteLimit: number) => {
	if (body === null || body.locked) {
		return
	}
	const reader = body.getReader()
	const decoder = new TextDecoder()
	const expiresAt = performance.now() + ERROR_BODY_TIMEOUT_MS
	const read = async () => {
		let bytes = 0
		let text = ""
		for (let chunks = 1; ; chunks++) {
			// A reader can return synchronously available chunks without yielding to timers.
			if (chunks % 128 === 0) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve)
				})
			}
			const next = await reader.read()
			if (performance.now() >= expiresAt) {
				return
			}
			if (next.done) {
				return parseJsonAs<ErrorEnvelope | null>(text + decoder.decode())
			}
			bytes += next.value.byteLength
			if (bytes > byteLimit) {
				return
			}
			text += decoder.decode(next.value, { stream: true })
		}
	}
	let timer: ReturnType<typeof setTimeout> | undefined
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ERROR_BODY_TIMEOUT_MS)
	})
	try {
		return await Promise.race([read(), deadline])
	} catch {
		return
	} finally {
		clearTimeout(timer)
		void reader.cancel().catch(() => undefined)
		reader.releaseLock()
	}
}

/** The client and URL builder for one set of routes. */
export interface RouteClient<Id extends string> {
	readonly createFetchClient: (options?: FetchClientOptions) => FetchClientOf<Id>
	readonly operationUrl: <Op extends OperationId & Id>(
		operationId: Op,
		...input: UrlInputArgs<Op>
	) => string
}

/** Builds a client that knows only the given routes, so a bundle carries no others. */
export const fetchClientFor = <const Routes extends ReadonlyArray<SdkFetchBinding>>(
	routes: Routes,
): RouteClient<Routes[number][0]> => {
	const bindings = routeTable(routes)
	return {
		operationUrl: (operationId, ...[input]) =>
			urlOf(
				bindingOf(bindings, operationId),
				checkedOptions(operationId, input ?? {}, URL_OPTIONS),
			),
		createFetchClient: (options = {}) => createClient(bindings, options),
	}
}

const createClient = (bindings: RouteTable, options: FetchClientOptions): FetchClient => {
	const send: typeof globalThis.fetch =
		options.fetch ?? ((input, init) => globalThis.fetch(input, init))
	const defaults = new Headers(options.headers)
	if (defaults.has("idempotency-key")) {
		throw new Error(
			"An idempotency key identifies one request; pass idempotencyKey with each call, not in the client's headers.",
		)
	}
	return async (operationId, ...[input]) => {
		const binding = bindingOf(bindings, operationId)
		if (binding.stream) {
			throw new Error(
				`${operationId} streams events; open operationUrl("${operationId}") with an EventSource.`,
			)
		}
		const fields = checkedOptions(operationId, input ?? {}, REQUEST_OPTIONS)
		const headers = new Headers(defaults)
		if (fields.idempotencyKey !== undefined) {
			if (!binding.supportsIdempotencyKey) {
				throw new Error(
					`${operationId} takes no idempotency key; retrying it with one would not prevent a duplicate.`,
				)
			}
			const error = idempotencyHeaderError(fields.idempotencyKey)
			if (error !== undefined) {
				throw new Error(`Invalid idempotencyKey: ${error}.`)
			}
			headers.set("idempotency-key", fields.idempotencyKey)
		} else if (binding.requiresIdempotencyKey) {
			throw new Error(`${operationId} needs an idempotency key.`)
		}
		if (!binding.hasBody && fields.body !== undefined) {
			throw new Error(`${operationId} takes no body.`)
		}
		if (binding.bodyRequired && fields.body === undefined) {
			throw new Error(`${operationId} needs a body.`)
		}
		if (fields.body !== undefined) {
			headers.set("content-type", "application/json")
		}
		const response = await send(urlOf(binding, fields), {
			method: binding.httpMethod,
			mode: "same-origin",
			headers,
			...(fields.signal === undefined ? {} : { signal: fields.signal }),
			...(fields.body === undefined ? {} : { body: JSON.stringify(fields.body) }),
		})
		if (!response.ok) {
			const limit =
				operationId === "sessions.events.send" ? MAX_BATCH_ERROR_BODY_BYTES : MAX_ERROR_BODY_BYTES
			const envelope = (await readErrorEnvelope(response.body, limit)) ?? {}
			const error = envelope.error
			const automationId = stringOr(error?.automation_id)
			throw new CheckfuFetchError(
				response.status,
				stringOr(error?.type) ?? null,
				stringOr(error?.message) ?? `Request failed with status ${response.status}.`,
				{
					code: Object.values(ERROR_CODES).find((code) => code === error?.code),
					automationId:
						response.status === 409 &&
						error?.code === ERROR_CODES.automationDependencyInUse &&
						automationId !== undefined &&
						isSinglePathSegment(automationId)
							? automationId
							: undefined,
					requestId:
						stringOr(envelope.request_id) ??
						response.headers.get("request-id") ??
						response.headers.get("x-request-id") ??
						undefined,
					accepted: listOr(envelope.accepted),
					failedIndex: indexOr(envelope.failed_index),
					unconfirmedIndex: indexOr(envelope.unconfirmed_index),
				},
			)
		}
		const text = await response.text()
		if (text === "") {
			throw new Error(`${operationId} answered ${response.status} with an empty body.`)
		}
		return parseJsonAs<FetchResult<typeof operationId>>(text)
	}
}
