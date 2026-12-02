import type { OpenApiOperation, OpenApiParameter } from "@checkfu/sdk/Schemas"
import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import {
	CREDENTIAL_HEADERS,
	HEADER_NAME,
	OpenApiRequestError,
	TRANSPORT_HEADERS,
	isJsonArray,
	isJsonObject,
} from "./OpenApiTypes.ts"
import { openApiBasePath } from "./OpenApiUrl.ts"

export interface OpenApiHttpRequest {
	readonly method: string
	readonly url: string
	readonly headers: ReadonlyArray<readonly [string, string]>
	readonly body?: string
}

type Failure = OpenApiRequestError
type Json = Schema.Json | undefined

const fail = (reason: OpenApiRequestError["reason"], message: string, parameter?: string) =>
	Effect.fail(
		new OpenApiRequestError({
			reason,
			message,
			...(parameter === undefined ? {} : { parameter }),
		}),
	)

const own = (record: Schema.JsonObject, key: string): Json =>
	Object.hasOwn(record, key) ? record[key] : undefined

const absent = (value: Json, spec: OpenApiParameter | undefined): boolean =>
	value === undefined || (value === null && spec?.style !== "json")

const wellFormed = (text: string, parameter: string): Effect.Effect<string, Failure> =>
	text.isWellFormed()
		? Effect.succeed(text)
		: fail("unsupported_value", `"${parameter}" holds text that is not valid Unicode.`, parameter)

const scalar = (value: Json, parameter: string): Effect.Effect<string, Failure> =>
	typeof value === "string" ||
	typeof value === "boolean" ||
	(typeof value === "number" && Number.isFinite(value))
		? wellFormed(String(value), parameter)
		: fail("unsupported_value", `"${parameter}" takes text, numbers or booleans.`, parameter)

const scalars = (value: Json, parameter: string): Effect.Effect<Array<string>, Failure> =>
	isJsonArray(value)
		? Effect.forEach(value, (item) => scalar(item, parameter))
		: Effect.map(scalar(value, parameter), (item) => [item])

const serialized = (spec: OpenApiParameter, value: Json): Effect.Effect<Array<string>, Failure> =>
	spec.style === "json"
		? Effect.map(wellFormed(JSON.stringify(value), spec.name), (text) => [text])
		: scalars(value, spec.name)

const group = (
	args: Schema.JsonObject,
	key: string,
	declared: ReadonlyArray<OpenApiParameter>,
): Effect.Effect<Schema.JsonObject, Failure> => {
	const value = own(args, key)
	if (value === undefined) {
		return Effect.succeed({})
	}
	if (!isJsonObject(value)) {
		return fail("invalid_arguments", `"${key}" must be an object.`)
	}
	const unknown = Object.keys(value).find((name) => !declared.some((spec) => spec.name === name))
	return unknown === undefined
		? Effect.succeed(value)
		: fail(
				"invalid_arguments",
				`"${unknown}" is not one of this tool's ${key} parameters.`,
				unknown,
			)
}

const queryPairs = (spec: OpenApiParameter, value: Json): Effect.Effect<Array<string>, Failure> =>
	Effect.gen(function* () {
		const key = encodeURIComponent(yield* wellFormed(spec.name, spec.name))
		if (spec.style === "json") {
			return [`${key}=${encodeURIComponent(yield* wellFormed(JSON.stringify(value), spec.name))}`]
		}
		if (isJsonObject(value)) {
			const members = yield* Effect.forEach(Object.entries(value), ([name, member]) =>
				Effect.zip(wellFormed(name, spec.name), scalar(member, spec.name)),
			)
			if (spec.style === "deepObject") {
				return members.map(
					([name, text]) =>
						`${encodeURIComponent(`${spec.name}[${name}]`)}=${encodeURIComponent(text)}`,
				)
			}
			if (spec.style !== "form") {
				return yield* fail(
					"unsupported_value",
					`"${spec.name}" does not take an object.`,
					spec.name,
				)
			}
			return spec.explode
				? members.map(([name, text]) => `${encodeURIComponent(name)}=${encodeURIComponent(text)}`)
				: [`${key}=${members.flat().map(encodeURIComponent).join(",")}`]
		}
		if (spec.style === "deepObject") {
			return yield* fail("unsupported_value", `"${spec.name}" takes an object.`, spec.name)
		}
		const values = (yield* scalars(value, spec.name)).map(encodeURIComponent)
		if (!isJsonArray(value) || spec.explode) {
			return values.map((text) => `${key}=${text}`)
		}
		const separator =
			spec.style === "spaceDelimited" ? "%20" : spec.style === "pipeDelimited" ? "%7C" : ","
		return [`${key}=${values.join(separator)}`]
	})

const isHeaderText = (text: string): boolean => {
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index)
		if (code !== 9 && (code < 32 || code === 127 || code > 255)) {
			return false
		}
	}
	return true
}

const parseBase = (baseUrl: string): Effect.Effect<URL, Failure> => {
	const base = URL.canParse(baseUrl) ? new URL(baseUrl) : undefined
	return base === undefined ||
		base.protocol !== "https:" ||
		base.username !== "" ||
		base.password !== "" ||
		base.search !== "" ||
		base.hash !== "" ||
		isLocalOrPrivateHost(base.hostname)
		? fail(
				"invalid_base_url",
				"The base URL must be a public HTTPS URL without credentials, query or fragment.",
			)
		: Effect.succeed(base)
}

const UNSAFE_SEGMENT = /[\\;]|%2f|%5c|%3b/iu
const PATH_PARAMETER = /\{([^{}]*)\}/gu
const hasUnsafeSegments = (path: string): boolean =>
	UNSAFE_SEGMENT.test(path) || path.includes("//")

const pathUrl = (origin: string, path: string, prefix: string): URL | undefined => {
	const target = `${origin}${path}`
	const url = URL.canParse(target) ? new URL(target) : undefined
	return url?.origin === origin &&
		url.search === "" &&
		url.hash === "" &&
		url.pathname === path &&
		url.pathname.startsWith(`${prefix}/`)
		? url
		: undefined
}

export const validOperationPath = (operation: OpenApiOperation): boolean => {
	if (!operation.path.startsWith("/")) {
		return false
	}
	const pathNames = new Set(
		operation.parameters.filter((parameter) => parameter.in === "path").map(({ name }) => name),
	)
	const placeholders = [...operation.path.matchAll(PATH_PARAMETER)].map(([, name]) => name)
	const sample = operation.path.replaceAll(PATH_PARAMETER, "parameter")
	return (
		placeholders.every((name) => name !== undefined && pathNames.has(name)) &&
		!/[{}]/u.test(sample) &&
		!hasUnsafeSegments(sample) &&
		pathUrl("https://operation.invalid", sample, "") !== undefined
	)
}

export const buildRequest = (
	operation: OpenApiOperation,
	args: Schema.Json | undefined,
	baseUrl: string,
): Effect.Effect<OpenApiHttpRequest, OpenApiRequestError> =>
	Effect.gen(function* () {
		const base = yield* parseBase(baseUrl)
		const input = args ?? {}
		if (!isJsonObject(input)) {
			return yield* fail("invalid_arguments", "The arguments must be an object.")
		}
		const body = own(input, "body")
		if (body !== undefined && (operation.method === "get" || operation.method === "head")) {
			return yield* fail("invalid_arguments", "This request method does not take a body.")
		}
		const stray = Object.keys(input).find(
			(key) => key !== "path" && key !== "query" && key !== "headers" && key !== "body",
		)
		if (stray !== undefined || (operation.body === undefined && body !== undefined)) {
			return yield* fail(
				"invalid_arguments",
				`"${stray ?? "body"}" is not part of this tool's arguments.`,
			)
		}
		const declared = (location: OpenApiParameter["in"]) =>
			operation.parameters.filter((spec) => spec.in === location)
		const pathArgs = yield* group(input, "path", declared("path"))
		const queryArgs = yield* group(input, "query", declared("query"))
		const headerArgs = yield* group(input, "headers", declared("header"))

		if (!operation.path.startsWith("/")) {
			return yield* fail("unsafe_path", "The path template must start with a slash.")
		}
		const pathSpecs = new Map(declared("path").map((spec) => [spec.name, spec]))
		const segments = new Map<string, string>()
		for (const [, name = ""] of operation.path.matchAll(PATH_PARAMETER)) {
			const value = own(pathArgs, name)
			const spec = pathSpecs.get(name)
			if (absent(value, spec)) {
				return yield* fail("missing_argument", `The path parameter "${name}" is required.`, name)
			}
			const text = (yield* spec === undefined ? scalars(value, name) : serialized(spec, value))
				.map(encodeURIComponent)
				.join(",")
			if (text === "" || text === "." || text === ".." || UNSAFE_SEGMENT.test(text)) {
				return yield* fail(
					"unsafe_path",
					`The path parameter "${name}" cannot be empty, a dot segment, or hold a slash, backslash or semicolon.`,
					name,
				)
			}
			segments.set(name, text)
		}
		const prefix = openApiBasePath(base)
		const path = `${prefix}${operation.path.replaceAll(
			PATH_PARAMETER,
			(_match, name: string) => segments.get(name) ?? "",
		)}`
		if (hasUnsafeSegments(path)) {
			return yield* fail("unsafe_path", "The path contains an invalid segment.")
		}
		const url = pathUrl(base.origin, path, prefix)
		if (url === undefined) {
			return yield* fail("unsafe_path", "The arguments do not fit this tool's path.")
		}

		const query: Array<string> = []
		for (const spec of declared("query")) {
			const value = own(queryArgs, spec.name)
			if (!absent(value, spec)) {
				const pairs = yield* queryPairs(spec, value)
				if (spec.required && pairs.length === 0) {
					return yield* fail(
						"unsupported_value",
						`The required query parameter "${spec.name}" needs at least one item or property with its declared serialization.`,
						spec.name,
					)
				}
				query.push(...pairs)
			} else if (spec.required) {
				return yield* fail(
					"missing_argument",
					`The query parameter "${spec.name}" is required.`,
					spec.name,
				)
			}
		}
		url.search = query.join("&")

		const headers: Array<readonly [string, string]> = []
		for (const spec of declared("header")) {
			const name = spec.name.toLowerCase()
			if (CREDENTIAL_HEADERS.has(name) || TRANSPORT_HEADERS.has(name)) {
				continue
			}
			const value = own(headerArgs, spec.name)
			if (absent(value, spec)) {
				if (spec.required) {
					return yield* fail(
						"missing_argument",
						`The header "${spec.name}" is required.`,
						spec.name,
					)
				}
				continue
			}
			const text = (yield* serialized(spec, value)).join(",")
			if (!HEADER_NAME.test(spec.name) || !isHeaderText(text)) {
				return yield* fail(
					"unsupported_value",
					`The header "${spec.name}" holds characters a header cannot carry.`,
					spec.name,
				)
			}
			headers.push([name, text])
		}

		if (operation.body !== undefined && body === undefined && operation.body.required) {
			return yield* fail("missing_argument", "This tool requires a body.", "body")
		}
		if (operation.body !== undefined && body !== undefined) {
			headers.push(["content-type", operation.body.content_type])
		}
		// The application range covers vendor JSON media types.
		headers.push([
			"accept",
			"application/json, text/*;q=0.9, application/*;q=0.8, application/octet-stream;q=0",
		])

		return {
			method: operation.method.toUpperCase(),
			url: url.href,
			headers,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}
	})
